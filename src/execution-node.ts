import { join } from "node:path";
import { builtInCapabilitiesDirectory, loadCapabilityCatalog, openLocalExecutionEnvironment } from "@hypit/execution/node";
import { createHypiHubProvider, type HypiHubAuthentication, type HypiHubOptions } from "@hypit/provider-hypihub";
import type { ExecutionEnvironment } from "@hypit/execution";
import { nodeHypitDataRoot } from "./node-data-root.js";

export * from "@hypit/execution/node";
export type { HypiHubOAuthConnection, HypiHubOAuthRecord, HypiHubOAuthStatus, HypiHubOAuthStore } from "@hypit/provider-hypihub";
export * from "./hypihub-auth-node.js";
export { nodeHypitDataRoot } from "./node-data-root.js";

export type OpenNodeHypiHubEnvironmentOptions = Omit<HypiHubOptions, "id" | keyof HypiHubAuthentication> & HypiHubAuthentication & {
  readonly dataRoot?: string;
  readonly accountConcurrency?: number;
  /** Optional configured subset of the Capability Catalog, by model id. */
  readonly capabilities?: readonly string[];
  /** Optional narrower in-flight limits, by model id. */
  readonly modelConcurrency?: Readonly<Record<string, number>>;
  /** Receives a callback that invalidates cached HypiHub model cards whenever account auth changes. */
  readonly onProviderReady?: (hooks: { readonly invalidateModels: () => void }) => void;
};

/** Catalog directories in precedence order: the bundled descriptors, then the user's own under the Hypit data root. */
export function nodeCapabilityCatalogDirectories(): readonly string[] {
  return [builtInCapabilitiesDirectory, join(nodeHypitDataRoot(), "capabilities")];
}

/** Select the HypiHub account and Catalog subset for this environment deployment. */
export async function openNodeHypiHubEnvironment(options: OpenNodeHypiHubEnvironmentOptions): Promise<ExecutionEnvironment> {
  const { dataRoot, accountConcurrency = 1, modelConcurrency = {}, capabilities, onProviderReady, ...provider } = options;
  const loaded = await loadCapabilityCatalog(nodeCapabilityCatalogDirectories());
  const catalog = capabilities === undefined ? loaded.descriptors : capabilities.map(capability => {
    const descriptor = loaded.descriptors.find(item => item.id === capability);
    if (descriptor === undefined) throw new Error(`The Capability Catalog does not describe ${capability}.`);
    return descriptor;
  });
  const configured = new Set(catalog.map(item => item.id));
  for (const capability of Object.keys(modelConcurrency)) {
    if (!configured.has(capability)) throw new Error(`HypiHub model limit refers to unselected Capability ${capability}.`);
  }
  const hypihub = createHypiHubProvider({ ...provider, id: "hypihub", catalog });
  onProviderReady?.({ invalidateModels: hypihub.invalidateModels });
  const limits = Object.entries(modelConcurrency).sort(([a], [b]) => a.localeCompare(b));
  const claims = new Map(limits.map(([capability, limit]) => [capability, { id: capability.replaceAll("/", "."), limit }]));
  const environment = await openLocalExecutionEnvironment({
    title: "HypiHub",
    dataRoot: dataRoot ?? join(nodeHypitDataRoot(), "execution", "hypihub"),
    catalog,
    capacities: { account: accountConcurrency, ...Object.fromEntries([...claims.values()].map(claim => [claim.id, claim.limit])) },
    endpoints: hypihub.endpoints.map(endpoint => {
      const model = claims.get(endpoint.capability.id);
      return { endpoint, claims: model === undefined ? ["account"] : ["account", model.id] };
    }),
  });
  return {
    projection: environment.projection,
    connect: () => environment.connect(),
    close: () => environment.close(),
    doctor: async (capability, signal) => {
      if (capability !== undefined && !configured.has(capability)) {
        return [{ severity: "error", code: "capability-unselected",
          message: `Environment ${environment.projection.id} does not offer ${capability}.` }];
      }
      return [...loaded.findings, ...await hypihub.doctor(capability === undefined ? [...configured] : [capability], signal)];
    },
  };
}
