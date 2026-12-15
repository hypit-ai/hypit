import { isCapabilityId, isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import type { AgentModelPreferences, ApplicationSettings, ApplicationSettingsPatch } from "./types.js";

export class InvalidDefaultModel extends Error {
  readonly category = "invalid-request";
  readonly code = "invalid-default-model";
}

/** Read persisted IDs independently of installed models, credentials and provider availability. */
export function readAgentModelPreferences(raw: unknown): AgentModelPreferences {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([protocol, id]) =>
    isCapabilityProtocolId(protocol) && isCapabilityId(id)));
}

/** Patch individual protocol pins inside the store's write queue, preserving concurrent edits. */
export function applySettingsPatch(current: ApplicationSettings, patch: ApplicationSettingsPatch): ApplicationSettings {
  const { defaultModels: previous, ...settings } = current;
  const { defaultModels: edits, ...fields } = patch;
  const defaultModels: Partial<Record<CapabilityProtocolId, string>> = { ...previous };
  for (const [protocol, id] of Object.entries(edits ?? {})) {
    if (!isCapabilityProtocolId(protocol)) throw new InvalidDefaultModel(`Unknown execution protocol "${protocol}".`);
    if (id === null) delete defaultModels[protocol];
    else if (typeof id === "string" && isCapabilityId(id.trim())) defaultModels[protocol] = id.trim();
    else throw new InvalidDefaultModel(`Expected a model ID or null for ${protocol}.`);
  }
  return { ...settings, ...fields, ...(Object.keys(defaultModels).length ? { defaultModels } : {}) };
}
