import type { ProjectPackageEnvironment } from "@hypit/project";
import { assertExactTemporalValue, assertTemporalMapPieces, compareExactTemporalValues, exactTemporalZero,
  sealLocalTemporalDomain } from "@hypit/temporal/algebra";
import { NleDocumentError } from "../document-error.js";
import { type PackageSymbol } from "../implementation.js";
import { assertNleParameterGroups, isSubtreePath, resolveNleComponentItem } from "../managed-parameters.js";
import type { NleSourceTimeBounds } from "../source-time.js";
import { flattenNlePictureTracks, isNleComponentTimelineAppearance, type NleComponentItem, type NleComponentTimelineAppearance,
  type NleComposition, type NleParameterGroup, type NleParameterRecord, type NleProject } from "../types.js";
import type { NleTimelineItemObservation } from "./projection-types.js";
import { assertContributionOwner, packageSymbolKey } from "./symbol.js";

export const nleComponentDefinitionKind = "hypit.nle-component-definition";

export type NleComponentDefinition = {
  readonly component: PackageSymbol;
  /** Readable source coordinates from the authored parameters, independent of Item placement. */
  readonly sourceTime: (parameters: NleComponentItem["parameters"]) => NleSourceTimeBounds;
  readonly parameterGroups?: readonly NleParameterGroup[];
} & (
  | { readonly timeline: Exclude<NleComponentTimelineAppearance, "text">; readonly readText?: never }
  | {
      readonly timeline: "text";
      readonly readText: (parameters: NleComponentItem["parameters"]) => string;
    }
);

export type NleComponentDefinitionContribution = {
  readonly kind: typeof nleComponentDefinitionKind;
  readonly package: string;
  readonly components: readonly NleComponentDefinition[];
};

export type NleComponentDefinitions = {
  readonly find: (symbol: PackageSymbol) => NleComponentDefinition | undefined;
  readonly definition: (symbol: PackageSymbol) => NleComponentDefinition;
  readonly assertProject: (project: NleProject) => void;
  readonly assertParameterRecord: (record: NleParameterRecord) => void;
  readonly resolve: (project: NleProject, item: NleComponentItem) => NleSourceTimeBounds;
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
      const textual = entry.timeline === "text";
      if (typeof entry.sourceTime !== "function") {
        throw new Error(`NLE Component definition ${key} must declare readable source time.`);
      }
      if (Object.keys(entry).some(field => !["component", "timeline", "sourceTime", "parameterGroups"].includes(field)
        && !(textual && field === "readText"))
        || !isNleComponentTimelineAppearance(entry.timeline) || (textual && typeof entry.readText !== "function")) {
        throw new Error(`NLE Component definition ${key} has invalid fields for its timeline appearance.`);
      }
      assertNleParameterGroups(entry.parameterGroups, `NLE Component ${key}`);
      if (entries.has(key)) throw new Error(`NLE repeats Component definition ${key}.`);
      entries.set(key, entry);
    }
  }
  const find = (symbol: PackageSymbol) => entries.get(packageSymbolKey(symbol));
  const definition = (symbol: PackageSymbol, item?: string) => {
    const key = packageSymbolKey(symbol);
    const entry = entries.get(key);
    if (entry === undefined) {
      throw new Error(`NLE Component ${key}${item === undefined ? "" : ` on Item ${item}`} requires an installed Component definition.`);
    }
    return entry;
  };
  const sourceTime = (project: NleProject, item: NleComponentItem) => {
    const entry = definition(item.component, item.id);
    if (item.parameterRefs !== undefined && entry.parameterGroups !== undefined) {
      const records = new Map((project.parameterRecords ?? []).map(record => [record.id, record]));
      for (const ref of item.parameterRefs) {
        const record = records.get(ref);
        const group = record === undefined ? undefined : entry.parameterGroups.find(candidate => candidate.id === record.group);
        if (group === undefined) continue;
        if (Object.hasOwn(item.parameters, group.id)) {
          throw new Error(`NLE Item ${item.id} has multiple parameter sources for ${group.id}.`);
        }
        for (const slot of Object.keys(item.assets ?? {})) {
          if (isSubtreePath(slot, group.id)) {
            throw new Error(`NLE Item ${item.id} has multiple asset sources for "${slot}" because "${group.id}" is owned by referenced parameter group "${group.id}".`);
          }
        }
        for (const path of Object.keys(item.animations ?? {})) {
          if (item.animations?.[path] === undefined) continue;
          if (isSubtreePath(path, group.id)) {
            throw new Error(`NLE Item ${item.id} cannot animate "${path}" because "${group.id}" is owned by referenced parameter group "${group.id}".`);
          }
        }
      }
    }
    const { parameters } = resolveNleComponentItem(project, item);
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
  const resolve = (project: NleProject, item: NleComponentItem) => {
    definition(item.component, item.id);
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
    const group = definition(record.component).parameterGroups?.find(candidate => candidate.id === record.group);
    if (group === undefined) {
      throw new NleDocumentError(
        `NLE parameter record ${record.id} does not match declared group ${record.group}.`,
        { code: "invalid-component-binding" },
      );
    }
  };
  return {
    find,
    definition,
    resolve,
    sourceTime,
    assertParameterRecord,
    assertProject(project) {
      for (const record of project.parameterRecords ?? []) assertParameterRecord(record);
      for (const composition of project.compositions) {
        for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
          for (const item of track.items) {
            if (item.kind === "present" && item.source === "component") {
              try { resolve(project, item); }
              catch (cause) {
                throw new NleDocumentError(
                  `NLE Item ${item.id}: ${cause instanceof Error ? cause.message : String(cause)}`,
                  { code: "invalid-component-binding", cause },
                );
              }
            }
          }
        }
        for (const signal of composition.picture.signals ?? []) {
          for (const item of signal.items) {
            if (item.source === "component") {
              try { resolve(project, item); }
              catch (cause) {
                throw new NleDocumentError(
                  `NLE Item ${item.id}: ${cause instanceof Error ? cause.message : String(cause)}`,
                  { code: "invalid-component-binding", cause },
                );
              }
            }
          }
        }
      }
    },
    text(project, composition) {
      const mainText = flattenNlePictureTracks(composition.picture.tracks).flatMap(track => track.items.flatMap(item => {
        if (item.kind !== "present" || item.source !== "component") return [];
        const entry = definition(item.component, item.id);
        if (entry.readText === undefined) return [];
        const text = entry.readText(resolveNleComponentItem(project, item).parameters);
        if (typeof text !== "string") throw new Error(`NLE Component ${packageSymbolKey(item.component)} on Item ${item.id} must return text.`);
        return [{ item: item.id, text }];
      }));
      const signalText = (composition.picture.signals ?? []).flatMap(signal => signal.items.flatMap(item => {
        if (item.source !== "component") return [];
        const entry = definition(item.component, item.id);
        if (entry.readText === undefined) return [];
        const text = entry.readText(resolveNleComponentItem(project, item).parameters);
        if (typeof text !== "string") throw new Error(`NLE Component ${packageSymbolKey(item.component)} on Item ${item.id} must return text.`);
        return [{ item: item.id, text }];
      }));
      return [...mainText, ...signalText];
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
