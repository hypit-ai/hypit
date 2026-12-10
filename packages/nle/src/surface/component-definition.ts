import type { ProjectPackageEnvironment } from "@hypit/project";
import { assertExactTemporalValue, assertTemporalMapPieces, compareExactTemporalValues, exactTemporalZero,
  sealLocalTemporalDomain } from "@hypit/temporal/algebra";
import { assertIdentity, type PackageSymbol } from "../implementation.js";
import { resolveNleComponentItem } from "../managed-parameters.js";
import type { NleSourceTimeBounds } from "../source-time.js";
import { isNleComponentTrackRole, type NleComponentItem, type NleComponentTrackRole,
  type NleComposition, type NleParameterGroup, type NleParameterRecord, type NlePictureTrack, type NleProject } from "../types.js";
import type { NleTimelineItemObservation } from "./projection-types.js";
import { assertContributionOwner, packageSymbolKey } from "./symbol.js";

export const nleComponentDefinitionKind = "hypit.nle-component-definition";

export type NleComponentDefinition = {
  readonly component: PackageSymbol;
  /** Readable source coordinates from the authored parameters, independent of Item placement. */
  readonly sourceTime: (parameters: NleComponentItem["parameters"]) => NleSourceTimeBounds;
  readonly parameterGroups?: readonly NleParameterGroup[];
} & (
  | { readonly role: Exclude<NleComponentTrackRole, "text" | "subtitle">; readonly readText?: never }
  | {
      readonly role: "text" | "subtitle";
      readonly readText: (parameters: NleComponentItem["parameters"]) => string;
    }
);

export type NleComponentDefinitionContribution = {
  readonly kind: typeof nleComponentDefinitionKind;
  readonly package: string;
  readonly components: readonly NleComponentDefinition[];
};

export type NleComponentDefinitions = {
  readonly definition: (symbol: PackageSymbol) => NleComponentDefinition;
  readonly assertProject: (project: NleProject) => void;
  readonly assertParameterRecord: (record: NleParameterRecord) => void;
  readonly resolve: (project: NleProject, item: NleComponentItem, track: NlePictureTrack) => NleSourceTimeBounds;
  readonly sourceTime: (project: NleProject, item: NleComponentItem) => NleSourceTimeBounds;
  readonly text: (project: NleProject, composition: NleComposition) => readonly NleTimelineItemObservation[];
};

/** Resolve placement, readable source time and authored text for installed Component symbols. */
export function createNleComponentDefinitions(
  contributions: readonly NleComponentDefinitionContribution[],
): NleComponentDefinitions {
  const entries = new Map<string, NleComponentDefinition>();
  for (const contribution of contributions) {
    if (!Array.isArray(contribution.components)) {
      throw new Error(`NLE package ${contribution.package} must declare a Component definitions array.`);
    }
    const components: readonly NleComponentDefinition[] = contribution.components;
    for (const entry of components) {
      if (entry === null || typeof entry !== "object") throw new Error("NLE Component definition must be an object.");
      assertContributionOwner(contribution.package, [entry.component], "NLE Component definition");
      const key = packageSymbolKey(entry.component);
      const textual = entry.role === "text" || entry.role === "subtitle";
      if (typeof entry.sourceTime !== "function") {
        throw new Error(`NLE Component definition ${key} must declare readable source time.`);
      }
      if (Object.keys(entry).some(field => !["component", "role", "sourceTime", "parameterGroups"].includes(field)
        && !(textual && field === "readText"))
        || !isNleComponentTrackRole(entry.role) || (textual && typeof entry.readText !== "function")) {
        throw new Error(`NLE Component definition ${key} has invalid fields for its Track role.`);
      }
      const groups = new Set<string>();
      const keys = new Set<string>();
      if (entry.parameterGroups !== undefined && !Array.isArray(entry.parameterGroups)) {
        throw new Error(`NLE Component ${key} parameterGroups must be an array.`);
      }
      for (const group of entry.parameterGroups ?? []) {
        if (group === null || typeof group !== "object" || Object.keys(group).length !== 2
          || typeof group.id !== "string" || !Array.isArray(group.keys) || group.keys.length === 0 || groups.has(group.id)) {
          throw new Error(`NLE Component ${key} has an invalid parameter group.`);
        }
        assertIdentity(group.id, `NLE Component ${key} parameter group`);
        groups.add(group.id);
        for (const member of group.keys) {
          if (typeof member !== "string" || member === "" || keys.has(member)) {
            throw new Error(`NLE Component ${key} parameter group keys must be distinct nonempty strings.`);
          }
          keys.add(member);
        }
      }
      if (entries.has(key)) throw new Error(`NLE repeats Component definition ${key}.`);
      entries.set(key, entry);
    }
  }
  const definition = (symbol: PackageSymbol, item?: string) => {
    const key = packageSymbolKey(symbol);
    const entry = entries.get(key);
    if (entry === undefined) {
      throw new Error(`NLE Component ${key}${item === undefined ? "" : ` on Item ${item}`} requires an installed Component definition.`);
    }
    return entry;
  };
  const placedDefinition = (item: NleComponentItem, track: NlePictureTrack) => {
    const entry = definition(item.component, item.id);
    if (entry.role !== track.role) {
      throw new Error(`NLE Item ${item.id} Component ${packageSymbolKey(item.component)} requires a ${entry.role} Track.`);
    }
    return entry;
  };
  const sourceTime = (project: NleProject, item: NleComponentItem) => {
    const entry = definition(item.component, item.id);
    const { parameters } = resolveNleComponentItem(project, item);
    for (const group of entry.parameterGroups ?? []) for (const key of group.keys) {
      if (!Object.hasOwn(parameters, key)) throw new Error(`NLE Item ${item.id} requires parameter ${key} for group ${group.id}.`);
    }
    const bounds = entry.sourceTime(parameters);
    const label = `NLE Component ${packageSymbolKey(item.component)} on Item ${item.id} source time`;
    if (bounds === null || typeof bounds !== "object" || Array.isArray(bounds)
      || (bounds.kind !== "constant" && bounds.kind !== "timed")) throw new Error(`${label} is invalid.`);
    if (Object.keys(bounds).some(field => field !== "kind" && !(bounds.kind === "timed" && field === "duration"))) {
      throw new Error(`${label} has invalid fields.`);
    }
    if (bounds.kind === "timed" && bounds.duration !== undefined) {
      assertExactTemporalValue(bounds.duration, `${label} duration`);
      if (compareExactTemporalValues(bounds.duration, exactTemporalZero()) <= 0) {
        throw new Error(`${label} duration must be positive.`);
      }
    }
    return bounds;
  };
  const resolve = (project: NleProject, item: NleComponentItem, track: NlePictureTrack) => {
    placedDefinition(item, track);
    const bounds = sourceTime(project, item);
    if (bounds.kind === "timed" && bounds.duration !== undefined) {
      assertTemporalMapPieces(item.sourceTime.pieces,
        sealLocalTemporalDomain({ id: `${item.id}:time`, duration: item.duration }),
        sealLocalTemporalDomain({ id: `${item.id}:source-time`, duration: bounds.duration }));
    }
    return bounds;
  };
  const assertParameterRecord = (record: NleParameterRecord) => {
    if (record.target === "operator") return;
    const group = definition(record.component).parameterGroups?.find(group => group.id === record.group);
    if (group === undefined || group.keys.length !== Object.keys(record.parameters).length
      || !group.keys.every(key => Object.hasOwn(record.parameters, key))) {
      throw new Error(`NLE parameter record ${record.id} does not match declared group ${record.group}.`);
    }
  };
  return {
    definition,
    resolve,
    sourceTime,
    assertParameterRecord,
    assertProject(project) {
      for (const record of project.parameterRecords ?? []) assertParameterRecord(record);
      for (const composition of project.compositions) for (const track of composition.picture.tracks) {
        for (const item of track.items) {
          if (item.kind === "present" && item.source === "component") {
            try { resolve(project, item, track); }
            catch (cause) {
              throw new Error(`NLE Item ${item.id}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
            }
          }
        }
      }
    },
    text(project, composition) {
      return composition.picture.tracks.flatMap(track => track.items.flatMap(item => {
        if (item.kind !== "present" || item.source !== "component") return [];
        const entry = placedDefinition(item, track);
        if (entry.readText === undefined) return [];
        const text = entry.readText(resolveNleComponentItem(project, item).parameters);
        if (typeof text !== "string") throw new Error(`NLE Component ${packageSymbolKey(item.component)} on Item ${item.id} must return text.`);
        return [{ item: item.id, text }];
      }));
    },
  };
}

const selectedDefinitions = new WeakMap<ProjectPackageEnvironment, NleComponentDefinitions>();

/** The installed definitions are shared across callers within one Project package environment. */
export function resolveNleComponentDefinitions(packages: ProjectPackageEnvironment): NleComponentDefinitions {
  const stored = selectedDefinitions.get(packages);
  if (stored !== undefined) return stored;
  const definitions = createNleComponentDefinitions(packages.contributions(nleComponentDefinitionKind).map(entry => {
    const value = entry.value as Partial<NleComponentDefinitionContribution> | null;
    if (value === null || typeof value !== "object" || value.kind !== nleComponentDefinitionKind
      || value.package !== entry.package || !Array.isArray(value.components)) {
      throw new Error(`Project package ${entry.package} has an invalid NLE Component definition contribution.`);
    }
    return value as NleComponentDefinitionContribution;
  }));
  selectedDefinitions.set(packages, definitions);
  return definitions;
}
