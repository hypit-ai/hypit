import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  readFile,
  rename,
  unlink,
  writeFile,
} from "node:fs/promises";
import { request as httpRequest } from "node:http";
import { tmpdir, userInfo } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hypitRelease } from "./release.js";

export type LocalService = "application" | "execution";
export type LocalServiceEndpoint<Service extends LocalService = LocalService> = {
  readonly format: `hypit.${Service}-endpoint`;
  readonly instance: string;
  /** Hypit distribution release of the running service. */
  readonly release: string;
  readonly protocolVersion?: number;
  readonly origin: string;
  readonly socket?: string;
  readonly token: string;
  readonly home?: string;
  readonly process: number;
};

export type LocalServiceEndpointOptions = {
  readonly path?: string;
};

export type LocalServiceEndpointLease<Service extends LocalService = LocalService> = {
  readonly endpoint: LocalServiceEndpoint<Service>;
  readonly path: string;
  close(): Promise<void>;
};

function runtimeUserTag(): string {
  try {
    const identity = typeof process.getuid === "function" ? String(process.getuid()) : userInfo().username;
    return identity.replace(/[^a-zA-Z0-9_-]/gu, "_") || "user";
  } catch {
    return "user";
  }
}

/**
 * Ephemeral OS runtime directory for process-scoped control sockets, lock files, and default endpoints.
 * Strictly isolated from durable `HYPIT_DATA_ROOT` so runtime artifacts never leak into workspace archives.
 */
function defaultRuntimeDirectory(): string {
  if (process.platform === "linux") {
    const runtime = process.env.XDG_RUNTIME_DIR?.trim();
    if (runtime !== undefined && runtime.length > 0) return join(runtime, "hypit");
  }
  return join(tmpdir(), `hypit-runtime-${runtimeUserTag()}`);
}

export function localServiceEndpointPath(
  service: LocalService, options: LocalServiceEndpointOptions = {},
): string {
  return options.path ?? join(defaultRuntimeDirectory(), service + ".json");
}

/**
 * Derive a short per-user local control socket path in the OS runtime directory.
 * Always stays decoupled from `HYPIT_DATA_ROOT` and within the 104-byte Unix `sun_path` limit;
 * on Windows returns a user-scoped Named Pipe.
 */
export function localControlSocketPath(endpointFile: string): string {
  const shortTag = createHash("sha256").update(resolve(endpointFile)).digest("hex").slice(0, 12);
  if (process.platform === "win32") {
    const user = runtimeUserTag();
    return `\\\\.\\pipe\\hypit-engine-${user}-${shortTag}`;
  }
  const preferred = join(defaultRuntimeDirectory(), `h-${shortTag}.sock`);
  if (Buffer.byteLength(preferred) <= 96) return preferred;
  return join(tmpdir(), `hypit-${shortTag}.sock`);
}

export function localHttpCall(
  target: { readonly origin: string; readonly socket?: string; readonly token?: string },
  path: string,
  options: {
    readonly method?: string;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
  } = {},
): Promise<{ readonly status: number; readonly body: string }> {
  const method = options.method ?? "GET";
  const payload = options.body === undefined ? undefined : JSON.stringify(options.body);
  const headers: Record<string, string> = {
    ...(target.token === undefined ? {} : { authorization: `Bearer ${target.token}` }),
    ...(payload === undefined ? {} : {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(payload)),
    }),
  };

  if (target.socket !== undefined) {
    return new Promise((resolve, reject) => {
      const req = httpRequest({
        socketPath: target.socket,
        path,
        method,
        headers: { host: "127.0.0.1", ...headers },
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.once("end", () => resolve({
          status: res.statusCode ?? 500,
          body: Buffer.concat(chunks).toString("utf8"),
        }));
        res.once("error", reject);
      });
      req.once("error", reject);
      req.end(payload);
    });
  }

  return (async () => {
    const url = new URL(path, target.origin);
    if (url.origin !== target.origin) throw new Error("The Host returned a URL outside its local origin.");
    const response = await fetch(url, {
      method,
      redirect: "error",
      headers,
      ...(payload === undefined ? {} : { body: payload }),
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    return { status: response.status, body: await response.text() };
  })();
}

function endpoint<Service extends LocalService>(value: unknown, service: Service): LocalServiceEndpoint<Service> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const selected = value as Partial<LocalServiceEndpoint<Service>>;
  if (selected.format !== `hypit.${service}-endpoint`
    || typeof selected.instance !== "string"
    || typeof selected.release !== "string"
    || (selected.protocolVersion !== undefined && !Number.isSafeInteger(selected.protocolVersion))
    || typeof selected.origin !== "string"
    || (selected.socket !== undefined && typeof selected.socket !== "string")
    || typeof selected.token !== "string"
    || !Number.isSafeInteger(selected.process)
    || (selected.home !== undefined && typeof selected.home !== "string")) return undefined;
  try {
    const origin = new URL(selected.origin);
    if (selected.origin !== origin.origin || origin.protocol !== "http:"
      || (origin.hostname !== "127.0.0.1" && origin.hostname !== "[::1]")) {
      return undefined;
    }
    if (selected.home !== undefined && new URL(selected.home).origin !== origin.origin) return undefined;
  } catch {
    return undefined;
  }
  return selected as LocalServiceEndpoint<Service>;
}

async function readEndpointFile<Service extends LocalService>(path: string, service: Service): Promise<LocalServiceEndpoint<Service> | undefined> {
  try {
    return endpoint(JSON.parse(await readFile(path, "utf8")) as unknown, service);
  } catch {
    return undefined;
  }
}

export function readLocalServiceEndpoint<Service extends LocalService>(service: Service, options: LocalServiceEndpointOptions = {}) {
  return readEndpointFile(localServiceEndpointPath(service, options), service);
}

export async function endpointIsLive(value: LocalServiceEndpoint, service: LocalService): Promise<boolean> {
  const probePath = service === "application" ? "/api/health" : "/";
  try {
    const response = await localHttpCall(value, probePath, { signal: AbortSignal.timeout(800) });
    if (response.status < 200 || response.status >= 300) return false;
    const observation = JSON.parse(response.body) as { service?: unknown; instance?: unknown };
    return observation.service === `hypit.${service}` && observation.instance === value.instance;
  } catch {
    return false;
  }
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return pid === process.pid;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return typeof error === "object" && error !== null && "code" in error && error.code === "EPERM";
  }
}

export async function terminateProcessGracefully(pid: number, timeoutMs = 4_000): Promise<boolean> {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid === process.pid) return false;
  if (!isProcessAlive(pid)) return true;
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return !isProcessAlive(pid);
  }
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isProcessAlive(pid)) return true;
    await delay(100);
  }
  return !isProcessAlive(pid);
}

/**
 * Remove stale endpoint and Unix control socket artifacts left behind by a dead or crashed Host
 * so a new single-instance Host can cleanly reclaim its fixed preferred port (41730).
 */
export async function cleanupStaleLocalServiceEndpoint(
  service: LocalService,
  options: LocalServiceEndpointOptions & { readonly terminateUnresponsive?: boolean } = {},
): Promise<boolean> {
  const path = localServiceEndpointPath(service, options);
  const found = await readEndpointFile(path, service);
  if (found === undefined) return false;
  if (await endpointIsLive(found, service)) return false;
  if (isProcessAlive(found.process)) {
    if (options.terminateUnresponsive !== true) return false;
    const exited = await terminateProcessGracefully(found.process);
    if (!exited) return false;
  }
  await unlink(path).catch(() => undefined);
  if (found.socket !== undefined && process.platform !== "win32") {
    await unlink(found.socket).catch(() => undefined);
  }
  return true;
}

export async function findLocalServiceEndpoint<Service extends LocalService>(
  service: Service, options: LocalServiceEndpointOptions = {},
): Promise<LocalServiceEndpoint<Service> | undefined> {
  const found = await readLocalServiceEndpoint(service, options);
  return found !== undefined && await endpointIsLive(found, service) ? found : undefined;
}

export async function waitForLocalService<Service extends LocalService>(service: Service, options: LocalServiceEndpointOptions, signal?: AbortSignal) {
  const deadline = Date.now() + 8_000;
  do {
    signal?.throwIfAborted();
    const endpoint = await findLocalServiceEndpoint(service, options);
    if (endpoint !== undefined) return endpoint;
    await delay(100, undefined, { signal });
  } while (Date.now() < deadline);
  throw new Error(`Hypit ${service} did not become ready. Run hypit ${service === "application" ? "host" : "execution"} start in the foreground.`);
}

export async function reserveLocalServiceEndpoint<Service extends LocalService>(
  service: Service, options: LocalServiceEndpointOptions = {},
) {
  const path = localServiceEndpointPath(service, options);
  const runtimeDir = defaultRuntimeDirectory();
  await mkdir(runtimeDir, { recursive: true, mode: 0o700 });
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const lockTag = createHash("sha256").update(resolve(path)).digest("hex").slice(0, 16);
  const lockPath = join(runtimeDir, `${service}-${lockTag}.lock.sqlite`);
  const { DatabaseSync } = await import("node:sqlite");
  let lock;
  try {
    lock = new DatabaseSync(lockPath);
    lock.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    lock?.close();
    if (typeof error === "object" && error !== null && "errcode" in error && error.errcode === 5) return undefined;
    throw error;
  }
  let published: LocalServiceEndpoint<Service> | undefined;
  let closed = false;
  const close = async () => {
    if (closed) return;
    closed = true;
    try {
      const current = await readEndpointFile(path, service);
      if (published !== undefined && current?.instance === published.instance) await unlink(path);
    } finally {
      lock.close();
    }
  };
  return {
    close,
    async publish(address: Omit<LocalServiceEndpoint, "format" | "release" | "process">): Promise<LocalServiceEndpointLease<Service>> {
      if (closed || published !== undefined) throw new Error(`Hypit ${service} endpoint publication is unavailable.`);
      const value: LocalServiceEndpoint<Service> = {
        format: `hypit.${service}-endpoint`,
        ...address,
        release: hypitRelease,
        process: process.pid,
      };
      const temporary = `${path}.${randomUUID()}.tmp`;
      try {
        await writeFile(temporary, `${JSON.stringify(value)}\n`, { mode: 0o600, flag: "wx" });
        await rename(temporary, path);
        published = value;
      } finally {
        await unlink(temporary).catch(() => undefined);
      }
      return { endpoint: value, path, close };
    },
  };
}
