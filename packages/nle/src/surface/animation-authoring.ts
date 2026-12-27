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
import {
  findNlePictureStack,
  flattenNlePictureBearingTracks,
  flattenNlePictureStacks,
  type NleAssetReference,
  type NleComponentItem,
  type NleItem,
  type NlePictureTransition,
  type NleProcess,
  type NleProject,
} from "../types.js";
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
type AnimatedSubject = Subject | NlePictureTransition;

export type NleAnimationErrorTarget =
  | { readonly kind: "component"; readonly item: string }
  | { readonly kind: "process"; readonly medium: "picture" | "audio"; readonly item: string; readonly process: string }
  | { readonly kind: "stack-process"; readonly stack: string; readonly process: string }
  | { readonly kind: "track-process"; readonly track: string; readonly process: string }
  | { readonly kind: "bus-process"; readonly bus: string; readonly process: string }
  | { readonly kind: "transition"; readonly transition: string };

function itemSubjects(item: NleItem): readonly Subject[] {
  if (item.kind === "adjust") return item.processes;
  const processes = ("picture" in item ? item.picture.processes : item.processes) ?? [];
  return item.source === "component" ? [item, ...processes] : processes;
}

function resolvedSubject(project: NleProject, subject: AnimatedSubject): AnimatedSubject {
  return "component" in subject ? resolveNleComponentItem(project, subject) : resolveNleProcess(project, subject);
}

function targetFor(item: NleItem, subject: Subject) {
  if ("component" in subject) return { kind: "component", item: item.id } as const;
  return { kind: "process", medium: item.kind === "adjust" || "picture" in item ? "picture" : "audio", item: item.id, process: subject.id } as const;
}

function assetIssue(property: NleAnimationProperty, subject: AnimatedSubject, assetKind?: (path: string) => string | undefined) {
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
      const resolved = resolvedSubject(project, subject);
      const schema = "component" in subject ? host.describeParameters("component", subject.component, resolved.parameters)
        : host.describeParameters("operator", subject.operator, resolved.parameters);
      const groups = sharedGroups(project, subject, schema.groups);
      if (schema.status !== "described") return { ...schema, target, groups };
      const assets = schema.assetSlots.map(slot => {
        const path = resolved.assets?.[slot]?.path;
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
      const resolved = resolvedSubject(project, subject);
      const properties = rules.properties(resolved.parameters).map(property => {
        const shared = sharedParameterSource(project, subject.parameterRefs, groups, property.path);
        const reason = shared
          ? { code: "shared-parameter", group: shared.group, record: shared.id } : assetIssue(property, resolved, assetKind);
        return { ...property, available: !reason, ...(reason ? { reason } : {}) };
      });
      return { target, status: "described", properties };
    } catch (error) {
      return { target, status: "unavailable", diagnostic: error instanceof Error ? error.message : String(error) };
    }
  });
}

export class NleAnimationInputError extends Error {
  constructor(message: string, readonly target: NleAnimationErrorTarget, readonly property: string,
    readonly reason?: ReturnType<typeof assetIssue>) { super(message); }
}

/** Validate changed animated instances only. Existing unrelated incomplete edits must remain repairable. */
export function checkItemAnimations(host: NleAuthoringHost, before: NleProject, after: NleProject,
  assetKind?: (path: string) => string | undefined) {
  const previous = indexNleProject(before);
  let checked = 0;
  let undeclared = 0;
  const sameProjectStructure = before.parameterRecords === after.parameterRecords && before.compositions === after.compositions;

  for (const composition of after.compositions) {
    const prevComp = before.compositions.find(candidate => candidate.id === composition.id);
    const valsById = new Map<string, NleKeyframeAnimatedTrack>(
      (composition.values ?? []).map(val => [val.id, val.track] as const),
    );
    const resolveVal = (id: string) => valsById.get(id);

    const checkSubject = (
      subject: AnimatedSubject,
      prior: AnimatedSubject | undefined,
      target: NleAnimationErrorTarget,
    ) => {
      if (!subject.animations || !Object.keys(subject.animations).length) return;
      if (prior === subject && (!subject.parameterRefs?.length || before.parameterRecords === after.parameterRecords)
        && !Object.values(subject.animations).some(t => t !== undefined && !isNleKeyframeAnimatedTrack(t))) return;
      const rules = host.animationAuthoring(subject);
      if (!rules) { undeclared += Object.keys(subject.animations).length; return; }
      const resolved = resolvedSubject(after, subject);
      const values = resolved.parameters;
      const declared = rules.properties(values);
      for (const [path, animation] of Object.entries(subject.animations)) {
        const property = declared.find(entry => entry.path === path);
        const reason = property && assetIssue(property, resolved, assetKind);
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
        try { rules.validate(values, { [path]: animation }, resolved.assets); }
        catch (error) {
          throw new NleAnimationInputError(error instanceof Error ? error.message : String(error), target, path);
        }
        checked++;
      }
    };

    for (const track of [...flattenNlePictureBearingTracks(composition), ...composition.audio.tracks]) {
      for (const item of track.items) {
        const old = previous.item(item.id)?.item;
        if (old === item && sameProjectStructure) continue;
        for (const subject of itemSubjects(item)) {
          const prior = old && itemSubjects(old).find(entry => entry.id === subject.id && ("kind" in entry) === ("kind" in subject));
          checkSubject(subject, prior, targetFor(item, subject));
        }
      }
    }

    for (const stack of flattenNlePictureStacks(composition.picture.tracks)) {
      if (!stack.isolate || !stack.processes?.length) continue;
      const oldStack = prevComp === undefined ? undefined : findNlePictureStack(prevComp.picture.tracks, stack.id);
      if (oldStack === stack && sameProjectStructure) continue;
      for (const process of stack.processes) {
        const prior = oldStack?.isolate ? oldStack.processes?.find(entry => entry.id === process.id) : undefined;
        checkSubject(process, prior, { kind: "stack-process", stack: stack.id, process: process.id });
      }
    }

    for (const track of composition.audio.tracks) {
      if (!track.processes?.length) continue;
      const oldTrack = prevComp?.audio.tracks.find(entry => entry.id === track.id);
      if (oldTrack === track && sameProjectStructure) continue;
      for (const process of track.processes) {
        const prior = oldTrack?.processes?.find(entry => entry.id === process.id);
        checkSubject(process, prior, { kind: "track-process", track: track.id, process: process.id });
      }
    }

    for (const bus of composition.audio.buses) {
      if (!bus.processes?.length) continue;
      const oldBus = prevComp?.audio.buses.find(entry => entry.id === bus.id);
      if (oldBus === bus && sameProjectStructure) continue;
      for (const process of bus.processes) {
        const prior = oldBus?.processes?.find(entry => entry.id === process.id);
        checkSubject(process, prior, { kind: "bus-process", bus: bus.id, process: process.id });
      }
    }

    for (const transition of composition.picture.transitions) {
      if (!transition.animations || !Object.keys(transition.animations).length) continue;
      const prior = prevComp?.picture.transitions.find(entry => entry.id === transition.id);
      if (prior === transition && sameProjectStructure) continue;
      checkSubject(transition, prior, { kind: "transition", transition: transition.id });
    }
  }
  return { checked, undeclared };
}
