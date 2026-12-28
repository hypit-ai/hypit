import { isCapabilityId, isCapabilityProtocolId, type CapabilityProtocolId } from "@hypit/execution/model";
import type { AgentModelPreferences, ApplicationSettings, ApplicationSettingsPatch } from "./types.js";

export const DEFAULT_EXECUTION_CONCURRENCY = 8;
export const MIN_EXECUTION_CONCURRENCY = 1;
export const MAX_EXECUTION_CONCURRENCY = 32;

export function isValidExecutionConcurrency(value: unknown): value is number {
  return typeof value === "number"
    && Number.isSafeInteger(value)
    && value >= MIN_EXECUTION_CONCURRENCY
    && value <= MAX_EXECUTION_CONCURRENCY;
}

export class InvalidDefaultModel extends Error {
  readonly category = "invalid-request";
  readonly code = "invalid-default-model";
}

export class InvalidExecutionConcurrency extends Error {
  readonly category = "invalid-request";
  readonly code = "invalid-execution-concurrency";
}

/** Read persisted model preference IDs independently of active catalog and account availability. */
export function readAgentModelPreferences(raw: unknown): AgentModelPreferences {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return {};
  return Object.fromEntries(Object.entries(raw).filter(([protocol, id]) =>
    isCapabilityProtocolId(protocol) && isCapabilityId(id)));
}

/** Patch individual protocol pins inside the store's write queue, preserving concurrent edits. */
export function applySettingsPatch(current: ApplicationSettings, patch: ApplicationSettingsPatch): ApplicationSettings {
  if (patch.executionConcurrency !== undefined && !isValidExecutionConcurrency(patch.executionConcurrency)) {
    throw new InvalidExecutionConcurrency(
      `Execution concurrency must be an integer between ${MIN_EXECUTION_CONCURRENCY} and ${MAX_EXECUTION_CONCURRENCY}.`,
    );
  }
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
