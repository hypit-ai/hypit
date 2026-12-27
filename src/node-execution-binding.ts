import {
  bindApplicationExecutionEnvironment,
  openApplicationExecutionDirectory,
  type AgentModelCatalog,
  type AgentModelOption,
  type ApplicationAccountController,
  type ApplicationExecutionAuthStatus,
  type ApplicationExecutionDirectory,
  type ApplicationExecutionEnvironmentProjection,
  type ApplicationExecutionObserver,
} from "@hypit/application";
import type { NodeApplicationExecutionAdapter } from "@hypit/application/node";
import type { ExecutionEnvironment } from "@hypit/execution";
import { isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import {
  createNodeExecutionRouter,
  NodeExecutionHostClient,
  type NodeExecutionDeployment,
  type NodeExecutionRouter,
} from "@hypit/execution/node";
import type { HypiHubCredentialSource } from "@hypit/provider-hypihub";
import type { OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";
import { findLocalServiceEndpoint, type LocalServiceEndpointOptions } from "./local-endpoint.js";
import { discoverLocalExecution } from "./local-execution.js";

function parseAuthStatus(value: unknown): ApplicationExecutionAuthStatus {
  if (value === "connected" || value === "disconnected" || value === "needs-refresh" || value === "reconnect") {
    return value;
  }
  return "unavailable";
}

async function readCatalogFromEnvironments(
  environments: readonly ExecutionEnvironment[],
  signal?: AbortSignal,
): Promise<AgentModelCatalog> {
  const modelsById = new Map<string, AgentModelOption>();
  const officialDefaults: Partial<Record<CapabilityProtocolId, string>> = {};
  for (const environment of environments) {
    const lease = environment.connect();
    try {
      const capabilities = await lease.client.capabilities(signal === undefined ? {} : { signal });
      for (const item of capabilities) {
        if (item.descriptor.status !== "active") continue;
        if (!modelsById.has(item.descriptor.id)) {
          modelsById.set(item.descriptor.id, {
            id: item.descriptor.id,
            title: item.descriptor.title,
            protocol: item.descriptor.protocol,
          });
        }
      }
      const defaults = await lease.client.defaults?.(signal === undefined ? {} : { signal });
      if (defaults !== undefined) {
        for (const [protocol, modelId] of Object.entries(defaults)) {
          if (isCapabilityProtocolId(protocol) && typeof modelId === "string" && !Object.hasOwn(officialDefaults, protocol)) {
            officialDefaults[protocol] = modelId;
          }
        }
      }
    } finally {
      await lease.close();
    }
  }
  return { models: [...modelsById.values()], officialDefaults };
}

function createEmbeddedExecutionObserver(
  deployments: readonly NodeExecutionDeployment[],
  checkUpdates?: () => void,
): ApplicationExecutionObserver {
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
    catalog: signal => readCatalogFromEnvironments(deployments.map(entry => entry.environment), signal),
    ...(checkUpdates === undefined ? {} : { checkUpdates }),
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
    async catalog(signal) {
      const client = await liveClient(signal);
      if (client === undefined) return undefined;
      const list = await client.environments(signal);
      if (list.length === 0) return undefined;
      const opened: ExecutionEnvironment[] = [];
      try {
        for (const item of list) {
          opened.push(await client.environment(item.id, signal));
        }
        return await readCatalogFromEnvironments(opened, signal);
      } finally {
        await Promise.allSettled(opened.map(env => env.close()));
      }
    },
  };
}

export type LocalExecutionBinding = {
  readonly account: ApplicationAccountController;
  readonly credential: HypiHubCredentialSource;
  readonly execution: ApplicationExecutionDirectory;
  readonly executionAdapter?: NodeApplicationExecutionAdapter;
  closeDeployments(): Promise<void>;
};

/**
 * Assembles the system Hypit Account controller together with either the embedded local
 * HypiHub Execution Environment (default) or an external ExecutionHost endpoint.
 * When `credentialFile` (`HYPIT_CREDENTIAL_FILE`) is supplied, AccountController and embedded
 * Execution share one file-backed `HypiHubCredentialSource` without touching local OAuth stores.
 */
export async function openLocalExecutionBinding(options: {
  readonly credentialFile?: string;
  readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
  readonly executionEndpointFile?: string;
  readonly cacheRoot?: string;
  readonly spoolRoot?: string | ((environmentId: string) => string);
  readonly accountConcurrency?: number;
  readonly protocolConcurrency?: Readonly<Partial<Record<CapabilityProtocolId, number>>>;
  readonly modelConcurrency?: Readonly<Record<string, number>>;
}): Promise<LocalExecutionBinding> {
  const { createManagedHypitAccountController, createNodeHypitAccountController } = await import("./hypit-account-node.js");
  let invalidateModels: () => void = () => {};
  let systemCredential: HypiHubCredentialSource;
  let account: ApplicationAccountController;

  if (options.credentialFile !== undefined && options.credentialFile.trim().length > 0) {
    const { openManagedHypiHubCredentialSource } = await import("./hypihub-managed-credential.js");
    const managed = openManagedHypiHubCredentialSource(options.credentialFile, {
      ...(process.env.HYPIHUB_BASE_URL?.trim() ? { fallbackOrigin: process.env.HYPIHUB_BASE_URL.trim() } : {}),
    });
    await managed.readSnapshot(true).catch(() => undefined);
    systemCredential = managed;
    account = createManagedHypitAccountController(managed, {
      onChanged: () => invalidateModels(),
    });
  } else {
    const { openNodeHypiHubOAuthConnection } = await import("./hypihub-auth-node.js");
    const oauthConnection = openNodeHypiHubOAuthConnection(options.oauth);
    systemCredential = oauthConnection;
    account = createNodeHypitAccountController(oauthConnection, {
      onChanged: () => invalidateModels(),
    });
  }

  if (options.executionEndpointFile !== undefined) {
    const execOptions: LocalServiceEndpointOptions = { path: options.executionEndpointFile };
    const discover = discoverLocalExecution(execOptions);
    const observer = createExternalExecutionObserver(execOptions);
    const execution = openApplicationExecutionDirectory([], () => discover, observer);
    return {
      account,
      credential: systemCredential,
      execution,
      closeDeployments: async () => {},
    };
  }

  let executionRouter: NodeExecutionRouter | undefined;
  try {
    const { openLocalHypiHubDeployment } = await import("./execution-hypihub.js");
    const onAuthorizationChanged = () => {
      invalidateModels();
      // Refreshing account emits `account.changed`, which ApplicationHost forwards to `execution.refresh()`.
      void account.refresh().catch(() => undefined);
    };
    let execution: ApplicationExecutionDirectory | undefined;
    const embedded = await openLocalHypiHubDeployment({
      credential: systemCredential,
      hostAccount: true,
      ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
      ...(options.spoolRoot === undefined ? {} : { spoolRoot: options.spoolRoot }),
      ...(options.accountConcurrency === undefined ? {} : { accountConcurrency: options.accountConcurrency }),
      ...(options.protocolConcurrency === undefined ? {} : { protocolConcurrency: options.protocolConcurrency }),
      ...(options.modelConcurrency === undefined ? {} : { modelConcurrency: options.modelConcurrency }),
      onAuthorizationChanged,
      onCatalogUpdated: () => execution?.notifyChanged(),
    });
    invalidateModels = embedded.invalidateModels;
    executionRouter = createNodeExecutionRouter({
      environments: [embedded],
      onAuthorizationChanged,
    });
    const observer = createEmbeddedExecutionObserver([embedded], () => embedded.checkCatalog());
    execution = openApplicationExecutionDirectory(
      [bindApplicationExecutionEnvironment(embedded.environment, undefined, {
        setAccountConcurrency: embedded.setAccountConcurrency,
      })],
      undefined,
      observer,
    );
    const router = executionRouter;
    return {
      account,
      credential: systemCredential,
      execution,
      executionAdapter: router,
      closeDeployments: () => router.closeDeployments(),
    };
  } catch (error) {
    await Promise.resolve(account.close?.()).catch(() => undefined);
    if (executionRouter !== undefined) {
      await executionRouter.closeDeployments().catch(() => undefined);
    }
    throw error;
  }
}
