import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  bindApplicationExecutionEnvironment,
  openApplicationExecutionDirectory,
  type ApplicationExecutionAuthStatus,
  type ApplicationExecutionEnvironmentProjection,
  type ApplicationExecutionObserver,
} from "@hypit/application";
import {
  createNodeExecutionRouter,
  NodeExecutionHostClient,
  type NodeExecutionDeployment,
  type NodeExecutionRouter,
} from "@hypit/execution/node";
import { openNodeHypitApplication, openNodeHypitApplicationServer } from "./application-node.js";
import {
  findNodeHypitApplicationEndpoint, reserveNodeHypitApplicationEndpoint,
  type NodeHypitApplicationEndpointOptions,
} from "./application-endpoint.js";
import type { OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";
import {
  cleanupStaleLocalServiceEndpoint,
  findLocalServiceEndpoint,
  localControlSocketPath,
  localServiceEndpointPath,
  type LocalServiceEndpointOptions,
} from "./local-endpoint.js";
import { discoverLocalExecution } from "./local-execution.js";

function parseAuthStatus(value: unknown): ApplicationExecutionAuthStatus {
  if (value === "connected" || value === "disconnected" || value === "needs-refresh" || value === "reconnect") {
    return value;
  }
  return "unavailable";
}

function createEmbeddedExecutionObserver(deployments: readonly NodeExecutionDeployment[]): ApplicationExecutionObserver {
  return {
    async observe(signal) {
      signal?.throwIfAborted();
      return await Promise.all(deployments.map(async ({ environment, authorization }): Promise<ApplicationExecutionEnvironmentProjection> => {
        let authStatus: ApplicationExecutionAuthStatus = "unavailable";
        if (authorization !== undefined) {
          try {
            const auth = await authorization.status();
            authStatus = parseAuthStatus(auth.status);
          } catch {
            // Keep authStatus unavailable if credential inspection fails.
          }
        }
        return { ...environment.projection, online: true, authStatus };
      }));
    },
    async doctor(environmentId, signal) {
      const deployment = deployments.find((entry) => entry.environment.projection.id === environmentId);
      if (deployment === undefined) {
        return [{ severity: "error", code: "environment-unavailable", message: `Execution Environment ${environmentId} is unavailable.` }];
      }
      if (deployment.environment.doctor === undefined) return [];
      return await deployment.environment.doctor(undefined, signal ?? AbortSignal.timeout(8_000));
    },
  };
}

function createExternalExecutionObserver(options: LocalServiceEndpointOptions): ApplicationExecutionObserver {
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
        return [{ severity: "warning", code: "execution-stopped", message: "External ExecutionHost is not running." }];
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

function resolveIdleTimeoutMs(explicit?: number): number | undefined {
  if (explicit !== undefined) return explicit > 0 ? explicit : undefined;
  const raw = process.env.HYPIT_IDLE_TIMEOUT_MS?.trim();
  if (raw !== undefined && raw.length > 0) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed > 0 ? parsed : undefined;
  }
  return 10 * 60_000;
}

export async function startLocalApplication(
  options: NodeHypitApplicationEndpointOptions & {
    readonly port?: number;
    readonly socketPath?: string;
    readonly idleTimeoutMs?: number;
    readonly onShutdown?: (reason: "handover" | "stop" | "idle") => void;
    readonly executionEndpointFile?: string;
    readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
  },
) {
  const deadline = Date.now() + 8_000;
  let reservation;
  do {
    const existing = await findNodeHypitApplicationEndpoint(options);
    if (existing !== undefined) return { endpoint: existing };
    await cleanupStaleLocalServiceEndpoint("application", options);
    reservation = await reserveNodeHypitApplicationEndpoint(options);
    if (reservation !== undefined) break;
    // Concurrent SQLite writers can both lose the first lock attempt on a new file.
    await delay(randomInt(50, 120));
  } while (Date.now() < deadline);
  if (reservation === undefined) throw new Error("Hypit Host startup is busy. Try again when the running Host is ready.");

  let application: ReturnType<typeof openNodeHypitApplication> | undefined;
  let server: ReturnType<typeof openNodeHypitApplicationServer> | undefined;
  let execution: ReturnType<typeof openApplicationExecutionDirectory> | undefined;
  let executionRouter: NodeExecutionRouter | undefined;
  let account: ReturnType<typeof import("./hypit-account-node.js").createNodeHypitAccountController> | undefined;
  const lifetime = new AbortController();
  try {
    // System-level Hypit Account owned by ApplicationHost and reused by the default HypiHub Execution Environment.
    const { openNodeHypiHubOAuthConnection } = await import("./hypihub-auth-node.js");
    const { createNodeHypitAccountController } = await import("./hypit-account-node.js");
    const systemCredential = openNodeHypiHubOAuthConnection(options.oauth);
    let invalidateHypiHubModels = () => {};
    const notifyIdentityChanged = () => {
      invalidateHypiHubModels();
      if (!lifetime.signal.aborted) {
        void application?.refreshExecution(lifetime.signal).catch(() => undefined);
      }
    };
    account = createNodeHypitAccountController(systemCredential, {
      onChanged: notifyIdentityChanged,
    });

    if (options.executionEndpointFile === undefined) {
      // Unified local Engine: embed the default local Execution Environment directly in ApplicationHost,
      // reusing the system Hypit Account credential rather than owning a separate login.
      const { openLocalHypiHubDeployment } = await import("./execution-hypihub.js");
      const notifyExecutionAuthChanged = () => {
        invalidateHypiHubModels();
        if (!lifetime.signal.aborted) {
          void application?.refreshAccount(lifetime.signal).catch(() => undefined);
          void application?.refreshExecution(lifetime.signal).catch(() => undefined);
        }
      };
      const embedded = await openLocalHypiHubDeployment({
        credential: systemCredential,
        onAuthorizationChanged: notifyExecutionAuthChanged,
      });
      invalidateHypiHubModels = embedded.invalidateModels;
      executionRouter = createNodeExecutionRouter({
        environments: [embedded],
        onAuthorizationChanged: notifyExecutionAuthChanged,
      });
      const observer = createEmbeddedExecutionObserver([embedded]);
      execution = openApplicationExecutionDirectory(
        [bindApplicationExecutionEnvironment(embedded.environment)],
        undefined,
        observer,
      );
    } else {
      const execOptions: LocalServiceEndpointOptions = { path: options.executionEndpointFile };
      const discover = discoverLocalExecution(execOptions);
      const observer = createExternalExecutionObserver(execOptions);
      execution = openApplicationExecutionDirectory([], () => discover, observer);
    }

    const localHtmlVideo = {
      ...(process.env.HYPIT_FFMPEG_PATH?.trim() ? { ffmpegPath: process.env.HYPIT_FFMPEG_PATH.trim() } : {}),
      ...(process.env.HYPIT_FFPROBE_PATH?.trim() ? { ffprobePath: process.env.HYPIT_FFPROBE_PATH.trim() } : {}),
      ...(process.env.HYPIT_CHROME_PATH?.trim() ? { chromePath: process.env.HYPIT_CHROME_PATH.trim() } : {}),
      ...(process.env.HYPIT_ELECTRON_PATH?.trim() ? { electronPath: process.env.HYPIT_ELECTRON_PATH.trim() } : {}),
    };
    application = openNodeHypitApplication({ localHtmlVideo, account, execution, closeExecution: true });
    const explicitPort = options.port !== undefined;
    const port = options.port ?? application.settings().preferredPort;
    const endpointFile = localServiceEndpointPath("application", options);
    const socketPath = options.socketPath ?? localControlSocketPath(endpointFile);
    const idleTimeoutMs = resolveIdleTimeoutMs(options.idleTimeoutMs);
    let closeHost: (() => Promise<void>) | undefined;
    server = openNodeHypitApplicationServer({
      application,
      port,
      allowPortFallback: !explicitPort,
      socketPath,
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
      onShutdownRequested: (reason) => {
        void closeHost?.().catch(() => undefined).finally(() => {
          options.onShutdown?.(reason);
        });
      },
      localHtmlVideo,
      ...(executionRouter === undefined ? {} : { executionAdapter: executionRouter }),
    });
    const selectedServer = server;
    const selectedApplication = application;
    const selectedExecutionRouter = executionRouter;
    closeHost = async () => {
      lifetime.abort();
      try {
        await selectedServer.close();
        await selectedApplication.close();
        if (selectedExecutionRouter !== undefined) await selectedExecutionRouter.closeDeployments();
      } finally {
        await reservation.close();
      }
    };
    await Promise.all([
      selectedApplication.refreshAccount(lifetime.signal).catch(() => undefined),
      selectedApplication.refreshExecution(lifetime.signal).catch(() => undefined),
    ]);
    const publication = await reservation.publish(await selectedServer.listen());

    return {
      endpoint: publication.endpoint,
      close: closeHost,
    };
  } catch (error) {
    lifetime.abort();
    try {
      if (server !== undefined) await server.close();
      if (application !== undefined) await application.close();
      else {
        await account?.close?.();
        await execution?.close();
      }
      if (executionRouter !== undefined) await executionRouter.closeDeployments();
    } finally {
      await reservation.close();
    }
    throw error;
  }
}
