import { Readable } from "node:stream";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import {
  InvocationIdentityConflict, InvocationRejected, type ExecutionCapabilityProjection, type ExecutionClient,
  type ExecutionFinding, type ExecutionRuntime, type InvocationObservation,
} from "../index.js";
import { encodeInvocation, invocationContentType } from "./transport.js";

async function* readSseEvents(
  body: ReadableStream<Uint8Array>,
  signal: AbortSignal,
): AsyncGenerator<{ readonly event: string; readonly data: string }> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let streamDone = false;
  const onAbort = () => { void reader.cancel(signal.reason).catch(() => undefined); };
  signal.addEventListener("abort", onAbort, { once: true });
  let buffer = "";
  let eventName = "message";
  let dataLines: string[] = [];

  const flushBlock = (): { readonly event: string; readonly data: string } | undefined => {
    if (dataLines.length === 0) {
      eventName = "message";
      return undefined;
    }
    const result = { event: eventName, data: dataLines.join("\n") };
    eventName = "message";
    dataLines = [];
    return result;
  };

  try {
    while (true) {
      signal.throwIfAborted();
      const { value, done } = await reader.read();
      if (done) {
        streamDone = true;
        break;
      }
      buffer += decoder.decode(value, { stream: true });
      let newlineIndex: number;
      while ((newlineIndex = buffer.indexOf("\n")) !== -1) {
        let line = buffer.slice(0, newlineIndex);
        buffer = buffer.slice(newlineIndex + 1);
        if (line.endsWith("\r")) line = line.slice(0, -1);
        if (line === "") {
          const dispatched = flushBlock();
          if (dispatched !== undefined) yield dispatched;
          continue;
        }
        if (line.startsWith(":")) continue;
        const colon = line.indexOf(":");
        const field = colon === -1 ? line : line.slice(0, colon);
        let fieldValue = colon === -1 ? "" : line.slice(colon + 1);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
        if (field === "event") eventName = fieldValue;
        else if (field === "data") dataLines.push(fieldValue);
      }
    }
    buffer += decoder.decode();
    if (buffer.length > 0) {
      const line = buffer.endsWith("\r") ? buffer.slice(0, -1) : buffer;
      if (line.startsWith("data:")) {
        let fieldValue = line.slice(5);
        if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
        dataLines.push(fieldValue);
      }
    }
    const trailing = flushBlock();
    if (trailing !== undefined) yield trailing;
  } finally {
    signal.removeEventListener("abort", onAbort);
    if (!streamDone) await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

export type ExecutionHttpRequestInit = {
  readonly method?: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body?: string | AsyncIterable<Uint8Array>;
  readonly signal?: AbortSignal;
};

/** Transport callback injected by the caller's host client; must throw an Error with `{ status, code }` on non-2xx responses. */
export type ExecutionHttpSend = (path: string, init: ExecutionHttpRequestInit) => Promise<Response>;

type ExecutionDescription = {
  readonly capabilities: readonly ExecutionCapabilityProjection[];
  readonly defaults?: Readonly<Partial<Record<string, string>>>;
};

function httpErrorStatus(error: unknown): number | undefined {
  return error !== null && typeof error === "object" && "status" in error && typeof error.status === "number"
    ? error.status
    : undefined;
}

function httpErrorCode(error: unknown): string | undefined {
  return error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
    ? error.code
    : undefined;
}

/**
 * Pure wire-protocol client adapter for `/api/execution/*` (framed invocation uploads, SSE observation,
 * and Publication resource streaming) backed by an injected host HTTP/UDS transport.
 */
export function createHttpExecutionRuntime(send: ExecutionHttpSend): ExecutionRuntime {
  const base = "/api/execution";
  const deployment = new AbortController();
  const invocationPath = (invocation: string) => `${base}/invocations/${encodeURIComponent(invocation)}`;

  const requestJson = async <Result>(
    path: string,
    options: { readonly method?: string; readonly body?: unknown; readonly signal?: AbortSignal } = {},
  ): Promise<Result> => {
    const init: ExecutionHttpRequestInit = {
      ...(options.method === undefined ? {} : { method: options.method }),
      ...(options.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(options.body),
          }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    };
    return await (await send(path, init)).json() as Result;
  };

  return {
    doctor: async (capability, signal) => {
      const query = capability === undefined ? "" : `?capability=${encodeURIComponent(capability)}`;
      return (await requestJson<{ readonly findings: readonly ExecutionFinding[] }>(base + "/doctor" + query,
        { signal: AbortSignal.any([deployment.signal, signal]) })).findings;
    },
    close: () => deployment.abort(new Error("Execution connection is closed.")),
    connect: () => {
      deployment.signal.throwIfAborted();
      const lease = new AbortController();
      const lifetime = AbortSignal.any([deployment.signal, lease.signal]);
      const scoped = (signal?: AbortSignal) => signal === undefined ? lifetime : AbortSignal.any([lifetime, signal]);
      const read = async <Result>(url: string, signal = lifetime): Promise<Result | undefined> => {
        try { return await requestJson<Result>(url, { signal }); }
        catch (error) {
          if (httpErrorStatus(error) === 404) return undefined;
          throw error;
        }
      };
      const client: ExecutionClient = {
        capabilities: async options => (await requestJson<ExecutionDescription>(base, { signal: scoped(options?.signal) })).capabilities,
        defaults: async options => (await requestJson<ExecutionDescription>(base, { signal: scoped(options?.signal) })).defaults ?? {},
        quote: (request, options) => requestJson(base + "/quote",
          { method: "POST", body: { request, inputs: options?.inputs }, signal: scoped(options?.signal) }),
        start: async (request, options) => {
          try {
            const response = await send(base + "/invocations", {
              method: "POST",
              headers: { "content-type": invocationContentType },
              body: encodeInvocation(request, options?.invocation, options?.inputs ?? {}),
              signal: scoped(options?.signal),
            });
            const payload = await response.json() as { readonly invocation: string };
            return payload.invocation;
          } catch (error) {
            const code = httpErrorCode(error);
            if (code === "invocation-conflict" && options?.invocation !== undefined) {
              throw new InvocationIdentityConflict(options.invocation);
            }
            if (code === "invocation-rejected") {
              throw new InvocationRejected(error instanceof Error ? error.message : String(error), { cause: error });
            }
            throw error;
          }
        },
        get: invocation => read(invocationPath(invocation)),
        observe: (invocation, options) => {
          const signal = scoped(options?.signal);
          const url = invocationPath(invocation) + "/events";
          return (async function* () {
            const response = await send(url, { headers: { accept: "text/event-stream" }, signal });
            if (response.body === null) throw new Error("Execution Host returned an empty event stream.");
            let terminalSeen = false;
            for await (const event of readSseEvents(response.body, signal)) {
              if (event.event === "fault") {
                const payload = JSON.parse(event.data) as { message?: string };
                throw new Error(payload.message ?? `Execution observation fault for ${invocation}.`);
              }
              if (event.event !== "observation") continue;
              const observation = JSON.parse(event.data) as InvocationObservation;
              yield observation;
              if (["complete", "failed", "cancelled"].includes(observation.phase)) {
                terminalSeen = true;
                return;
              }
            }
            signal.throwIfAborted();
            if (!terminalSeen) {
              throw new Error(`Execution event stream for ${invocation} closed before reaching a terminal phase.`);
            }
          })();
        },
        wait: async (invocation, options) => {
          let final: InvocationObservation | undefined;
          for await (const observation of client.observe(invocation, options)) final = observation;
          if (final === undefined) throw new Error(`Execution event stream for ${invocation} returned no observations.`);
          return final;
        },
        cancel: invocation => requestJson(invocationPath(invocation) + "/cancel", { method: "POST", signal: lifetime }),
        publication: invocation => read(invocationPath(invocation) + "/publication"),
        openResource: async (invocation, output, resource) => {
          const url = invocationPath(invocation) + `/resources/${encodeURIComponent(output)}/${encodeURIComponent(resource)}`;
          const { headers } = await send(url, { method: "HEAD", signal: lifetime });
          const mediaType = headers.get("content-type");
          if (mediaType === null) throw new Error("Execution Host returned no resource media type.");
          const length = headers.get("content-length");
          const size = length === null ? undefined : Number(length);
          return { mediaType, ...(size === undefined ? {} : { size }), bytes: (async function* () {
            const response = await send(url, { signal: lifetime });
            if (response.body === null) throw new Error("Execution Host returned an empty response stream.");
            yield* Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>);
          })() };
        },
        release: async invocation => {
          try {
            const result = await requestJson<{ readonly released: boolean }>(invocationPath(invocation) + "/release", { method: "POST", signal: lifetime });
            return result.released;
          } catch (error) {
            if (httpErrorCode(error) === "invocation-rejected") {
              throw new InvocationRejected(error instanceof Error ? error.message : String(error), { cause: error });
            }
            throw error;
          }
        },
      };
      return { client, close: () => lease.abort(new Error("Execution client lease is closed.")) };
    },
  };
}
