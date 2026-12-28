import {
  bindApplicationExecutionRuntime,
  openApplicationExecutionService,
  type AgentModelCatalog,
  type AgentModelOption,
  type ApplicationAccountController,
  type ApplicationExecutionObserver,
  type ApplicationExecutionService,
} from "@hypit/application";
import type { NodeApplicationExecutionAdapter } from "@hypit/application/node";
import type { ExecutionRuntime } from "@hypit/execution";
import { isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import { createNodeExecutionRouter, type NodeExecutionRouter } from "@hypit/execution/node";
import type { HypiHubCredentialSource } from "@hypit/hypihub";
import { openNodeHypiHubRuntime } from "./execution-node.js";
import type { OpenNodeHypiHubOAuthConnectionOptions } from "./hypihub-auth-node.js";

async function readCatalogFromRuntime(
  runtime: ExecutionRuntime,
  signal?: AbortSignal,
): Promise<AgentModelCatalog> {
  const modelsById = new Map<string, AgentModelOption>();
  const officialDefaults: Partial<Record<CapabilityProtocolId, string>> = {};
  const lease = runtime.connect();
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
  return { models: [...modelsById.values()], officialDefaults };
}

function createEmbeddedExecutionObserver(
  runtime: ExecutionRuntime,
  getCatalogRevision: () => string | undefined,
  checkUpdates?: () => void,
): ApplicationExecutionObserver {
  return {
    async observe(signal) {
      signal?.throwIfAborted();
      const catalogRevision = getCatalogRevision();
      return {
        available: true,
        ...(catalogRevision === undefined ? {} : { catalogRevision }),
      };
    },
    catalog: signal => readCatalogFromRuntime(runtime, signal),
    ...(checkUpdates === undefined ? {} : { checkUpdates }),
  };
}

export type LocalExecutionBinding = {
  readonly account: ApplicationAccountController;
  readonly credential: HypiHubCredentialSource;
  readonly execution: ApplicationExecutionService;
  readonly executionAdapter: NodeApplicationExecutionAdapter;
  closeDeployment(): Promise<void>;
};

/**
 * Assembles the system Hypit Account controller together with the embedded HypiHub Execution runtime.
 * When `credentialFile` (`HYPIT_CREDENTIAL_FILE`) is supplied, AccountController and embedded Execution
 * share one file-backed `HypiHubCredentialSource` without touching local OAuth stores.
 */
export async function openLocalExecutionBinding(options: {
  readonly credentialFile?: string;
  readonly oauth?: OpenNodeHypiHubOAuthConnectionOptions;
  readonly cacheRoot?: string;
  readonly spoolRoot?: string;
  readonly accountConcurrency?: number;
  readonly protocolConcurrency?: Readonly<Partial<Record<CapabilityProtocolId, number>>>;
  readonly modelConcurrency?: Readonly<Record<string, number>>;
}): Promise<LocalExecutionBinding> {
  const { createManagedHypitAccountController, createNodeHypitAccountController } = await import("./hypit-account-node.js");
  let invalidateModels: () => void = () => {};
  let checkCatalog: () => void = () => {};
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

  let executionRouter: NodeExecutionRouter | undefined;
  try {
    let execution: ApplicationExecutionService | undefined;
    let catalogRevision: string | undefined;
    const runtime = await openNodeHypiHubRuntime({
      credential: systemCredential,
      ...(options.cacheRoot === undefined ? {} : { cacheRoot: options.cacheRoot }),
      ...(options.spoolRoot === undefined ? {} : { spoolRoot: options.spoolRoot }),
      ...(options.accountConcurrency === undefined ? {} : { accountConcurrency: options.accountConcurrency }),
      ...(options.protocolConcurrency === undefined ? {} : { protocolConcurrency: options.protocolConcurrency }),
      ...(options.modelConcurrency === undefined ? {} : { modelConcurrency: options.modelConcurrency }),
      onCatalogUpdated: (snapshot) => {
        catalogRevision = snapshot.official.revision;
        execution?.notifyChanged({ catalogRevision });
      },
      onBackendReady: (hooks) => {
        catalogRevision = hooks.catalogRevision;
        invalidateModels = hooks.invalidateModels;
        checkCatalog = hooks.checkCatalog;
      },
    });
    executionRouter = createNodeExecutionRouter({ runtime });
    const observer = createEmbeddedExecutionObserver(runtime, () => catalogRevision, () => checkCatalog());
    execution = openApplicationExecutionService(
      bindApplicationExecutionRuntime(runtime, undefined, {
        setAccountConcurrency: limit => runtime.setAccountConcurrency(limit),
      }),
      observer,
      catalogRevision === undefined ? undefined : { catalogRevision },
    );
    const router = executionRouter;
    return {
      account,
      credential: systemCredential,
      execution,
      executionAdapter: router,
      closeDeployment: () => router.close(),
    };
  } catch (error) {
    await Promise.resolve(account.close?.()).catch(() => undefined);
    if (executionRouter !== undefined) {
      await executionRouter.close().catch(() => undefined);
    }
    throw error;
  }
}
