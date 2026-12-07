import type { EndpointSupport } from "@hypit/execution";
import type { Capability } from "@hypit/execution/model";
import type { HypiHubClient } from "./client.js";
import type { HypiHubModels } from "./catalog.js";
import { HypiHubOAuthError } from "./oauth.js";
import { hypiHubSupport, type ProtocolOperation } from "./support.js";

/** Shared state of the Endpoints one HypiHub account binds. */
export type HypiHubProviderContext = {
  readonly id: string;
  readonly title: string;
  readonly client: HypiHubClient;
  readonly models: HypiHubModels;
  support(capability: Capability, route: ProtocolOperation, signal: AbortSignal): Promise<EndpointSupport>;
};

export function hypiHubProviderContext(id: string, client: HypiHubClient, models: HypiHubModels): HypiHubProviderContext {
  return {
    id, title: "HypiHub", client, models,
    async support(capability, route, signal) {
      try { return hypiHubSupport(capability, await models.card(capability.id, signal), route); }
      catch (error) {
        signal.throwIfAborted();
        if (error instanceof HypiHubOAuthError) {
          return { status: "unknown", reason: "Sign in to your Hypit account to check model availability and pricing." };
        }
        return { status: "unknown", reason: `Could not read the HypiHub catalogue: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
