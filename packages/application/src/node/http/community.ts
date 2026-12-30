import type { IncomingMessage, ServerResponse } from "node:http";
import { CommunityRequestError, type ApplicationHost } from "../../index.js";
import { fail, readBody, sendJson, type ApplicationHttpSecurity } from "./security.js";

export type CommunityRoutesContext = {
  readonly application: ApplicationHost;
  readonly security: ApplicationHttpSecurity;
};

const prefix = "/api/community/";
const methods = new Set(["GET", "POST", "PUT", "DELETE"]);

/**
 * `/api/community/*` is `/v1/community/*` of HypiHub, requested with the access token of the account. The answer is
 * passed on as it is, so that errors keep the form the community page knows. The token never leaves the Host.
 */
export async function handleCommunityRoutes(
  ctx: CommunityRoutesContext,
  request: IncomingMessage,
  response: ServerResponse,
  url: URL,
  trustedSocket: boolean,
): Promise<boolean> {
  if (!url.pathname.startsWith(prefix)) return false;
  if (!ctx.security.authorized(request, trustedSocket)) {
    fail(response, "unauthorized", "authorization-required", "Application authorization is required.");
    return true;
  }
  const refuse = (status: number, code: string, message: string) => sendJson(response, status, { error: { code, message } });
  const { community } = ctx.application;
  const method = request.method ?? "GET";
  if (community === undefined) {
    refuse(503, "community_unavailable", "This Host is not connected to the community.");
    return true;
  }
  if (!methods.has(method)) {
    refuse(405, "invalid_request", `${method} is not available in the community.`);
    return true;
  }
  const disconnected = new AbortController();
  response.once("close", () => disconnected.abort());
  const body = method === "GET" ? Buffer.alloc(0) : await readBody(request, 1024 * 1024);
  let answer: Response;
  let content: Buffer;
  try {
    answer = await community.send(`/v1/community/${url.pathname.slice(prefix.length)}${url.search}`, {
      method,
      ...(body.length === 0 ? {} : { body, contentType: "application/json" }),
      signal: disconnected.signal,
    });
    content = Buffer.from(await answer.arrayBuffer());
  } catch (error) {
    if (response.destroyed) return true;
    if (!(error instanceof CommunityRequestError)) throw error;
    refuse(error.status, error.code, error.message);
    return true;
  }
  const retryAfter = answer.headers.get("retry-after");
  response.writeHead(answer.status, {
    "content-type": answer.headers.get("content-type") ?? "application/json; charset=utf-8",
    ...(answer.status === 204 ? {} : { "content-length": content.length }),
    "cache-control": "no-store",
    "content-security-policy": "default-src 'none'; sandbox",
    "x-content-type-options": "nosniff",
    ...(retryAfter === null ? {} : { "retry-after": retryAfter }),
  });
  response.end(answer.status === 204 ? undefined : content);
  return true;
}
