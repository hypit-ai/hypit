import { spawn } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import {
  findNodeHypitApplicationEndpoint, waitForLocalApplication,
  type NodeHypitApplicationEndpoint, type NodeHypitApplicationEndpointOptions,
} from "../application-endpoint.js";
import { endpointIsLive, localHttpCall } from "../local-endpoint.js";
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
    const response = await localHttpCall(this.endpoint, path, options);
    if (response.status === 204) return undefined as Result;
    let value: unknown;
    try {
      value = response.body.length > 0 ? JSON.parse(response.body) : undefined;
    } catch {
      value = undefined;
    }
    if (response.status < 200 || response.status >= 300) {
      const message = typeof value === "object" && value !== null && "error" in value && typeof value.error === "string" ? value.error : undefined;
      const body = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
      throw new LocalHostError(message ?? `Hypit Host returned HTTP ${response.status}.`, response.status,
        typeof body?.code === "string" ? body.code : undefined, body?.subject,
        errorCategory(body?.category), typeof body?.owner === "string" ? body.owner : undefined,
        typeof body?.retryAfterMs === "number" ? body.retryAfterMs : undefined);
    }
    return value as Result;
  }

  async handover(
    options: { readonly reason?: "upgrade" | "stop"; readonly force?: boolean } = {},
    signal?: AbortSignal,
  ): Promise<{ readonly status: string; readonly instance: string; readonly release: string }> {
    return await this.request("/api/application/handover", {
      method: "POST",
      body: {
        reason: options.reason ?? "upgrade",
        ...(options.force === true ? { force: true } : {}),
      },
      ...(signal === undefined ? {} : { signal }),
    });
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

async function waitForShutdown(endpoint: NodeHypitApplicationEndpoint, signal?: AbortSignal): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    signal?.throwIfAborted();
    if (!await endpointIsLive(endpoint, "application")) return;
    await delay(100, undefined, { signal });
  }
  throw new Error(`Hypit Host (process ${endpoint.process}) did not finish shutting down within 5 seconds.`);
}

/** Requests graceful release handover when a running Host is from a different release. */
async function ensureCompatibleRelease(
  found: NodeHypitApplicationEndpoint,
  signal: AbortSignal,
): Promise<NodeHypitApplicationEndpoint | undefined> {
  if (found.release === hypitRelease) return found;
  const client = new LocalHostClient(found);
  try {
    await client.handover({ reason: "upgrade" }, signal);
  } catch (error) {
    if (error instanceof LocalHostError && error.code === "handover-blocked") {
      throw new Error(`Running Hypit Host (release ${found.release}, process ${found.process}) cannot hand over to ${hypitRelease}: ${error.message}`);
    }
    throw new Error(`The running Hypit Host (process ${found.process}) is release ${found.release}; this hypit command `
      + `is release ${hypitRelease}. Stop that Host (hypit host stop) or run release ${found.release}.`);
  }
  await waitForShutdown(found, signal);
  return undefined;
}

/** Stops a running Host cleanly (returns false when no Host is running). */
export async function stopLocalHost(
  options: NodeHypitApplicationEndpointOptions & { readonly force?: boolean },
  signal: AbortSignal,
): Promise<NodeHypitApplicationEndpoint | undefined> {
  const found = await findNodeHypitApplicationEndpoint(options);
  if (found === undefined) return undefined;
  const client = new LocalHostClient(found);
  await client.handover({ reason: "stop", ...(options.force === true ? { force: true } : {}) }, signal);
  await waitForShutdown(found, signal);
  return found;
}

/** Attaches to the user's Host, triggering graceful release handover or starting it detached when needed. */
export async function connectLocalHost(options: NodeHypitApplicationEndpointOptions, signal: AbortSignal): Promise<LocalHostClient> {
  const found = await findNodeHypitApplicationEndpoint(options);
  if (found !== undefined) {
    const compatible = await ensureCompatibleRelease(found, signal);
    if (compatible !== undefined) return new LocalHostClient(compatible);
  }
  const entry = fileURLToPath(new URL("../cli.js", import.meta.url));
  const child = spawn(process.execPath, [entry, "host", "start", ...(options.path === undefined ? [] : ["--endpoint-file", options.path])],
    { detached: true, stdio: "ignore", windowsHide: true });
  const failed = new Promise<never>((_resolve, reject) => { child.once("error", reject); });
  child.unref();
  const started = await Promise.race([failed, waitForLocalApplication(options, signal)]);
  if (started.release !== hypitRelease) {
    throw new Error(`Started Hypit Host reported release ${started.release}, expected ${hypitRelease}.`);
  }
  return new LocalHostClient(started);
}
