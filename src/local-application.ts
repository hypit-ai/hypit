import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  openApplicationExecutionDirectory,
  type ApplicationExecutionAuthStatus,
  type ApplicationExecutionEnvironmentProjection,
  type ApplicationExecutionObserver,
} from "@hypit/application";
import { NodeExecutionHostClient } from "@hypit/execution/node";
import { openNodeHypitApplication, openNodeHypitApplicationServer } from "./application-node.js";
import {
  findNodeHypitApplicationEndpoint, reserveNodeHypitApplicationEndpoint,
  type NodeHypitApplicationEndpointOptions,
} from "./application-endpoint.js";
import { findLocalServiceEndpoint, type LocalServiceEndpointOptions } from "./local-endpoint.js";
import { connectLocalExecution, discoverLocalExecution } from "./local-execution.js";

function parseAuthStatus(value: unknown): ApplicationExecutionAuthStatus {
  if (value === "connected" || value === "disconnected" || value === "needs-refresh" || value === "reconnect") {
    return value;
  }
  return "unavailable";
}

function createLocalExecutionObserver(options: LocalServiceEndpointOptions): ApplicationExecutionObserver {
  async function liveClient(signal?: AbortSignal): Promise<NodeExecutionHostClient | undefined> {
    const endpoint = await findLocalServiceEndpoint("execution", options);
    if (endpoint === undefined) return undefined;
    signal?.throwIfAborted();
    return new NodeExecutionHostClient({ origin: endpoint.origin, token: endpoint.token });
  }

  return {
    async observe(signal) {
      const client = await liveClient(signal);
      if (client === undefined) return [];
      const environments = await client.environments(signal);
      return await Promise.all(environments.map(async (env): Promise<ApplicationExecutionEnvironmentProjection> => {
        let authStatus: ApplicationExecutionAuthStatus = "unavailable";
        try {
          const auth = await client.request<{ readonly status?: unknown }>(`${client.path(env.id)}/auth`, {
            ...(signal === undefined ? {} : { signal }),
          });
          authStatus = parseAuthStatus(auth?.status);
        } catch {
          // Environments without an auth endpoint stay reported as unavailable.
        }
        return { ...env, online: true, authStatus };
      }));
    },
    async doctor(environmentId, signal) {
      const client = await liveClient(signal);
      if (client === undefined) {
        return [{ severity: "warning", code: "execution-stopped", message: "Local ExecutionHost is not running." }];
      }
      const env = await client.environment(environmentId, signal);
      try {
        if (env.doctor === undefined) return [];
        return await env.doctor(undefined, signal ?? AbortSignal.timeout(8_000));
      } finally {
        await env.close();
      }
    },
  };
}

export async function startLocalApplication(
  options: NodeHypitApplicationEndpointOptions & { readonly port?: number; readonly executionEndpointFile?: string },
) {
  const deadline = Date.now() + 8_000;
  let reservation;
  do {
    const existing = await findNodeHypitApplicationEndpoint(options);
    if (existing !== undefined) return { endpoint: existing };
    reservation = await reserveNodeHypitApplicationEndpoint(options);
    if (reservation !== undefined) break;
    // Concurrent SQLite writers can both lose the first lock attempt on a new file.
    await delay(randomInt(50, 120));
  } while (Date.now() < deadline);
  if (reservation === undefined) throw new Error("Hypit Host startup is busy. Try again when the running Host is ready.");

  let application: ReturnType<typeof openNodeHypitApplication> | undefined;
  let server: ReturnType<typeof openNodeHypitApplicationServer> | undefined;
  let execution: ReturnType<typeof openApplicationExecutionDirectory> | undefined;
  const lifetime = new AbortController();
  try {
    const execOptions: LocalServiceEndpointOptions = options.executionEndpointFile === undefined
      ? {}
      : { path: options.executionEndpointFile };
    const discover = discoverLocalExecution(execOptions);
    const observer = createLocalExecutionObserver(execOptions);
    execution = openApplicationExecutionDirectory([], () => discover, observer);
    const localHtmlVideo = {
      ...(process.env.HYPIT_FFMPEG_PATH?.trim() ? { ffmpegPath: process.env.HYPIT_FFMPEG_PATH.trim() } : {}),
      ...(process.env.HYPIT_FFPROBE_PATH?.trim() ? { ffprobePath: process.env.HYPIT_FFPROBE_PATH.trim() } : {}),
      ...(process.env.HYPIT_CHROME_PATH?.trim() ? { chromePath: process.env.HYPIT_CHROME_PATH.trim() } : {}),
      ...(process.env.HYPIT_ELECTRON_PATH?.trim() ? { electronPath: process.env.HYPIT_ELECTRON_PATH.trim() } : {}),
    };
    application = openNodeHypitApplication({ localHtmlVideo, execution, closeExecution: true });
    const explicitPort = options.port !== undefined;
    const port = options.port ?? application.settings().preferredPort;
    server = openNodeHypitApplicationServer({
      application,
      port,
      allowPortFallback: !explicitPort,
      localHtmlVideo,
    });
    const selectedServer = server;
    const selectedApplication = application;
    const publication = await reservation.publish(await server.listen());

    // Non-blocking local ExecutionHost discovery & default background bootstrap.
    // Closing ApplicationHost intentionally preserves ExecutionHost so in-flight jobs finish.
    void (async () => {
      try {
        if (options.executionEndpointFile === undefined) {
          await connectLocalExecution(execOptions, lifetime.signal);
        }
        await selectedApplication.refreshExecution(lifetime.signal);
      } catch {
        // Non-fatal: authoring and NLE workflows remain usable even if ExecutionHost is offline.
      }
    })();

    return {
      endpoint: publication.endpoint,
      close: async () => {
        lifetime.abort();
        try {
          await selectedServer.close();
          await selectedApplication.close();
        } finally {
          await reservation.close();
        }
      },
    };
  } catch (error) {
    lifetime.abort();
    try {
      if (server !== undefined) await server.close();
      if (application !== undefined) await application.close();
      else await execution?.close();
    } finally {
      await reservation.close();
    }
    throw error;
  }
}
