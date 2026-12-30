import { createHash } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createHypiHubOAuthConnection, DEFAULT_HYPIHUB_CLIENT_ID, HypiHubOAuthError,
  type HypiHubOAuthAttempt, type HypiHubOAuthConnection, type HypiHubOAuthStatus, type HypiHubOAuthStore,
} from "@hypit/hypihub";
import { openLocalHypiHubCredentialSlot } from "./hypihub-credential-node.js";

export type OpenNodeHypiHubOAuthConnectionOptions = {
  readonly id?: string;
  readonly store?: HypiHubOAuthStore;
  readonly baseUrl?: string;
  readonly clientId?: string;
  readonly scopes?: readonly string[];
  readonly fetch?: typeof globalThis.fetch;
  readonly requestTimeoutMs?: number;
};

/**
 * Select one credential slot owned by this host. Opening it never launches a browser. `HYPIHUB_BASE_URL` and
 * `HYPIHUB_CLIENT_ID` select another HypiHub, such as a test environment, with a login of its own.
 */
export function openNodeHypiHubOAuthConnection({
  id = "hypihub", store, ...options
}: OpenNodeHypiHubOAuthConnectionOptions = {}): HypiHubOAuthConnection {
  if (!/^[a-z][a-z0-9.-]{0,191}$/u.test(id)) throw new Error("HypiHub OAuth credential slot id is invalid.");
  const baseUrl = options.baseUrl ?? (process.env.HYPIHUB_BASE_URL?.trim() || "https://hypit.ai");
  const clientId = options.clientId ?? (process.env.HYPIHUB_CLIENT_ID?.trim() || DEFAULT_HYPIHUB_CLIENT_ID);
  const { origin } = new URL(baseUrl);
  const slot = createHash("sha256").update(JSON.stringify(
    clientId === DEFAULT_HYPIHUB_CLIENT_ID ? [origin, id] : [origin, id, clientId],
  )).digest("hex");
  return createHypiHubOAuthConnection({
    ...options, baseUrl, clientId, id: `oauth:${slot}`, store: store ?? openLocalHypiHubCredentialSlot(slot),
  });
}

export type NodeHypiHubAuthorization = {
  readonly authorizationUrl: string;
  readonly expiresAt: number;
  readonly result: Promise<HypiHubOAuthStatus>;
  submit(codeWithState: string): Promise<HypiHubOAuthStatus>;
  cancel(): void;
};

/** Accept a same-machine browser callback or the hosted page's copyable code#state. */
export async function beginNodeHypiHubAuthorization(
  connection: HypiHubOAuthConnection,
  options: { readonly timeoutMs?: number; readonly manual?: boolean } = {},
): Promise<NodeHypiHubAuthorization> {
  const server = options.manual === true ? undefined : createServer();
  if (server !== undefined) {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => { server.off("error", reject); resolve(); });
    });
  }
  let attempt: HypiHubOAuthAttempt;
  try {
    attempt = connection.beginAuthorization({
      ...(server === undefined ? {} : { callbackPort: (server.address() as AddressInfo).port }),
      ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
    });
  } catch (error) {
    server?.close();
    throw error;
  }
  let resolve!: (status: HypiHubOAuthStatus) => void;
  let reject!: (error: unknown) => void;
  const result = new Promise<HypiHubOAuthStatus>((success, failure) => { resolve = success; reject = failure; });
  // Callers can submit later, even if the attempt expired in the meantime.
  void result.catch(() => undefined);
  const timer = setTimeout(() => cancel(new Error("Hypit authorization timed out.")), Math.max(1, attempt.expiresAt - Date.now()));
  let accepting = true;
  attempt.signal.addEventListener("abort", () => cancel(), { once: true });
  server?.once("error", () => cancel(new Error("The Hypit loopback listener failed.")));

  function close() {
    clearTimeout(timer);
    server?.close();
  }

  function cancel(error: Error = new HypiHubOAuthError("hypihub-authorization-cancelled", "Hypit authorization was cancelled.")) {
    if (!accepting) return;
    accepting = false;
    attempt.cancel();
    close();
    reject(error);
  }

  function complete(state: string, code: string | undefined, error?: string) {
    accepting = false;
    close();
    void attempt.complete({ state, ...(code === undefined ? {} : { code }), ...(error === undefined ? {} : { error }) })
      .then(resolve, reject);
  }

  server?.on("request", (request, response) => {
    response.setHeader("cache-control", "no-store");
    response.setHeader("connection", "close");
    const target = new URL(`http://127.0.0.1${request.url?.startsWith("/") ? request.url : "/"}`);
    const origin = typeof request.headers.origin === "string" ? request.headers.origin : undefined;

    if (!accepting || target.pathname !== "/callback") {
      response.writeHead(404).end();
      return;
    }

    if (request.method === "OPTIONS") {
      if (origin !== attempt.callbackOrigin) {
        console.warn(`[hypit-auth] Rejected OAuth preflight from unexpected origin: ${origin ?? "(none)"} (expected ${attempt.callbackOrigin})`);
        response.writeHead(403).end();
        return;
      }
      const requestedHeaders = typeof request.headers["access-control-request-headers"] === "string"
        ? request.headers["access-control-request-headers"].trim()
        : "";
      const headers: Record<string, string> = {
        "access-control-allow-origin": attempt.callbackOrigin,
        "access-control-allow-methods": "GET, OPTIONS",
        "access-control-allow-private-network": "true",
        "access-control-max-age": "60",
        "vary": "Origin, Access-Control-Request-Private-Network, Access-Control-Request-Headers",
      };
      if (requestedHeaders.length > 0) {
        headers["access-control-allow-headers"] = requestedHeaders;
      }
      response.writeHead(204, headers).end();
      return;
    }

    if (origin !== undefined) {
      if (origin !== attempt.callbackOrigin) {
        console.warn(`[hypit-auth] Rejected OAuth callback from unexpected origin: ${origin} (expected ${attempt.callbackOrigin})`);
        response.writeHead(403).end();
        return;
      }
      response.setHeader("access-control-allow-origin", attempt.callbackOrigin);
      response.setHeader("access-control-allow-private-network", "true");
      response.setHeader("vary", "Origin");
    }

    const state = target.searchParams.get("state");
    if (target.searchParams.getAll("state").length !== 1 || !attempt.acceptsState(state)) {
      console.warn("[hypit-auth] Rejected OAuth callback with missing or mismatched state.");
      response.writeHead(404).end();
      return;
    }

    const code = target.searchParams.get("code");
    const error = target.searchParams.get("error");
    if (request.method !== "GET" || state === null || (code === null) === (error === null)
      || target.searchParams.getAll("code").length > 1 || target.searchParams.getAll("error").length > 1) {
      console.warn("[hypit-auth] Rejected malformed OAuth callback parameters.");
      response.writeHead(400).end();
      return;
    }

    if (origin === undefined) {
      response.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      response.end("<!doctype html><meta charset=\"utf-8\"><title>Hypit</title><p>Authorization received. You can return to Hypit Studio and close this tab.</p>");
    } else {
      response.writeHead(204).end();
    }
    complete(state, code ?? undefined, error ?? undefined);
  });

  return {
    authorizationUrl: attempt.authorizationUrl,
    expiresAt: attempt.expiresAt,
    result,
    async submit(value) {
      const parts = value.trim().split("#");
      const [code, state] = parts;
      if (!accepting || parts.length !== 2 || !code || !state || !attempt.acceptsState(state)) {
        throw new Error("Enter code#state from the page for this Hypit authorization attempt.");
      }
      complete(state, code);
      return await result;
    },
    cancel: () => cancel(),
  };
}
