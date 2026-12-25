import type { CapabilityDescriptor } from "@hypit/execution";
import { compileCapability } from "@hypit/execution/model";
import type { ProviderEndpoint } from "@hypit/execution/provider";
import { HypiHubClient, type HypiHubOptions } from "./client.js";
import { HypiHubModels } from "./catalog.js";
import { hypiHubDirect } from "./direct.js";
import { hypiHubJobs } from "./routes.js";
import { diagnoseHypiHub } from "./diagnostics.js";
import { hypiHubProviderContext } from "./provider.js";

export type { HypiHubAccountBalance, HypiHubAccountProfile, HypiHubOptions } from "./client.js";
export { HypiHubClient, parseHypiHubBalance, parseHypiHubProfile } from "./client.js";
export type { HypiHubAuthentication, HypiHubCredentialSource } from "./authentication.js";
export { fetchWithHypiHubCredential, hypiHubBaseUrl } from "./authentication.js";
export * from "./content-grant.js";
export * from "./oauth.js";

const hypiHubProtocols: ReadonlySet<string> = new Set([
  "image-generation.v1",
  "video-generation.v1",
  "video-matting.v1",
  "music-generation.v1",
  "speech-generation.v1",
  "sound-effect.v1",
  "transcription.v1",
]);

export type HypiHubProviderOptions = HypiHubOptions & {
  /** The deployment's model descriptors. HypiHub binds every model whose protocol it implements. */
  readonly catalog: readonly CapabilityDescriptor[];
  /** Optional local disk cache file for HypiHub's unauthenticated public reference-price catalogue. */
  readonly publicCachePath?: string;
};

/**
 * Bind one HypiHub account as Endpoints for the Catalog models whose protocol HypiHub's API translates.
 * Which of them HypiHub offers, within which limits, and at what account or public reference prices
 * come directly from HypiHub at run time.
 */
export function createHypiHubProvider(options: HypiHubProviderOptions) {
  const client = new HypiHubClient(options);
  const models = new HypiHubModels(client, {
    providerId: options.id,
    ...(options.publicCachePath === undefined ? {} : { publicCachePath: options.publicCachePath }),
  });
  const provider = hypiHubProviderContext(options.id, client, models);
  const buildEndpoints = (catalog: readonly CapabilityDescriptor[]): readonly ProviderEndpoint[] => {
    const capabilities = catalog
      .filter(model => hypiHubProtocols.has(model.protocol))
      .map(descriptor => compileCapability(descriptor));
    return [...hypiHubJobs(provider, capabilities), ...hypiHubDirect(provider, capabilities)];
  };
  let endpoints = buildEndpoints(options.catalog);
  return {
    get endpoints() {
      return endpoints;
    },
    updateCatalog(catalog: readonly CapabilityDescriptor[]): readonly ProviderEndpoint[] {
      endpoints = buildEndpoints(catalog);
      return endpoints;
    },
    invalidateModels: () => models.invalidate(),
    doctor: (selected: readonly string[], signal: AbortSignal) => diagnoseHypiHub(client, endpoints, selected, signal),
  };
}
