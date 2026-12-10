import {
  bindApplicationExecutionEnvironment,
  openApplicationExecutionDirectory,
  type ApplicationAccountController,
  type ApplicationExecutionAuthStatus,
  type ApplicationExecutionDirectory,
  type ApplicationExecutionEnvironmentProjection,
  type ApplicationExecutionObserver,
} from "@hypit/application";
import type { NodeApplicationExecutionAdapter } from "@hypit/application/node";
import {
  createNodeExecutionRouter,
  NodeExecutionHostClient,
  type NodeExecutionDeployment,
  type NodeExecutionRouter,
} from "@hypit/execution/node";
import type { OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";
import { findLocalServiceEndpoint, type LocalServiceEndpointOptions } from "./local-endpoint.js";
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

export type LocalExecutionBinding = {
  readonly account: ApplicationAccountController;
  readonly execution: ApplicationExecutionDirectory;
  readonly executionAdapter?: NodeApplicationExecutionAdapter;
  closeDeployments(): Promise<void>;
};

/**
 * Assembles the system Hypit Account controller together with either the embedded local
 * HypiHub Execution Environment (default) or an external ExecutionHost endpoint.
 * Account changes flow unidirectionally through ApplicationHost's `account.changed` subscription.
 */
export async function openLocalExecutionBinding(options: {
  readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
  readonly executionEndpointFile?: string;
}): Promise<LocalExecutionBinding> {
  const { openNodeHypiHubOAuthConnection } = await import("./hypihub-auth-node.js");
  const { createNodeHypitAccountController } = await import("./hypit-account-node.js");
  const systemCredential = openNodeHypiHubOAuthConnection(options.oauth);

  let invalidateModels: () => void = () => {};
  const account = createNodeHypitAccountController(systemCredential, {
    onChanged: () => invalidateModels(),
  });

  if (options.executionEndpointFile !== undefined) {
    const execOptions: LocalServiceEndpointOptions = { path: options.executionEndpointFile };
    const discover = discoverLocalExecution(execOptions);
    const observer = createExternalExecutionObserver(execOptions);
    const execution = openApplicationExecutionDirectory([], () => discover, observer);
    return {
      account,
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
    const embedded = await openLocalHypiHubDeployment({
      credential: systemCredential,
      onAuthorizationChanged,
    });
    invalidateModels = embedded.invalidateModels;
    executionRouter = createNodeExecutionRouter({
      environments: [embedded],
      onAuthorizationChanged,
    });
    const observer = createEmbeddedExecutionObserver([embedded]);
    const execution = openApplicationExecutionDirectory(
      [bindApplicationExecutionEnvironment(embedded.environment)],
      undefined,
      observer,
    );
    const router = executionRouter;
    return {
      account,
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
