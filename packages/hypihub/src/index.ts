import type { CapabilityDescriptor } from "@hypit/execution";
import { capabilityProtocols, compileCapability } from "@hypit/execution/model";
import type { CapabilityHandler } from "@hypit/execution/backend";
import { HypiHubClient, type HypiHubOptions } from "./client.js";
import { HypiHubModels } from "./catalog.js";
import { hypiHubDirect } from "./direct.js";
import { hypiHubJobs } from "./routes.js";
import { diagnoseHypiHub } from "./diagnostics.js";
import { hypiHubContext } from "./context.js";

export type { HypiHubAccountBalance, HypiHubAccountProfile, HypiHubOptions } from "./client.js";
export { HypiHubClient, parseHypiHubBalance, parseHypiHubProfile } from "./client.js";
export type { HypiHubCredentialSource } from "./authentication.js";
export { createStaticHypiHubCredential, fetchWithHypiHubCredential, hypiHubBaseUrl } from "./authentication.js";
export * from "./content-grant.js";
export * from "./oauth.js";

export type HypiHubBackendOptions = HypiHubOptions & {
  /** Official model descriptors. HypiHub binds every model whose protocol exposes the `execution` surface. */
  readonly catalog: readonly CapabilityDescriptor[];
  /** Optional local disk cache file for HypiHub's unauthenticated public reference-price catalogue. */
  readonly publicCachePath?: string;
};

/**
 * Bind one HypiHub credential to execution handlers for all official Catalog models whose protocol
 * exposes the `execution` surface. Availability, dynamic field restrictions, and account or public
 * reference pricing are resolved live from HypiHub.
 */
export function createHypiHubBackend(options: HypiHubBackendOptions) {
  const client = new HypiHubClient(options);
  const models = new HypiHubModels(client, {
    ...(options.publicCachePath === undefined ? {} : { publicCachePath: options.publicCachePath }),
  });
  const hub = hypiHubContext(client, models);
  const buildHandlers = (catalog: readonly CapabilityDescriptor[]): readonly CapabilityHandler[] => {
    const capabilities = catalog
      .filter(model => capabilityProtocols[model.protocol]?.surfaces.includes("execution") === true)
      .map(descriptor => compileCapability(descriptor));
    return [...hypiHubJobs(hub, capabilities), ...hypiHubDirect(hub, capabilities)];
  };
  let handlers = buildHandlers(options.catalog);
  return {
    get handlers() {
      return handlers;
    },
    updateCatalog(catalog: readonly CapabilityDescriptor[]): readonly CapabilityHandler[] {
      handlers = buildHandlers(catalog);
      return handlers;
    },
    invalidateModels: () => models.invalidate(),
    doctor: (selected: readonly string[], signal: AbortSignal) => diagnoseHypiHub(client, handlers, selected, signal),
  };
}
