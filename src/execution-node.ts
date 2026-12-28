import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openLocalExecutionRuntime } from "@hypit/execution/node";
import type { ExecutionFinding, ExecutionRuntime } from "@hypit/execution";
import { isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import { createHypiHubBackend, type HypiHubOptions } from "@hypit/hypihub";
import {
  bundledModelDirectory,
  openOfficialModelCatalogSource,
  type NodeModelCatalogSnapshot,
} from "./model-catalog-node.js";
import { nodeHypitCacheRoot, nodeHypitDataRoot } from "./node-data-root.js";

export * from "@hypit/execution/node";
export {
  bundledModelDirectory,
  defaultOfficialModelsUrl,
  loadNodeModelCatalog,
  loadOfficialModelCatalog,
  openOfficialModelCatalogSource,
  readOfficialModelsSnapshot,
  resolveOfficialModelsCatalogUrl,
  type NodeModelCatalogSnapshot,
  type OfficialModelCatalog,
  type OfficialModelCatalogSource,
  type OfficialModelCatalogSourceOptions,
} from "./model-catalog-node.js";
export {
  createStaticHypiHubCredential,
  type HypiHubCredentialSource,
  type HypiHubOAuthConnection,
  type HypiHubOAuthRecord,
  type HypiHubOAuthStatus,
  type HypiHubOAuthStore,
} from "@hypit/hypihub";
export * from "./hypihub-auth-node.js";
export { nodeHypitDataRoot } from "./node-data-root.js";

export const DEFAULT_HYPIHUB_ACCOUNT_CONCURRENCY = 8;

/** Parse `HYPIT_EXECUTION_CONCURRENCY` when explicitly set to a positive safe integer. */
export function resolveEnvExecutionConcurrency(): number | undefined {
  const raw = process.env.HYPIT_EXECUTION_CONCURRENCY?.trim();
  if (raw === undefined || raw.length === 0) return undefined;
  if (!/^\d+$/u.test(raw)) return undefined;
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 1 ? parsed : undefined;
}

export type NodeHypiHubRuntime = ExecutionRuntime & {
  /** Update the account-level concurrent generation limit live without disrupting in-flight work. */
  setAccountConcurrency(limit: number): void;
};

export type OpenNodeHypiHubRuntimeOptions = HypiHubOptions & {
  readonly dataRoot?: string;
  /** Optional override for the ephemeral Delivery Spool root (defaults to `<HYPIT_CACHE_ROOT>/execution-spool` when using the standard data root, or `<dataRoot>/spool` for custom data roots). */
  readonly spoolRoot?: string;
  /** Optional override for the shared Hypit cache root holding `<root>/execution-spool/` and `<root>/channels/models/`. */
  readonly cacheRoot?: string;
  readonly accountConcurrency?: number;
  /** A complete bundled snapshot directory selected by this deployment. */
  readonly modelDirectory?: string;
  /** Explicit CDN models channel URL override, or `null` to disable remote hot-updates. */
  readonly catalogUrl?: string | null;
  /** Background CDN poll interval in ms. Defaults to 15 minutes when remote sync is enabled. */
  readonly catalogPollIntervalMs?: number;
  /** Optional configured subset of the official Capability Catalog, by model id. */
  readonly capabilities?: readonly string[];
  /** Optional narrower in-flight limits, by protocol id. */
  readonly protocolConcurrency?: Readonly<Partial<Record<CapabilityProtocolId, number>>>;
  /** Optional narrower in-flight limits, by model id. */
  readonly modelConcurrency?: Readonly<Record<string, number>>;
  /** Notified whenever a validated CDN hot-update swaps the active catalog. */
  readonly onCatalogUpdated?: (snapshot: NodeModelCatalogSnapshot) => void;
  /** Receives hooks to invalidate cached HypiHub cards or trigger an immediate CDN check. */
  readonly onBackendReady?: (hooks: {
    readonly catalogRevision: string;
    readonly invalidateModels: () => void;
    readonly checkCatalog: () => void;
  }) => void;
};

/** Compose the local durable Execution runtime backed exclusively by HypiHub. */
export async function openNodeHypiHubRuntime(options: OpenNodeHypiHubRuntimeOptions): Promise<NodeHypiHubRuntime> {
  const {
    dataRoot,
    spoolRoot,
    cacheRoot,
    modelDirectory,
    catalogUrl,
    catalogPollIntervalMs,
    accountConcurrency = resolveEnvExecutionConcurrency() ?? DEFAULT_HYPIHUB_ACCOUNT_CONCURRENCY,
    protocolConcurrency = {},
    modelConcurrency = {},
    capabilities,
    onCatalogUpdated,
    onBackendReady,
    ...hubOptions
  } = options;

  const executionDataRoot = dataRoot ?? join(nodeHypitDataRoot(), "execution", "hypihub");
  const resolvedCacheRoot = cacheRoot ?? (dataRoot === undefined ? nodeHypitCacheRoot() : join(dataRoot, "cache"));
  const resolvedSpoolRoot = spoolRoot ?? (
    dataRoot !== undefined
      ? undefined
      : join(resolvedCacheRoot, "execution-spool")
  );

  const selectFromSnapshot = (loaded: NodeModelCatalogSnapshot) => {
    const catalog = capabilities === undefined ? loaded.descriptors : capabilities.map(capability => {
      const descriptor = loaded.descriptors.find(item => item.id === capability);
      if (descriptor === undefined) throw new Error(`The official Capability Catalog does not describe ${capability}.`);
      return descriptor;
    });
    const configured = new Set(catalog.map(item => item.id));
    for (const capability of Object.keys(modelConcurrency)) {
      if (!configured.has(capability)) throw new Error(`HypiHub model limit refers to unselected Capability ${capability}.`);
    }
    const defaults: Partial<Record<CapabilityProtocolId, string>> = {};
    for (const [protocol, modelId] of Object.entries(loaded.official.defaults) as [CapabilityProtocolId, string | undefined][]) {
      if (modelId !== undefined && configured.has(modelId)) {
        defaults[protocol] = modelId;
      }
    }
    return { catalog, configured, defaults };
  };

  let handleCatalogUpdate: ((next: NodeModelCatalogSnapshot) => void) | undefined;
  const effectiveCatalogUrl = modelDirectory !== undefined && catalogUrl === undefined ? null : catalogUrl;
  const catalogSource = openOfficialModelCatalogSource({
    cacheRoot: resolvedCacheRoot,
    bundledDirectory: modelDirectory ?? bundledModelDirectory,
    ...(effectiveCatalogUrl === undefined ? {} : { catalogUrl: effectiveCatalogUrl }),
    ...(effectiveCatalogUrl === null ? {} : { pollIntervalMs: catalogPollIntervalMs ?? 15 * 60_000 }),
    ...(hubOptions.fetch === undefined ? {} : { fetch: hubOptions.fetch }),
    onUpdated: next => handleCatalogUpdate?.(next),
  });

  try {
    let current = await catalogSource.load();
    let selected = selectFromSnapshot(current);

    const hypihub = createHypiHubBackend({
      ...hubOptions,
      catalog: selected.catalog,
      publicCachePath: join(executionDataRoot, "public-catalog.json"),
    });

    let accountRevision = randomUUID();
    onBackendReady?.({
      catalogRevision: current.official.revision,
      invalidateModels() {
        accountRevision = randomUUID();
        hypihub.invalidateModels();
      },
      checkCatalog() {
        catalogSource.checkNow();
      },
    });

    const protocolLimits = Object.entries(protocolConcurrency)
      .filter((entry): entry is [string, number] => entry[1] !== undefined)
      .sort(([a], [b]) => a.localeCompare(b));
    for (const [protocol] of protocolLimits) {
      if (!isCapabilityProtocolId(protocol)) {
        throw new Error(`HypiHub protocol limit refers to unknown protocol ${protocol}.`);
      }
    }
    const protocolClaims = new Map(protocolLimits.map(([protocol, limit]) => [protocol, { id: `protocol.${protocol}`, limit }]));
    const limits = Object.entries(modelConcurrency).sort(([a], [b]) => a.localeCompare(b));
    const claims = new Map(limits.map(([capability, limit]) => [capability, { id: capability.replaceAll("/", "."), limit }]));
    const bindHandlers = (handlers: typeof hypihub.handlers) => handlers.map(handler => {
      const protocol = protocolClaims.get(handler.capability.protocol.id);
      const model = claims.get(handler.capability.id);
      return {
        handler,
        bindingRevision: () => accountRevision,
        claims: [
          "account",
          ...(protocol === undefined ? [] : [protocol.id]),
          ...(model === undefined ? [] : [model.id]),
        ],
      };
    });

    const staticCapacities = Object.fromEntries([
      ...[...protocolClaims.values()].map(claim => [claim.id, claim.limit]),
      ...[...claims.values()].map(claim => [claim.id, claim.limit]),
    ]);
    let currentAccountConcurrency = accountConcurrency;
    const buildCapacities = () => ({ account: currentAccountConcurrency, ...staticCapacities });

    const runtime = await openLocalExecutionRuntime({
      dataRoot: executionDataRoot,
      ...(resolvedSpoolRoot === undefined ? {} : { spoolRoot: resolvedSpoolRoot }),
      catalog: selected.catalog,
      defaults: selected.defaults,
      capacities: buildCapacities(),
      handlers: bindHandlers(hypihub.handlers),
    });

    let closed = false;
    handleCatalogUpdate = next => {
      if (closed) return;
      try {
        const nextSelected = selectFromSnapshot(next);
        const nextHandlers = hypihub.updateCatalog(nextSelected.catalog);
        hypihub.invalidateModels();
        runtime.updateCatalog({
          catalog: nextSelected.catalog,
          defaults: nextSelected.defaults,
          handlers: bindHandlers(nextHandlers),
        });
        current = next;
        selected = nextSelected;
        onCatalogUpdated?.(next);
      } catch {
        // Keep the previous validated catalog active if an update cannot satisfy deployment filters.
      }
    };

    return {
      connect: () => runtime.connect(),
      activeInvocations: () => runtime.activeInvocations(),
      subscribeInvocations: listener => runtime.subscribeInvocations(listener),
      setAccountConcurrency: limit => {
        if (closed) return;
        currentAccountConcurrency = limit;
        runtime.updateCapacities(buildCapacities());
      },
      close: async () => {
        closed = true;
        catalogSource.close();
        await runtime.close();
      },
      doctor: async (capability, signal) => {
        const unboundFindings: ExecutionFinding[] = runtime.unboundActiveInvocations()
          .filter(item => capability === undefined || item.capability === capability)
          .map(item => ({
            severity: "warning",
            code: "invocation-capability-missing",
            message: `Active invocation ${item.invocation} (${item.phase}) is waiting because ${item.capability} is not in the active model catalog.`,
          }));
        if (capability !== undefined && !selected.configured.has(capability)) {
          return [...unboundFindings, {
            severity: "error",
            code: "capability-unselected",
            message: `Hypit Execution does not offer ${capability}.`,
          }];
        }
        return [...current.findings, ...unboundFindings, ...await hypihub.doctor(capability === undefined ? [...selected.configured] : [capability], signal)];
      },
    };
  } catch (error) {
    catalogSource.close();
    throw error;
  }
}
