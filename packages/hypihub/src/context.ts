import type { CapabilityQuote, CapabilitySupport } from "@hypit/execution";
import type { Capability } from "@hypit/execution/model";
import type { HypiHubClient } from "./client.js";
import type { HypiHubModels } from "./catalog.js";
import { HypiHubOAuthError } from "./oauth.js";
import { hypiHubSplitModeSupport, hypiHubSupport, type ProtocolRoute } from "./support.js";

export function hypiHubQuoteFailure(error: unknown): CapabilityQuote {
  if (error instanceof HypiHubOAuthError && error.code === "hypihub-authorization-required") {
    return { kind: "unavailable", action: "sign-in", reason: error.message };
  }
  return { kind: "unavailable", reason: error instanceof Error ? error.message : "HypiHub pricing is unavailable." };
}

/** Shared HypiHub runtime context for all capability handlers of one account. */
export type HypiHubContext = {
  readonly client: HypiHubClient;
  readonly models: HypiHubModels;
  support(capability: Capability, route: ProtocolRoute, signal: AbortSignal): Promise<CapabilitySupport>;
};

export function hypiHubContext(client: HypiHubClient, models: HypiHubModels): HypiHubContext {
  return {
    client, models,
    async support(capability, route, signal) {
      try {
        const modeCards = await models.modeCards(capability.id, signal);
        if (modeCards !== undefined) return hypiHubSplitModeSupport(capability, modeCards, route);
        return hypiHubSupport(capability, await models.card(capability.id, signal), route);
      }
      catch (error) {
        signal.throwIfAborted();
        if (error instanceof HypiHubOAuthError && error.code === "hypihub-authorization-required") {
          return { status: "unknown", action: "sign-in", reason: error.message };
        }
        return { status: "unknown", reason: `Could not read the HypiHub catalogue: ${error instanceof Error ? error.message : String(error)}` };
      }
    },
  };
}
