import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { applicationProtocolVersion } from "@hypit/application";
import {
  findNodeHypitApplicationEndpoint, waitForLocalApplication,
  type NodeHypitApplicationEndpoint, type NodeHypitApplicationEndpointOptions,
} from "../application-endpoint.js";
import {
  cleanupStaleLocalServiceEndpoint,
  endpointIsLive,
  isProcessAlive,
  localHttpCall,
  readLocalServiceEndpoint,
  terminateProcessGracefully,
} from "../local-endpoint.js";
import { errorCategory, type ErrorCategory } from "@hypit/project";
import { hostReleaseRelation, hypitRelease } from "../release.js";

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

function siblingCliEntry(): string | undefined {
  const candidate = fileURLToPath(new URL("../cli.js", import.meta.url));
  return existsSync(candidate) ? candidate : undefined;
}

/**
 * Reuses a protocol-compatible newer Host (never downgrades), upgrades an older idle Host via
 * graceful handover when this distribution can spawn a replacement CLI Host, and falls back to
 * reusing an older busy Host when its protocol is compatible.
 */
async function ensureCompatibleRelease(
  found: NodeHypitApplicationEndpoint,
  options: NodeHypitApplicationEndpointOptions,
  signal: AbortSignal,
): Promise<NodeHypitApplicationEndpoint | undefined> {
  const hostProtocol = found.protocolVersion ?? 1;
  const protocolCompatible = hostProtocol === applicationProtocolVersion;
  const relation = hostReleaseRelation(found.release, hypitRelease);

  if (relation === "match" && protocolCompatible) return found;

  if (relation === "host-newer") {
    if (protocolCompatible) return found;
    throw new Error(
      `Running Hypit Host (release ${found.release}, protocol v${hostProtocol}) is newer and incompatible `
      + `with this CLI (release ${hypitRelease}, protocol v${applicationProtocolVersion}). `
      + `Upgrade your CLI (npm install -g @hypit/hypit@latest) instead of stopping the Host.`,
    );
  }

  // Standalone bundles (e.g. hypit-mcp.mjs) do not ship a sibling cli.js Host binary.
  // Never shut down a user's running Host unless we can reliably spawn its replacement.
  if (siblingCliEntry() === undefined) {
    if (protocolCompatible) return found;
    throw new Error(
      `Running Hypit Host (release ${found.release}, protocol v${hostProtocol}, process ${found.process}) `
      + `is incompatible with this MCP server (release ${hypitRelease}, protocol v${applicationProtocolVersion}). `
      + `Upgrade/restart Hypit Desktop or run \`hypit host stop --force && hypit host start\`.`,
    );
  }

  const client = new LocalHostClient(found);
  try {
    await client.handover({ reason: "upgrade" }, signal);
    await waitForShutdown(found, signal);
    return undefined;
  } catch (error) {
    if (error instanceof LocalHostError && error.code === "handover-blocked") {
      if (protocolCompatible) return found;
      throw new Error(
        `Running Hypit Host (release ${found.release}, protocol v${hostProtocol}, process ${found.process}) `
        + `cannot hand over to ${hypitRelease} (protocol v${applicationProtocolVersion}): ${error.message}`,
      );
    }
    if (error instanceof LocalHostError && (error.status === 404 || error.status === 405 || error.code === "operation-unavailable")) {
      // Older Host releases lacked /api/application/handover; fall back to clean SIGTERM handover.
      const stopped = await terminateProcessGracefully(found.process, 5_000);
      if (stopped) {
        await cleanupStaleLocalServiceEndpoint("application", options);
        return undefined;
      }
    }
    if (protocolCompatible && await endpointIsLive(found, "application")) {
      return found;
    }
    throw new Error(`The running Hypit Host (process ${found.process}) is release ${found.release}; this hypit command `
      + `is release ${hypitRelease}. Stop that Host (hypit host stop --force) or run release ${found.release}.`);
  }
}

/** Stops a running Host cleanly (returns undefined when no Host is running). */
export async function stopLocalHost(
  options: NodeHypitApplicationEndpointOptions & { readonly force?: boolean },
  signal: AbortSignal,
): Promise<NodeHypitApplicationEndpoint | undefined> {
  const found = await findNodeHypitApplicationEndpoint(options);
  if (found === undefined) {
    const stale = await readLocalServiceEndpoint("application", options);
    if (stale === undefined) return undefined;
    if (options.force === true && isProcessAlive(stale.process)) {
      const stopped = await terminateProcessGracefully(stale.process, 5_000);
      if (!stopped) throw new Error(`Could not stop unresponsive Hypit Host (process ${stale.process}).`);
    }
    await cleanupStaleLocalServiceEndpoint("application", { ...options, terminateUnresponsive: options.force === true });
    return stale;
  }
  const client = new LocalHostClient(found);
  try {
    await client.handover({ reason: "stop", ...(options.force === true ? { force: true } : {}) }, signal);
    await waitForShutdown(found, signal);
    return found;
  } catch (error) {
    const unsupported = error instanceof LocalHostError
      && (error.status === 404 || error.status === 405 || error.code === "operation-unavailable");
    if (unsupported || options.force === true) {
      const stopped = await terminateProcessGracefully(found.process, 5_000);
      if (stopped) {
        await cleanupStaleLocalServiceEndpoint("application", options);
        return found;
      }
    }
    throw error;
  }
}

/** Attaches to the user's Host, triggering graceful release handover or starting it detached when needed. */
export async function connectLocalHost(options: NodeHypitApplicationEndpointOptions, signal: AbortSignal): Promise<LocalHostClient> {
  const found = await findNodeHypitApplicationEndpoint(options);
  if (found !== undefined) {
    const compatible = await ensureCompatibleRelease(found, options, signal);
    if (compatible !== undefined) return new LocalHostClient(compatible);
  } else {
    await cleanupStaleLocalServiceEndpoint("application", options);
  }
  const entry = siblingCliEntry();
  const hostArgs = ["host", "start", ...(options.path === undefined ? [] : ["--endpoint-file", options.path])];
  const command = entry === undefined ? "hypit" : process.execPath;
  const args = entry === undefined ? hostArgs : [entry, ...hostArgs];
  const child = spawn(command, args, {
    cwd: homedir(),
    detached: true,
    stdio: "ignore",
    windowsHide: true,
  });
  const spawnReady = new Promise<void>((resolveSpawn, rejectSpawn) => {
    child.once("error", (error) => {
      const code = (error as NodeJS.ErrnoException).code;
      if (entry === undefined && code === "ENOENT") {
        rejectSpawn(new Error(
          "Hypit ApplicationHost is not running, and `hypit` was not found on PATH. "
          + "Install/start Hypit Desktop or run `hypit host start` (or pass --endpoint-file <path>).",
        ));
        return;
      }
      rejectSpawn(error);
    });
    child.once("spawn", () => {
      child.unref();
      resolveSpawn();
    });
  });
  await spawnReady;
  const started = await waitForLocalApplication(options, signal);
  const startedProtocol = started.protocolVersion ?? 1;
  if (startedProtocol !== applicationProtocolVersion) {
    throw new Error(
      `Started Hypit Host reported protocol v${startedProtocol} (release ${started.release}), `
      + `expected protocol v${applicationProtocolVersion}.`,
    );
  }
  if (started.release !== hypitRelease && hostReleaseRelation(started.release, hypitRelease) !== "host-newer") {
    throw new Error(`Started Hypit Host reported release ${started.release}, expected ${hypitRelease}.`);
  }
  return new LocalHostClient(started);
}
