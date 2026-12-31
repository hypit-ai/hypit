import { EndpointServiceError } from "@hypit/hypit/endpoint";
import { EndpointHttpError, retryAfterMs } from "@hypit/hypit/endpoint/http";

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function safeSeedVideoReason(value: string): string {
  return value.replace(/https?:\/\/\S+/giu, "[redacted-url]");
}

export class SeedVideoServiceError extends EndpointServiceError {}

export class SeedVideoHttpError extends EndpointHttpError {
  constructor(
    status: number,
    response: { readonly headers: Headers },
    bodyText: string,
    request: { readonly method: string; readonly path: string; readonly model?: string },
  ) {
    let body: Record<string, unknown> | undefined;
    try { body = record(JSON.parse(bodyText)); } catch { /* Non-JSON gateway failure */ }
    const error = record(body?.error);
    const code = text(error?.code) ?? text(body?.code) ?? "SEEDVIDEO_HTTP_ERROR";
    const reason = text(body?.detail) ?? text(error?.message) ?? text(body?.message)
      ?? (body === undefined ? text(bodyText.slice(0, 2000)) : undefined);
    const requestId = text(response.headers.get("x-request-id"));
    const facts = [
      `SeedVideo HTTP ${status}`, code, `${request.method} ${request.path}`,
      ...(request.model === undefined ? [] : [`model=${request.model}`]),
      ...(requestId === undefined ? [] : [`request=${requestId}`]),
    ];
    super(
      code,
      `${facts.join("; ")}${reason === undefined ? "" : `: ${safeSeedVideoReason(reason)}`}`,
      status,
      retryAfterMs(response.headers),
    );
  }
}

export function seedVideoTaskFailure(task: Record<string, unknown>, id: string): SeedVideoServiceError | undefined {
  const status = String(task.status);
  if (!["failed", "cancelled", "canceled", "expired"].includes(status)) return undefined;
  const refunded = task.refunded === true ? " (refunded=true)" : "";
  const reason = text(task.error_message) ?? text(task.error);
  return new SeedVideoServiceError(
    "SEEDVIDEO_TASK_FAILED",
    `SeedVideo task ${id} ${status}${refunded}${reason === undefined ? "" : `: ${safeSeedVideoReason(reason)}`}`,
  );
}
