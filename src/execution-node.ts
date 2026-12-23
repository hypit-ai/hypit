import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { openLocalExecutionEnvironment } from "@hypit/execution/node";
import type { ExecutionEnvironment } from "@hypit/execution";
import { isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import { createHypiHubProvider, type HypiHubAuthentication, type HypiHubOptions } from "@hypit/provider-hypihub";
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
export type { HypiHubOAuthConnection, HypiHubOAuthRecord, HypiHubOAuthStatus, HypiHubOAuthStore } from "@hypit/provider-hypihub";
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

export type NodeHypiHubEnvironment = ExecutionEnvironment & {
  /** Update the account-level concurrent generation limit live without disrupting in-flight work. */
  setAccountConcurrency(limit: number): void;
};

export type OpenNodeHypiHubEnvironmentOptions = Omit<HypiHubOptions, "id" | keyof HypiHubAuthentication> & HypiHubAuthentication & {
  readonly dataRoot?: string;
  /** Optional override for the ephemeral Delivery Spool root (defaults to `<HYPIT_CACHE_ROOT>/execution-spool/<envId>` when using the standard data root, or `<dataRoot>/spool` for custom data roots). */
  readonly spoolRoot?: string | ((environmentId: string) => string);
  /** Optional override for the shared Hypit cache root holding `<root>/execution-spool/<envId>/`. */
  readonly cacheRoot?: string;
  /** Optional override for the shared Hypit data root holding `<root>/models/official/` and `<root>/capabilities/`. */
  readonly modelsDataRoot?: string;
  readonly accountConcurrency?: number;
  readonly hostAccount?: boolean;
  /** A complete bundled snapshot directory selected by this deployment. */
  readonly modelDirectory?: string;
  /** Explicit CDN models channel URL override, or `null` to disable remote hot-updates. */
  readonly catalogUrl?: string | null;
  /** Background CDN poll interval in ms. Defaults to 15 minutes when remote sync is enabled. */
  readonly catalogPollIntervalMs?: number;
  /** Optional configured subset of the Capability Catalog, by model id. */
  readonly capabilities?: readonly string[];
  /** Optional narrower in-flight limits, by protocol id. */
  readonly protocolConcurrency?: Readonly<Partial<Record<CapabilityProtocolId, number>>>;
  /** Optional narrower in-flight limits, by model id. */
  readonly modelConcurrency?: Readonly<Record<string, number>>;
  /** Notified whenever a validated CDN hot-update swaps the active catalog. */
  readonly onCatalogUpdated?: (snapshot: NodeModelCatalogSnapshot) => void;
  /** Receives hooks to invalidate cached HypiHub cards or trigger an immediate CDN check. */
  readonly onProviderReady?: (hooks: {
    readonly invalidateModels: () => void;
    readonly checkCatalog: () => void;
  }) => void;
};

/** Select the HypiHub account and Catalog subset for this environment deployment. */
export async function openNodeHypiHubEnvironment(options: OpenNodeHypiHubEnvironmentOptions): Promise<NodeHypiHubEnvironment> {
  const {
    dataRoot,
    spoolRoot,
    cacheRoot,
    modelsDataRoot,
    modelDirectory,
    catalogUrl,
    catalogPollIntervalMs,
    hostAccount = false,
    accountConcurrency = resolveEnvExecutionConcurrency() ?? DEFAULT_HYPIHUB_ACCOUNT_CONCURRENCY,
    protocolConcurrency = {},
    modelConcurrency = {},
    capabilities,
    onCatalogUpdated,
    onProviderReady,
    ...provider
  } = options;

  const appDataRoot = modelsDataRoot ?? nodeHypitDataRoot();
  const executionDataRoot = dataRoot ?? join(appDataRoot, "execution", "hypihub");
  const resolvedSpoolRoot = spoolRoot ?? (
    dataRoot !== undefined
      ? undefined
      : (environmentId: string) => join(cacheRoot ?? nodeHypitCacheRoot(), "execution-spool", environmentId)
  );

  const selectFromSnapshot = (loaded: NodeModelCatalogSnapshot) => {
    const catalog = capabilities === undefined ? loaded.descriptors : capabilities.map(capability => {
      const descriptor = loaded.descriptors.find(item => item.id === capability);
      if (descriptor === undefined) throw new Error(`The Capability Catalog does not describe ${capability}.`);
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
    dataRoot: appDataRoot,
    bundledDirectory: modelDirectory ?? bundledModelDirectory,
    ...(effectiveCatalogUrl === undefined ? {} : { catalogUrl: effectiveCatalogUrl }),
    ...(effectiveCatalogUrl === null ? {} : { pollIntervalMs: catalogPollIntervalMs ?? 15 * 60_000 }),
    ...(provider.fetch === undefined ? {} : { fetch: provider.fetch }),
    onUpdated: next => handleCatalogUpdate?.(next),
  });

  try {
    let current = await catalogSource.load();
    let selected = selectFromSnapshot(current);

    const hypihub = createHypiHubProvider({
      ...provider,
      id: "hypihub",
      catalog: selected.catalog,
      publicCachePath: join(executionDataRoot, "public-catalog.json"),
    });

    let accountRevision = randomUUID();
    onProviderReady?.({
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
    const bindEndpoints = (endpoints: typeof hypihub.endpoints) => endpoints.map(endpoint => {
      const protocol = protocolClaims.get(endpoint.capability.protocol.id);
      const model = claims.get(endpoint.capability.id);
      return {
        endpoint,
        hostAccount,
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

    const environment = await openLocalExecutionEnvironment({
      title: "Hypit",
      dataRoot: executionDataRoot,
      ...(resolvedSpoolRoot === undefined ? {} : { spoolRoot: resolvedSpoolRoot }),
      catalog: selected.catalog,
      defaults: selected.defaults,
      capacities: buildCapacities(),
      endpoints: bindEndpoints(hypihub.endpoints),
    });

    let closed = false;
    handleCatalogUpdate = next => {
      if (closed) return;
      try {
        const nextSelected = selectFromSnapshot(next);
        const nextEndpoints = hypihub.updateCatalog(nextSelected.catalog);
        environment.updateCatalog({
          catalog: nextSelected.catalog,
          defaults: nextSelected.defaults,
          endpoints: bindEndpoints(nextEndpoints),
        });
        current = next;
        selected = nextSelected;
        onCatalogUpdated?.(next);
      } catch {
        // Keep the previous validated catalog active if an update cannot satisfy deployment filters.
      }
    };

    return {
      projection: environment.projection,
      connect: () => environment.connect(),
      activeInvocations: () => environment.activeInvocations(),
      subscribeInvocations: listener => environment.subscribeInvocations(listener),
      setAccountConcurrency: limit => {
        if (closed) return;
        currentAccountConcurrency = limit;
        environment.updateCapacities(buildCapacities());
      },
      close: async () => {
        closed = true;
        catalogSource.close();
        await environment.close();
      },
      doctor: async (capability, signal) => {
        if (capability !== undefined && !selected.configured.has(capability)) {
          return [{
            severity: "error",
            code: "capability-unselected",
            message: `Environment ${environment.projection.id} does not offer ${capability}.`,
          }];
        }
        return [...current.findings, ...await hypihub.doctor(capability === undefined ? [...selected.configured] : [capability], signal)];
      },
    };
  } catch (error) {
    catalogSource.close();
    throw error;
  }
}
