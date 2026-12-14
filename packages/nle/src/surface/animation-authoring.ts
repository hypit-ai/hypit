import {
  computeNleNumberTrackBounds,
  computeNleSpatialTrackBounds,
  isNleKeyframeAnimatedTrack,
  isNleValueChannelRefTrack,
  nleAnimatedTrackType,
  type NleAnimatedValueType,
  type NleAnimationMap,
  type NleKeyframeAnimatedTrack,
  type NleNumberAnimatedTrack,
  type NleVec2AnimatedTrack,
} from "../animated.js";
import { exactTemporalZero } from "@hypit/temporal/algebra";
import { indexNleProject } from "../indexing.js";
import { resolveNleComponentItem, resolveNleProcess, sharedParameterSource } from "../managed-parameters.js";
import { flattenNlePictureTracks, type NleAssetReference, type NleComponentItem, type NleItem, type NleProcess, type NleProject } from "../types.js";
import type { NleAuthoringHost } from "./authoring.js";

export type NleAnimationProperty = {
  readonly path: string;
  readonly type: NleAnimatedValueType;
  readonly min?: number;
  readonly max?: number;
  readonly options?: readonly string[];
  readonly requiresAsset?: { readonly slot: string; readonly kind: string };
};

export type NleAnimationAuthoring = {
  readonly properties: (parameters: Readonly<Record<string, unknown>>) => readonly NleAnimationProperty[];
  readonly validate: (parameters: Readonly<Record<string, unknown>>, animations: NleAnimationMap,
    assets: Readonly<Record<string, NleAssetReference>> | undefined) => void;
};

type Subject = NleComponentItem | NleProcess;

function itemSubjects(item: NleItem): readonly Subject[] {
  if (item.kind === "adjust") return item.processes;
  const processes = ("picture" in item ? item.picture.processes : item.processes) ?? [];
  return item.source === "component" ? [item, ...processes] : processes;
}

function parameters(project: NleProject, subject: Subject) {
  return ("component" in subject ? resolveNleComponentItem(project, subject) : resolveNleProcess(project, subject)).parameters;
}

function targetFor(item: NleItem, subject: Subject) {
  if ("component" in subject) return { kind: "component", item: item.id } as const;
  return { kind: "process", medium: item.kind === "adjust" || "picture" in item ? "picture" : "audio", item: item.id, process: subject.id } as const;
}

function assetIssue(property: NleAnimationProperty, subject: Subject, assetKind?: (path: string) => string | undefined) {
  const required = property.requiresAsset;
  if (!required) return;
  const asset = subject.assets?.[required.slot];
  if (!asset) return { code: "missing-asset", ...required };
  if (assetKind && assetKind(asset.path) !== required.kind) return { code: "unavailable-asset", ...required };
}

function sharedGroups(project: NleProject, subject: Subject, groups: ReturnType<NleAuthoringHost["parameterGroups"]>) {
  return groups.map(group => {
    const record = project.parameterRecords?.find(entry => entry.group === group.id && subject.parameterRefs?.includes(entry.id));
    return { ...group, ...(record ? { record: record.id } : {}) };
  });
}

export function describeItemParameters(host: NleAuthoringHost, project: NleProject, item: NleItem,
  assetKind: (path: string) => string | undefined) {
  return itemSubjects(item).map(subject => {
    const target = targetFor(item, subject);
    try {
      const values = parameters(project, subject);
      const schema = "component" in subject ? host.describeParameters("component", subject.component, values)
        : host.describeParameters("operator", subject.operator, values);
      const groups = sharedGroups(project, subject, schema.groups);
      if (schema.status !== "described") return { ...schema, target, groups };
      const assets = schema.assetSlots.map(slot => {
        const path = subject.assets?.[slot]?.path;
        return path ? { slot, path, kind: assetKind(path) ?? "unavailable" } : { slot };
      });
      return { ...schema, target, groups, assets };
    } catch (error) {
      return { target, status: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
    }
  });
}

export function describeItemAnimations(host: NleAuthoringHost, project: NleProject, item: NleItem,
  assetKind: (path: string) => string | undefined) {
  return itemSubjects(item).map(subject => {
    const target = targetFor(item, subject);
    const rules = host.animationAuthoring(subject);
    if (!rules) return { target, status: "undeclared" };
    try {
      const groups = "component" in subject
        ? host.parameterGroups("component", subject.component) : host.parameterGroups("operator", subject.operator);
      const properties = rules.properties(parameters(project, subject)).map(property => {
        const shared = sharedParameterSource(project, subject.parameterRefs, groups, property.path);
        const reason = shared
          ? { code: "shared-parameter", group: shared.group, record: shared.id } : assetIssue(property, subject, assetKind);
        return { ...property, available: !reason, ...(reason ? { reason } : {}) };
      });
      return { target, status: "described", properties };
    } catch (error) {
      return { target, status: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
    }
  });
}

export class NleAnimationInputError extends Error {
  constructor(message: string, readonly target: ReturnType<typeof targetFor>, readonly property: string,
    readonly reason?: ReturnType<typeof assetIssue>) { super(message); }
}

/** Validate changed animated instances only. Existing unrelated incomplete edits must remain repairable. */
export function checkItemAnimations(host: NleAuthoringHost, before: NleProject, after: NleProject,
  assetKind?: (path: string) => string | undefined) {
  const previous = indexNleProject(before);
  let checked = 0;
  let undeclared = 0;
  for (const composition of after.compositions) {
    const valsById = new Map<string, NleKeyframeAnimatedTrack>(
      (composition.values ?? []).map(val => [val.id, val.track] as const),
    );
    const resolveVal = (id: string) => valsById.get(id);
    for (const track of [...flattenNlePictureTracks(composition.picture.tracks), ...composition.audio.tracks]) {
      for (const item of track.items) {
        const old = previous.item(item.id)?.item;
        if (old === item && before.parameterRecords === after.parameterRecords && before.compositions === after.compositions) continue;
        for (const subject of itemSubjects(item)) {
          if (!subject.animations || !Object.keys(subject.animations).length) continue;
          const prior = old && itemSubjects(old).find(entry => entry.id === subject.id && ("kind" in entry) === ("kind" in subject));
          if (prior === subject && (!subject.parameterRefs?.length || before.parameterRecords === after.parameterRecords)
            && !Object.values(subject.animations).some(t => t !== undefined && !isNleKeyframeAnimatedTrack(t))) continue;
          const rules = host.animationAuthoring(subject);
          if (!rules) { undeclared += Object.keys(subject.animations).length; continue; }
          const values = parameters(after, subject);
          const declared = rules.properties(values);
          const target = targetFor(item, subject);
          for (const [path, animation] of Object.entries(subject.animations)) {
            const property = declared.find(entry => entry.path === path);
            const reason = property && assetIssue(property, subject, assetKind);
            if (reason) throw new NleAnimationInputError(
              `Animation "${path}" requires a ${reason.kind} asset in slot "${reason.slot}".`, target, path, reason);
            if (property !== undefined && isNleValueChannelRefTrack(animation)) {
              const valTrack = valsById.get(animation.ref);
              if (valTrack !== undefined) {
                const resolvedType = animation.component !== undefined ? "number" : nleAnimatedTrackType(valTrack);
                if (resolvedType !== property.type) {
                  throw new NleAnimationInputError(
                    `Animation "${path}" resolves to "${resolvedType}" from <val id="${animation.ref}">, expected "${property.type}".`,
                    target, path,
                  );
                }
                if (resolvedType === "number" && (property.min !== undefined || property.max !== undefined)) {
                  const bounds = computeNleNumberTrackBounds(animation as NleNumberAnimatedTrack, exactTemporalZero(), { resolveVal });
                  if (property.min !== undefined && bounds.min < property.min - 1e-9) {
                    throw new NleAnimationInputError(
                      `Animation "${path}" evaluates below minimum ${property.min}.`, target, path,
                    );
                  }
                  if (property.max !== undefined && bounds.max > property.max + 1e-9) {
                    throw new NleAnimationInputError(
                      `Animation "${path}" evaluates above maximum ${property.max}.`, target, path,
                    );
                  }
                } else if (resolvedType === "vec2" && (property.min !== undefined || property.max !== undefined)) {
                  const ranges = computeNleSpatialTrackBounds(animation as NleVec2AnimatedTrack, exactTemporalZero(), { resolveVal });
                  for (const range of ranges) {
                    if (property.min !== undefined && range.min < property.min - 1e-9) {
                      throw new NleAnimationInputError(
                        `Animation "${path}" evaluates below minimum ${property.min}.`, target, path,
                      );
                    }
                    if (property.max !== undefined && range.max > property.max + 1e-9) {
                      throw new NleAnimationInputError(
                        `Animation "${path}" evaluates above maximum ${property.max}.`, target, path,
                      );
                    }
                  }
                }
              }
            }
            try { rules.validate(values, { [path]: animation }, subject.assets); }
            catch (error) {
              throw new NleAnimationInputError(error instanceof Error ? error.message : String(error), target, path);
            }
            checked++;
          }
        }
      }
    }
  }
  return { checked, undeclared };
}
