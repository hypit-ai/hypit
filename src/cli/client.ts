import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  findNodeHypitApplicationEndpoint, waitForLocalApplication,
  type NodeHypitApplicationEndpoint, type NodeHypitApplicationEndpointOptions,
} from "../application-endpoint.js";
import { errorCategory, type ErrorCategory } from "@hypit/project";
import { hypitRelease } from "../release.js";

export class LocalHostError extends Error {
  constructor(
    message: string, readonly status: number, readonly code?: string, readonly subject?: unknown,
    readonly category?: ErrorCategory, readonly owner?: string, readonly retryAfterMs?: number,
  ) { super(message); }
}

export class LocalHostClient {
  constructor(readonly endpoint: NodeHypitApplicationEndpoint) {}

  async request<Result>(path: string, options: { readonly method?: string; readonly body?: unknown; readonly signal?: AbortSignal } = {}): Promise<Result> {
    const url = new URL(path, this.endpoint.origin);
    if (url.origin !== this.endpoint.origin) throw new Error("The Host returned a URL outside its local origin.");
    const response = await fetch(url, {
      method: options.method ?? "GET", redirect: "error",
      headers: { authorization: `Bearer ${this.endpoint.token}`, ...(options.body === undefined ? {} : { "content-type": "application/json" }) },
      ...(options.body === undefined ? {} : { body: JSON.stringify(options.body) }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (response.status === 204) return undefined as Result;
    const value: unknown = await response.json().catch(() => undefined);
    if (!response.ok) {
      const message = typeof value === "object" && value !== null && "error" in value && typeof value.error === "string" ? value.error : undefined;
      const body = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
      throw new LocalHostError(message ?? `Hypit Host returned HTTP ${response.status}.`, response.status,
        typeof body?.code === "string" ? body.code : undefined, body?.subject,
        errorCategory(body?.category), typeof body?.owner === "string" ? body.owner : undefined,
        typeof body?.retryAfterMs === "number" ? body.retryAfterMs : undefined);
    }
    return value as Result;
  }

  async openProject(root: string, signal: AbortSignal) {
    return await this.request<{ readonly handle: string; readonly project: string }>("/api/application/projects",
      { method: "POST", body: { root }, signal });
  }

  async registerProject(root: string, signal: AbortSignal) {
    return await this.request<{ readonly id: string; readonly name: string; readonly root: string }>("/api/application/projects/register",
      { method: "POST", body: { root }, signal });
  }

  async bootstrapUrl(next: string, signal: AbortSignal) {
    return await this.request<{ readonly url: string; readonly next: string }>("/api/application/auth/bootstrap",
      { method: "POST", body: { next }, signal });
  }

  async closeProject(handle: string) {
    await this.request(`/api/application/project-leases/${encodeURIComponent(handle)}`, { method: "DELETE" });
  }
}

/** Rejects a running Host of another release instead of operating on a contract this command does not know. */
function sameRelease(endpoint: NodeHypitApplicationEndpoint): NodeHypitApplicationEndpoint {
  if (endpoint.release === hypitRelease) return endpoint;
  throw new Error(`The running Hypit Host (process ${endpoint.process}) is release ${endpoint.release}; this hypit command `
    + `is release ${hypitRelease}. Stop that Host or run the hypit command of release ${endpoint.release}.`);
}

/** Attaches to the user's Host, starting it as a detached process when none is running. */
export async function connectLocalHost(options: NodeHypitApplicationEndpointOptions, signal: AbortSignal): Promise<LocalHostClient> {
  const found = await findNodeHypitApplicationEndpoint(options);
  if (found !== undefined) return new LocalHostClient(sameRelease(found));
  const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
  const child = spawn(process.execPath, [entry, "host", "start", ...(options.path === undefined ? [] : ["--endpoint-file", options.path])],
    { detached: true, stdio: "ignore", windowsHide: true });
  const failed = new Promise<never>((_resolve, reject) => { child.once("error", reject); });
  child.unref();
  return new LocalHostClient(sameRelease(await Promise.race([failed, waitForLocalApplication(options, signal)])));
}
