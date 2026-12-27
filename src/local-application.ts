import { randomInt } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { ApplicationCapabilitiesInput } from "@hypit/application";
import { openNodeApplicationStateStore } from "@hypit/application/node";
import type { PictureWorkerBackend } from "@hypit/render-local";
import { openNodeHypitApplication, openNodeHypitApplicationServer } from "./application-node.js";
import {
  findNodeHypitApplicationEndpoint, reserveNodeHypitApplicationEndpoint,
  type NodeHypitApplicationEndpointOptions,
} from "./application-endpoint.js";
import { resolveEnvExecutionConcurrency } from "./execution-node.js";
import type { OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";
import {
  cleanupStaleLocalServiceEndpoint,
  localControlSocketPath,
  localServiceEndpointPath,
} from "./local-endpoint.js";
import { nodeHypitDataRoot, nodeHypitDefaultProjectsDir } from "./node-data-root.js";
import { openLocalExecutionBinding, type LocalExecutionBinding } from "./node-execution-binding.js";

function resolveHostRuntimePolicy(explicit?: {
  readonly capabilities?: ApplicationCapabilitiesInput;
  readonly trustedProxy?: boolean;
  readonly frameAncestors?: string;
  readonly credentialFile?: string;
}) {
  const envRemote = process.env.HYPIT_DEPLOYMENT?.trim().toLowerCase() === "remote";
  const deployment = explicit?.capabilities?.deployment ?? (envRemote ? "remote" : "local");
  const localFilesystem = explicit?.capabilities?.localFilesystem ?? (deployment !== "remote");
  const managedHost = explicit?.capabilities?.managedHost
    ?? (process.env.HYPIT_HOST_MANAGED === "1" || deployment === "remote");
  const trustedProxy = explicit?.trustedProxy ?? (process.env.HYPIT_TRUSTED_PROXY === "1");
  const frameAncestors = explicit?.frameAncestors ?? process.env.HYPIT_FRAME_ANCESTORS;
  const credentialFile = explicit?.credentialFile?.trim()
    || process.env.HYPIT_CREDENTIAL_FILE?.trim()
    || undefined;
  return {
    capabilities: { deployment, localFilesystem, managedHost },
    disableLocalBrowser: deployment === "remote",
    trustedProxy,
    frameAncestors,
    credentialFile,
  };
}

function resolveIdleTimeoutMs(explicit: number | undefined, managedHost: boolean): number | undefined {
  if (managedHost) return undefined;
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
    readonly onAccountChanged?: () => void;
    readonly executionEndpointFile?: string;
    readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
    readonly localPictureBackend?: PictureWorkerBackend;
    readonly capabilities?: ApplicationCapabilitiesInput;
    readonly trustedProxy?: boolean;
    readonly frameAncestors?: string;
    readonly credentialFile?: string;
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

  let binding: LocalExecutionBinding | undefined;
  let unsubscribeAccount: (() => void) | undefined;
  let application: ReturnType<typeof openNodeHypitApplication> | undefined;
  let server: ReturnType<typeof openNodeHypitApplicationServer> | undefined;
  const lifetime = new AbortController();
  try {
    const policy = resolveHostRuntimePolicy({
      ...(options.capabilities === undefined ? {} : { capabilities: options.capabilities }),
      ...(options.trustedProxy === undefined ? {} : { trustedProxy: options.trustedProxy }),
      ...(options.frameAncestors === undefined ? {} : { frameAncestors: options.frameAncestors }),
      ...(options.credentialFile === undefined ? {} : { credentialFile: options.credentialFile }),
    });
    const state = openNodeApplicationStateStore({
      dataRoot: nodeHypitDataRoot(),
      defaultProjectsDir: nodeHypitDefaultProjectsDir(),
    });
    const initialConcurrency = resolveEnvExecutionConcurrency() ?? state.settings().executionConcurrency;
    binding = await openLocalExecutionBinding({
      ...(policy.credentialFile === undefined ? {} : { credentialFile: policy.credentialFile }),
      ...(options.oauth === undefined ? {} : { oauth: options.oauth }),
      ...(options.executionEndpointFile === undefined ? {} : { executionEndpointFile: options.executionEndpointFile }),
      accountConcurrency: initialConcurrency,
    });
    if (options.onAccountChanged !== undefined) {
      unsubscribeAccount = binding.account.subscribe(() => options.onAccountChanged?.());
    }

    const localPictureVideo = {
      ...(process.env.HYPIT_FFMPEG_PATH?.trim() ? { ffmpegPath: process.env.HYPIT_FFMPEG_PATH.trim() } : {}),
      ...(process.env.HYPIT_FFPROBE_PATH?.trim() ? { ffprobePath: process.env.HYPIT_FFPROBE_PATH.trim() } : {}),
      ...(process.env.HYPIT_CHROME_PATH?.trim() ? { chromePath: process.env.HYPIT_CHROME_PATH.trim() } : {}),
    };
    application = openNodeHypitApplication({
      state,
      capabilities: policy.capabilities,
      disableLocalBrowser: policy.disableLocalBrowser,
      localPictureVideo,
      ...(options.localPictureBackend === undefined ? {} : { localPictureBackend: options.localPictureBackend }),
      account: binding.account,
      credential: binding.credential,
      execution: binding.execution,
      closeExecution: true,
    });
    const explicitPort = options.port !== undefined;
    const port = options.port ?? application.settings().preferredPort;
    const endpointFile = localServiceEndpointPath("application", options);
    const socketPath = options.socketPath ?? localControlSocketPath(endpointFile);
    const idleTimeoutMs = resolveIdleTimeoutMs(options.idleTimeoutMs, policy.capabilities.managedHost);
    let closeHost: (() => Promise<void>) | undefined;
    server = openNodeHypitApplicationServer({
      application,
      port,
      allowPortFallback: !explicitPort,
      socketPath,
      trustedProxy: policy.trustedProxy,
      ...(policy.frameAncestors === undefined ? {} : { frameAncestors: policy.frameAncestors }),
      ...(idleTimeoutMs === undefined ? {} : { idleTimeoutMs }),
      onShutdownRequested: (reason) => {
        void closeHost?.().catch(() => undefined).finally(() => {
          options.onShutdown?.(reason);
        });
      },
      localPictureVideo,
      ...(binding.executionAdapter === undefined ? {} : { executionAdapter: binding.executionAdapter }),
    });
    const selectedServer = server;
    const selectedApplication = application;
    const selectedBinding = binding;
    closeHost = async () => {
      lifetime.abort();
      unsubscribeAccount?.();
      unsubscribeAccount = undefined;
      try {
        await selectedServer.close();
        await selectedApplication.close();
        await selectedBinding.closeDeployments();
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
    unsubscribeAccount?.();
    unsubscribeAccount = undefined;
    try {
      if (server !== undefined) await server.close();
      if (application !== undefined) await application.close();
      else if (binding !== undefined) {
        await binding.account.close?.();
        await binding.execution.close();
      }
      if (binding !== undefined) await binding.closeDeployments();
    } finally {
      await reservation.close();
    }
    throw error;
  }
}
