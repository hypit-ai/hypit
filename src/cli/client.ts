import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { applicationProtocolVersion, communityErrorCategory } from "@hypit/application";
import type { ExecutionRuntime } from "@hypit/execution";
import { createHttpExecutionRuntime, type ExecutionHttpRequestInit } from "@hypit/execution/node";
import {
  findNodeHypitApplicationEndpoint, waitForLocalApplication,
  type NodeHypitApplicationEndpoint, type NodeHypitApplicationEndpointOptions,
} from "../application-endpoint.js";
import {
  cleanupStaleLocalServiceEndpoint,
  endpointIsLive,
  isProcessAlive,
  localHttpFetch,
  readLocalServiceEndpoint,
  terminateProcessGracefully,
} from "../local-endpoint.js";
import { errorCategory, HypitError, type ErrorCategory } from "@hypit/project";
import { hostReleaseRelation, hypitRelease } from "../release.js";

export class LocalHostError extends Error {
  constructor(
    message: string, readonly status: number, readonly code?: string, readonly subject?: unknown,
    readonly category?: ErrorCategory, readonly owner?: string, readonly retryAfterMs?: number,
  ) { super(message); }
}

export class LocalHostClient {
  readonly #onDisconnect: (() => void) | undefined;

  constructor(
    readonly endpoint: NodeHypitApplicationEndpoint,
    options: { readonly onDisconnect?: () => void } = {},
  ) {
    this.#onDisconnect = options.onDisconnect;
  }

  async send(path: string, options: ExecutionHttpRequestInit = {}): Promise<Response> {
    let response: Response;
    try {
      response = await localHttpFetch(this.endpoint, path, options);
    } catch (error) {
      if (!options.signal?.aborted) {
        this.#onDisconnect?.();
      }
      throw error;
    }
    if (response.status === 401) {
      this.#onDisconnect?.();
    }
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      let value: unknown;
      try {
        value = text.length > 0 ? JSON.parse(text) : undefined;
      } catch {
        value = undefined;
      }
      const body = typeof value === "object" && value !== null ? value as Record<string, unknown> : undefined;
      // The community routes pass on the answer of HypiHub, which nests the code and the message.
      const nested = typeof body?.error === "object" && body.error !== null ? body.error as Record<string, unknown> : undefined;
      const message = nested?.message ?? body?.error;
      const code = nested?.code ?? body?.code;
      throw new LocalHostError(typeof message === "string" ? message : `Hypit Host returned HTTP ${response.status}.`, response.status,
        typeof code === "string" ? code : undefined, body?.subject,
        nested === undefined ? errorCategory(body?.category) : communityErrorCategory(response.status),
        nested !== undefined ? "community" : typeof body?.owner === "string" ? body.owner : undefined,
        typeof body?.retryAfterMs === "number" ? body.retryAfterMs : undefined);
    }
    return response;
  }

  async request<Result>(path: string, options: { readonly method?: string; readonly body?: unknown; readonly signal?: AbortSignal } = {}): Promise<Result> {
    const response = await this.send(path, {
      ...(options.method === undefined ? {} : { method: options.method }),
      ...(options.body === undefined
        ? {}
        : {
            headers: { "content-type": "application/json" },
            body: JSON.stringify(options.body),
          }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (response.status === 204) return undefined as Result;
    const text = await response.text();
    return (text.length > 0 ? JSON.parse(text) : undefined) as Result;
  }

  executionRuntime(): ExecutionRuntime {
    return createHttpExecutionRuntime((path, init) => this.send(path, init));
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

  async openProjectById(id: string, signal: AbortSignal) {
    return await this.request<{ readonly handle: string; readonly project: string }>("/api/application/projects",
      { method: "POST", body: { id }, signal });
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

function isManagedHostEnv(): boolean {
  return process.env.HYPIT_HOST_MANAGED === "1"
    || process.env.HYPIT_DEPLOYMENT?.trim().toLowerCase() === "remote";
}

export type ConnectLocalHostOptions = {
  readonly autoStart?: boolean;
};

/**
 * Reuses a protocol-compatible newer Host (never downgrades), upgrades an older idle Host via
 * graceful handover when this distribution can spawn a replacement CLI Host, and falls back to
 * reusing an older busy Host when its protocol is compatible.
 */
async function ensureCompatibleRelease(
  found: NodeHypitApplicationEndpoint,
  options: NodeHypitApplicationEndpointOptions & ConnectLocalHostOptions,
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

  // Read-only callers, externally managed hosts, and standalone bundles must never stop/hand over a running Host.
  if (options.autoStart === false || isManagedHostEnv() || siblingCliEntry() === undefined) {
    if (protocolCompatible) return found;
    throw new Error(
      `Running Hypit Host (release ${found.release}, protocol v${hostProtocol}, process ${found.process}) `
      + `is incompatible with this client (release ${hypitRelease}, protocol v${applicationProtocolVersion}). `
      + `Restart the managing host or run \`hypit host stop --force && hypit host start\`.`,
    );
  }

  const client = new LocalHostClient(found);
  try {
    await client.handover({ reason: "upgrade" }, signal);
    await waitForShutdown(found, signal);
    return undefined;
  } catch (error) {
    if (error instanceof LocalHostError && (error.code === "handover-blocked" || error.code === "host-managed")) {
      if (protocolCompatible) return found;
      throw new Error(
        `Running Hypit Host (release ${found.release}, protocol v${hostProtocol}, process ${found.process}) `
        + `cannot hand over to ${hypitRelease} (protocol v${applicationProtocolVersion}): ${error.message}`,
      );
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
    if (error instanceof LocalHostError && error.code === "host-managed") {
      throw error;
    }
    if (options.force === true) {
      const stopped = await terminateProcessGracefully(found.process, 5_000);
      if (stopped) {
        await cleanupStaleLocalServiceEndpoint("application", options);
        return found;
      }
    }
    throw error;
  }
}

/** Attaches to the user's Host, triggering graceful release handover or starting it detached when needed (unless autoStart is false). */
export async function connectLocalHost(
  options: NodeHypitApplicationEndpointOptions & ConnectLocalHostOptions,
  signal: AbortSignal,
): Promise<LocalHostClient> {
  const found = await findNodeHypitApplicationEndpoint(options);
  if (found !== undefined) {
    const compatible = await ensureCompatibleRelease(found, options, signal);
    if (compatible !== undefined) return new LocalHostClient(compatible);
  } else {
    if (options.autoStart === false || isManagedHostEnv()) {
      throw new HypitError(
        "unavailable",
        "host-not-running",
        isManagedHostEnv()
          ? "Hypit ApplicationHost is managed externally and is not currently running."
          : "Hypit ApplicationHost is not running. Run `hypit host start` (or run a write/setup tool such as studio_open or project_setup) before calling read-only tools.",
      );
    }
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

export type LocalHostConnector = {
  connect(signal: AbortSignal, options?: ConnectLocalHostOptions): Promise<LocalHostClient>;
  invalidate(): void;
};

/**
 * Single-owner reusable connector for ApplicationHost clients.
 * Reuses a live client across calls, automatically invalidates when the Host PID
 * exits or a transport/401 disconnect occurs, and deduplicates concurrent connects
 * without allowing one caller's abort to cancel another waiter.
 */
export function createLocalHostConnector(
  options: NodeHypitApplicationEndpointOptions = {},
): LocalHostConnector {
  let cached: LocalHostClient | undefined;
  let connecting: Promise<LocalHostClient> | undefined;
  let attemptController: AbortController | undefined;
  let waiters = 0;

  const invalidate = () => {
    cached = undefined;
  };

  const trackClient = (client: LocalHostClient): LocalHostClient => {
    const tracked = new LocalHostClient(client.endpoint, {
      onDisconnect: () => {
        if (cached === tracked) cached = undefined;
      },
    });
    cached = tracked;
    return tracked;
  };

  const connect = async (signal: AbortSignal, connectOptions?: ConnectLocalHostOptions): Promise<LocalHostClient> => {
    signal.throwIfAborted();
    if (cached !== undefined && isProcessAlive(cached.endpoint.process)) {
      return cached;
    }
    cached = undefined;
    if (connectOptions?.autoStart === false) {
      const client = await connectLocalHost({ ...options, autoStart: false }, signal);
      return trackClient(client);
    }
    if (connecting === undefined) {
      const controller = new AbortController();
      attemptController = controller;
      const attempt = connectLocalHost(options, controller.signal)
        .then(trackClient)
        .finally(() => {
          if (connecting === attempt) {
            connecting = undefined;
            attemptController = undefined;
          }
        });
      // Prevent unhandled rejection if all waiters abort before attempt settles.
      attempt.catch(() => undefined);
      connecting = attempt;
    }

    const activeAttempt = connecting;
    const activeController = attemptController;
    waiters += 1;
    try {
      return await new Promise<LocalHostClient>((resolveClient, rejectClient) => {
        const onAbort = () => {
          rejectClient(signal.reason ?? new DOMException("The operation was aborted.", "AbortError"));
        };
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener("abort", onAbort, { once: true });
        activeAttempt.then(
          client => {
            signal.removeEventListener("abort", onAbort);
            resolveClient(client);
          },
          error => {
            signal.removeEventListener("abort", onAbort);
            rejectClient(error);
          },
        );
      });
    } finally {
      waiters -= 1;
      if (waiters === 0 && activeController !== undefined && !activeController.signal.aborted && connecting === activeAttempt) {
        activeController.abort(signal.reason);
      }
    }
  };

  return { connect, invalidate };
}
