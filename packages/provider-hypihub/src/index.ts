import type { CapabilityDescriptor } from "@hypit/execution";
import { compileCapability } from "@hypit/execution/model";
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
export * from "./oauth.js";

export type HypiHubProviderOptions = HypiHubOptions & {
  /** Models of the Environment's Capability Catalog; HypiHub binds those whose protocol it translates. */
  readonly catalog: readonly CapabilityDescriptor[];
};

/**
 * Bind one HypiHub account as Endpoints for the Catalog models whose protocol HypiHub's API translates. Which of
 * them HypiHub offers, and within which limits, comes from HypiHub's own model catalogue at run time.
 */
export function createHypiHubProvider(options: HypiHubProviderOptions) {
  const client = new HypiHubClient(options);
  const models = new HypiHubModels(client);
  const provider = hypiHubProviderContext(options.id, client, models);
  const capabilities = options.catalog.map(descriptor => compileCapability(descriptor));
  const endpoints = [...hypiHubJobs(provider, capabilities), ...hypiHubDirect(provider, capabilities)];
  return {
    endpoints,
    invalidateModels: () => models.invalidate(),
    doctor: (selected: readonly string[], signal: AbortSignal) => diagnoseHypiHub(client, endpoints, selected, signal),
  };
}
