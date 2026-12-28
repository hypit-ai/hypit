import type { IncomingMessage, ServerResponse } from "node:http";
import { pipeline } from "node:stream/promises";
import { InvocationIdentityConflict, InvocationRejected, type ExecutionRuntime, type InvocationRequest, type QuoteInputs } from "../index.js";
import { invocationContentType, readExecutionJson, readInvocationUpload } from "./transport.js";
import { identity, object } from "./values.js";

export type NodeExecutionRouterOptions = {
  readonly runtime: ExecutionRuntime;
};

export type NodeExecutionRouter = {
  handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<boolean>;
  close(): Promise<void>;
};

type Reply = { readonly status: number; readonly value: unknown };

function send(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  response.end(JSON.stringify(value) + "\n");
}

function envelope(category: string, code: string, message: string) {
  return { error: message, category, code, owner: "execution", message };
}

function reply(status: number, category: string, code: string, message: string): Reply {
  return { status, value: envelope(category, code, message) };
}

/** Mountable HTTP router for the embedded `/api/execution` control plane inside ApplicationHost. */
export function createNodeExecutionRouter(options: NodeExecutionRouterOptions): NodeExecutionRouter {
  const { runtime } = options;

  async function route(request: IncomingMessage, response: ServerResponse, url: URL, signal: AbortSignal): Promise<Reply | undefined> {
    const { method } = request;
    const body = async () => {
      if (request.headers["content-type"] !== "application/json") throw new Error("Execution request requires application/json.");
      return await readExecutionJson(request.iterator({ destroyOnReturn: false }));
    };

    if (url.pathname === "/api/execution") {
      if (method !== "GET") return reply(404, "not-found", "route-unavailable", "Unknown Execution route.");
      const lease = runtime.connect();
      try {
        const { client } = lease;
        const defaults = client.defaults === undefined ? undefined : await client.defaults({ signal });
        return {
          status: 200,
          value: {
            capabilities: await client.capabilities({ signal }),
            ...(defaults === undefined ? {} : { defaults }),
          },
        };
      } finally {
        await lease.close();
      }
    }

    const prefix = "/api/execution/";
    if (!url.pathname.startsWith(prefix)) return reply(404, "not-found", "route-unavailable", "Unknown Execution route.");
    const [operation, detail, action, output, resource, ...extra] = url.pathname.slice(prefix.length).split("/");
    if (!operation || extra.length > 0 || ((output !== undefined || resource !== undefined) && action !== "resources")) {
      return reply(404, "not-found", "route-unavailable", "Unknown Execution route.");
    }

    if (operation === "doctor" && detail === undefined && method === "GET") {
      if (runtime.doctor === undefined) throw new Error("Execution runtime does not expose diagnostics.");
      return { status: 200, value: { findings: await runtime.doctor(url.searchParams.get("capability") ?? undefined, signal) } };
    }

    const lease = runtime.connect();
    try {
      const { client } = lease;
      if (operation === "quote" && detail === undefined && method === "POST") {
        const payload = object(await body(), "Execution quote", ["request", "inputs"]);
        return { status: 200, value: await client.quote(payload.request as InvocationRequest,
          { inputs: (payload.inputs ?? {}) as QuoteInputs, signal }) };
      }
      if (operation === "invocations" && detail === undefined && method === "POST") {
        if (request.headers["content-type"] !== invocationContentType) throw new Error("Execution submission requires a framed upload.");
        const stream = request.iterator({ destroyOnReturn: false });
        try {
          const { request: invocationRequest, ...uploadOptions } = await readInvocationUpload(stream);
          const invocation = await client.start(invocationRequest, { ...uploadOptions, signal });
          return { status: 202, value: { invocation } };
        } finally {
          await stream.return?.();
        }
      }
      if (operation === "invocations" && detail !== undefined) {
        const invocation = decodeURIComponent(detail);
        if (action === "cancel" && method === "POST") return { status: 200, value: await client.cancel(invocation) };
        if (action === "release" && method === "POST") {
          return { status: 200, value: { released: await client.release(invocation) } };
        }
        if (action === "events" && method === "GET") {
          const initial = await client.get(invocation);
          if (initial === undefined) {
            return reply(404, "not-found", "invocation-unavailable", "Requested Invocation is unavailable.");
          }
          response.writeHead(200, {
            "content-type": "text/event-stream; charset=utf-8",
            "cache-control": "no-cache, no-store",
            "x-accel-buffering": "no",
            "x-content-type-options": "nosniff",
          });
          response.flushHeaders();
          const keepalive = setInterval(() => {
            if (!response.destroyed && !response.writableEnded) response.write(": keepalive\n\n");
          }, 25_000);
          keepalive.unref();
          try {
            for await (const observation of client.observe(invocation, { signal })) {
              if (response.destroyed || response.writableEnded) break;
              if (!response.write(`event: observation\ndata: ${JSON.stringify(observation)}\n\n`)) {
                await new Promise<void>((resolveDrain, rejectDrain) => {
                  const done = () => {
                    signal.removeEventListener("abort", onAbort);
                    response.off("drain", onDrain);
                    response.off("close", onClose);
                  };
                  const onDrain = () => { done(); resolveDrain(); };
                  const onClose = () => { done(); resolveDrain(); };
                  const onAbort = () => { done(); rejectDrain(signal.reason); };
                  response.once("drain", onDrain);
                  response.once("close", onClose);
                  signal.addEventListener("abort", onAbort, { once: true });
                });
              }
            }
            if (!response.destroyed && !response.writableEnded) response.end();
          } catch (error) {
            if (!signal.aborted && !response.destroyed && !response.writableEnded) {
              const message = error instanceof Error ? error.message : String(error);
              response.write(`event: fault\ndata: ${JSON.stringify({ message })}\n\n`);
            }
          } finally {
            clearInterval(keepalive);
            if (!response.destroyed && !response.writableEnded) response.end();
          }
          return undefined;
        }
        if ((action === "publication" || action === undefined) && method === "GET") {
          const result = action === "publication" ? await client.publication(invocation) : await client.get(invocation);
          return result === undefined ? reply(404, "not-found", "invocation-unavailable", "Requested Invocation or Publication is unavailable.")
            : { status: 200, value: result };
        }
        if (action === "resources" && output !== undefined && resource !== undefined && (method === "GET" || method === "HEAD")) {
          const publication = await client.publication(invocation);
          const namedOutput = identity(decodeURIComponent(output), "Publication output");
          const namedResource = identity(decodeURIComponent(resource), "Publication resource");
          if (!publication || !Object.hasOwn(publication.outputs, namedOutput)
            || !Object.hasOwn(publication.outputs[namedOutput]!.resources, namedResource)) {
            return reply(404, "not-found", "resource-unavailable", "Requested Publication resource is unavailable.");
          }
          const source = await client.openResource(invocation, namedOutput, namedResource);
          try {
            response.writeHead(200, { "content-type": source.mediaType, "cache-control": "no-store",
              "x-content-type-options": "nosniff", "content-security-policy": "default-src 'none'; sandbox",
              ...(source.size === undefined ? {} : { "content-length": source.size }) });
            if (method === "HEAD") response.end();
            else await pipeline(source.bytes, response, { signal });
          } finally {
            source.close?.();
          }
          return undefined;
        }
      }
      return reply(404, "not-found", "route-unavailable", "Unknown Execution route.");
    } finally {
      await lease.close();
    }
  }

  return {
    async handle(request, response, signal) {
      const url = new URL(request.url ?? "/", "http://127.0.0.1");
      if (url.pathname !== "/api/execution" && !url.pathname.startsWith("/api/execution/")) return false;
      try {
        const result = await route(request, response, url, signal);
        if (result !== undefined && !response.destroyed) send(response, result.status, result.value);
      } catch (error) {
        if (response.destroyed) return true;
        if (response.headersSent) response.destroy();
        else if (error instanceof InvocationIdentityConflict) send(response, 409, envelope("conflict", "invocation-conflict", error.message));
        else if (error instanceof InvocationRejected) send(response, 422, envelope("rejected", "invocation-rejected", error.message));
        else send(response, 500, envelope("internal", "failed", error instanceof Error ? error.message : String(error)));
      } finally {
        request.resume();
      }
      return true;
    },
    async close() {
      await runtime.close();
    },
  };
}
