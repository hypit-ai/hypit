import { assertProjectRelativePath } from "@hypit/project";
import type { NleAnimationMap } from "./animated.js";
import { assertIdentity, assertImplementationBinding, type PackageSymbol } from "./implementation.js";
import type { NleCommand, NleTransaction } from "./transaction.js";
import {
  isNlePictureSpace,
  isNlePictureStack,
  type NleAssetReference,
  type NleComponentItem,
  type NleParameterGroup,
  type NleParameterRecord,
  type NlePictureLayer,
  type NlePictureTransition,
  type NleProcess,
  type NleProject,
} from "./types.js";

export type NleParameterSourceEdit =
  | { readonly kind: "select"; readonly record: string | null }
  | { readonly kind: "create"; readonly name: string }
  | { readonly kind: "rename"; readonly record: string; readonly name: string }
  | { readonly kind: "remove"; readonly record: string };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function isPlainObject(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isSubtreePath(path: string, groupId: string): boolean {
  return path === groupId || path.startsWith(`${groupId}.`);
}

function assertRecordAssets(assets: unknown, label: string): void {
  if (assets === undefined) return;
  assert(isPlainObject(assets), `${label} assets must be an object.`);
  const entries = Object.entries(assets);
  assert(entries.length > 0, `${label} assets must be omitted when empty.`);
  for (const [slot, ref] of entries) {
    assertIdentity(slot, `${label} asset slot`);
    assert(isPlainObject(ref) && Object.keys(ref).length === 1 && typeof ref.path === "string",
      `${label} asset "${slot}" must be { path }.`);
    assertProjectRelativePath(ref.path, `${label} asset "${slot}"`);
  }
}

export function assertNleParameterGroups(
  groups: readonly NleParameterGroup[] | undefined,
  label: string,
): void {
  if (groups === undefined) return;
  assert(Array.isArray(groups), `${label} parameterGroups must be an array.`);
  const ids = new Set<string>();
  for (const group of groups) {
    assert(isPlainObject(group)
      && Object.keys(group).length === 1
      && typeof group.id === "string"
      && !ids.has(group.id),
    `${label} has an invalid parameter group.`);
    assertIdentity(group.id, `${label} parameter group`);
    ids.add(group.id);
  }
}

export function sameComponent(left: PackageSymbol, right: PackageSymbol): boolean {
  return left.package === right.package && left.symbol === right.symbol;
}

export function parameterRecordOptions(project: NleProject, component: PackageSymbol, group: string,
  target: "component" | "operator" = "component") {
  return (project.parameterRecords ?? []).filter(record => (record.target ?? "component") === target
    && record.group === group && sameComponent(record.component, component));
}

export function parameterRecordUseCounts(project: NleProject): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  const add = (refs: readonly string[] | undefined) => {
    for (const id of refs ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  };
  for (const composition of project.compositions) {
    const walkCount = (layers: readonly NlePictureLayer[]): void => {
      for (const layer of layers) {
        if (isNlePictureStack(layer)) {
          if (layer.isolate) {
            for (const process of layer.processes ?? []) add(process.parameterRefs);
          }
          walkCount(layer.tracks);
          continue;
        }
        if (isNlePictureSpace(layer)) {
          walkCount(layer.tracks);
          continue;
        }
        for (const item of layer.items) {
          if (item.kind === "adjust") {
            for (const process of item.processes) add(process.parameterRefs);
            continue;
          }
          if (item.source === "component") add(item.parameterRefs);
          for (const process of item.picture.processes ?? []) add(process.parameterRefs);
        }
      }
    };
    walkCount(composition.picture.tracks);
    for (const signal of composition.picture.signals ?? []) {
      for (const item of signal.items) {
        if (item.source === "component") add(item.parameterRefs);
        for (const process of item.picture.processes ?? []) add(process.parameterRefs);
      }
    }
    for (const transition of composition.picture.transitions) add(transition.parameterRefs);
    for (const track of composition.audio.tracks) {
      for (const process of track.processes ?? []) add(process.parameterRefs);
      for (const item of track.items) {
        for (const process of item.processes ?? []) add(process.parameterRefs);
      }
    }
    for (const bus of composition.audio.buses) {
      for (const process of bus.processes ?? []) add(process.parameterRefs);
    }
  }
  return counts;
}

function itemRecords(index: ReadonlyMap<string, NleParameterRecord>, item: Pick<NleComponentItem, "id" | "component" | "parameterRefs">) {
  return (item.parameterRefs ?? []).map(id => {
    const record = index.get(id);
    assert(record !== undefined && (record.target ?? "component") === "component" && sameComponent(record.component, item.component),
      `NLE Item ${item.id} requires parameter record ${id} for ${item.component.package}#${item.component.symbol}.`);
    return record;
  });
}

function operatorRecords(index: ReadonlyMap<string, NleParameterRecord>,
  process: Pick<NleProcess, "id" | "operator" | "parameterRefs">) {
  return (process.parameterRefs ?? []).map(id => {
    const record = index.get(id);
    assert(record !== undefined && record.target === "operator" && sameComponent(record.component, process.operator),
      `NLE Process ${process.id} requires operator parameter record ${id} for ${process.operator.package}#${process.operator.symbol}.`);
    return record;
  });
}

function recordIndex(project: NleProject) {
  return new Map((project.parameterRecords ?? []).map(record => [record.id, record]));
}

export function assertNleParameterReferences(project: NleProject): void {
  assert(project.parameterRecords === undefined || Array.isArray(project.parameterRecords) && project.parameterRecords.length > 0,
    "NLE Project parameterRecords must be a nonempty array.");
  const index = new Map<string, NleParameterRecord>();
  const names = new Set<string>();
  for (const record of project.parameterRecords ?? []) {
    const raw: unknown = record;
    assert(isPlainObject(raw)
      && Object.keys(raw).every(key => ["id", "name", "target", "component", "group", "parameters", "assets"].includes(key)),
    "NLE parameter record has invalid fields.");
    assert(record.target === undefined || record.target === "component" || record.target === "operator",
      `NLE parameter record ${record.id} target is invalid.`);
    assert(typeof record.id === "string" && typeof record.group === "string", "NLE parameter record requires id and group.");
    assertIdentity(record.id, "NLE parameter record id");
    assertIdentity(record.group, `NLE parameter record ${record.id} group`);
    assert(typeof record.name === "string" && record.name.trim() === record.name && record.name !== "",
      `NLE parameter record ${record.id} requires a name.`);
    assertImplementationBinding({ implementation: record.component, parameters: record.parameters }, `NLE parameter record ${record.id}`);
    assert(Object.keys(record.component).length === 2,
      `NLE parameter record ${record.id} requires a component symbol.`);
    assertRecordAssets(record.assets, `NLE parameter record ${record.id}`);
    const name = JSON.stringify([record.target ?? "component", record.component.package, record.component.symbol, record.group, record.name]);
    assert(!index.has(record.id) && !names.has(name), `NLE parameter record ${record.id} repeats an id or name in its group.`);
    index.set(record.id, record);
    names.add(name);
  }
  const assertNoConflicts = (
    label: string,
    parameters: Readonly<Record<string, unknown>>,
    assets: Readonly<Record<string, NleAssetReference>> | undefined,
    records: readonly NleParameterRecord[],
    animations?: NleAnimationMap,
  ) => {
    const groups = new Set<string>();
    for (const record of records) {
      assert(!groups.has(record.group), `${label} has multiple parameter sources for ${record.group}.`);
      groups.add(record.group);
      assert(!Object.hasOwn(parameters, record.group),
        `${label} has multiple parameter sources for "${record.group}".`);
    }
    if (assets !== undefined) {
      for (const slot of Object.keys(assets)) {
        for (const group of groups) {
          assert(!isSubtreePath(slot, group),
            `${label} has multiple asset sources for "${slot}" (subtree "${group}" is owned by a referenced parameter record).`);
        }
      }
    }
    if (animations !== undefined) {
      for (const path of Object.keys(animations)) {
        if (animations[path] === undefined) continue;
        for (const group of groups) {
          assert(!isSubtreePath(path, group),
            `${label} cannot animate "${path}" because "${group}" is owned by a referenced parameter record.`);
        }
      }
    }
  };
  for (const composition of project.compositions) {
    const walkAssert = (layers: readonly NlePictureLayer[]): void => {
      for (const layer of layers) {
        if (isNlePictureStack(layer)) {
          if (layer.isolate) {
            for (const process of layer.processes ?? []) {
              if (process.parameterRefs !== undefined) {
                assertNoConflicts(`NLE Stack ${layer.id} Process ${process.id}`, process.parameters, process.assets, operatorRecords(index, process), process.animations);
              }
            }
          }
          walkAssert(layer.tracks);
          continue;
        }
        if (isNlePictureSpace(layer)) {
          walkAssert(layer.tracks);
          continue;
        }
        for (const item of layer.items) {
          if (item.kind === "adjust") {
            for (const process of item.processes) {
              if (process.parameterRefs !== undefined) {
                assertNoConflicts(`NLE Process ${process.id}`, process.parameters, process.assets, operatorRecords(index, process), process.animations);
              }
            }
            continue;
          }
          if (item.source === "component" && item.parameterRefs !== undefined) {
            assertNoConflicts(`NLE Item ${item.id}`, item.parameters, item.assets, itemRecords(index, item), item.animations);
          }
          for (const process of item.picture.processes ?? []) {
            if (process.parameterRefs !== undefined) {
              assertNoConflicts(`NLE Process ${process.id}`, process.parameters, process.assets, operatorRecords(index, process), process.animations);
            }
          }
        }
      }
    };
    walkAssert(composition.picture.tracks);
    for (const signal of composition.picture.signals ?? []) {
      for (const item of signal.items) {
        if (item.source === "component" && item.parameterRefs !== undefined) {
          assertNoConflicts(`NLE Item ${item.id}`, item.parameters, item.assets, itemRecords(index, item), item.animations);
        }
        for (const process of item.picture.processes ?? []) {
          if (process.parameterRefs !== undefined) {
            assertNoConflicts(`NLE Process ${process.id}`, process.parameters, process.assets, operatorRecords(index, process), process.animations);
          }
        }
      }
    }
    for (const transition of composition.picture.transitions) {
      if (transition.parameterRefs !== undefined) {
        assertNoConflicts(`NLE Transition ${transition.id}`, transition.parameters, transition.assets, operatorRecords(index, transition), transition.animations);
      }
    }
    for (const track of composition.audio.tracks) {
      for (const process of track.processes ?? []) {
        if (process.parameterRefs !== undefined) {
          assertNoConflicts(`NLE Audio Track ${track.id} Process ${process.id}`, process.parameters, process.assets, operatorRecords(index, process), process.animations);
        }
      }
      for (const item of track.items) {
        for (const process of item.processes ?? []) {
          if (process.parameterRefs !== undefined) {
            assertNoConflicts(`NLE Audio Process ${process.id}`, process.parameters, process.assets, operatorRecords(index, process), process.animations);
          }
        }
      }
    }
    for (const bus of composition.audio.buses) {
      for (const process of bus.processes ?? []) {
        if (process.parameterRefs !== undefined) {
          assertNoConflicts(`NLE Audio Bus ${bus.id} Process ${process.id}`, process.parameters, process.assets, operatorRecords(index, process), process.animations);
        }
      }
    }
  }
}

function mergeResolvedSubtrees(
  localParameters: Readonly<Record<string, unknown>>,
  localAssets: Readonly<Record<string, NleAssetReference>> | undefined,
  records: readonly NleParameterRecord[],
): {
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
} {
  const parameters: Record<string, unknown> = { ...localParameters };
  const assets: Record<string, NleAssetReference> = { ...(localAssets ?? {}) };
  for (const record of records) {
    parameters[record.group] = record.parameters;
    for (const [slot, ref] of Object.entries(record.assets ?? {})) {
      assets[`${record.group}.${slot}`] = ref;
    }
  }
  return {
    parameters,
    ...(Object.keys(assets).length === 0 ? {} : { assets }),
  };
}

/** Package code reads the effective parameters and assets. Only the document occurrence carries the authored references. */
export function resolveNleComponentItem(project: NleProject, item: NleComponentItem): NleComponentItem {
  if (item.parameterRefs === undefined) return item;
  const { parameterRefs: _refs, assets: _assets, ...occurrence } = item;
  const merged = mergeResolvedSubtrees(item.parameters, item.assets, itemRecords(recordIndex(project), item));
  return {
    ...occurrence,
    parameters: merged.parameters,
    ...(merged.assets === undefined ? {} : { assets: merged.assets }),
  };
}

/** Resolve shared operator parameter records (parameters + assets) for a Process, Adjust, or Picture Transition. */
export function resolveNleProcess<T extends NleProcess | NlePictureTransition>(project: NleProject, process: T): T {
  if (process.parameterRefs === undefined) return process;
  const { parameterRefs: _refs, assets: _assets, ...occurrence } = process;
  const merged = mergeResolvedSubtrees(process.parameters, process.assets, operatorRecords(recordIndex(project), process));
  return {
    ...occurrence,
    parameters: merged.parameters,
    ...(merged.assets === undefined ? {} : { assets: merged.assets }),
  } as T;
}

/** Resolve shared operator parameter records (parameters + assets) for a Picture Transition. */
export function resolveNleTransition(project: NleProject, transition: NlePictureTransition): NlePictureTransition {
  return resolveNleProcess(project, transition);
}

export function sharedParameterSource(
  project: NleProject,
  refs: readonly string[] | undefined,
  _groups: readonly NleParameterGroup[] | undefined,
  property: string,
): NleParameterRecord | undefined {
  if (!refs?.length) return undefined;
  const topKey = property.split(".")[0]!;
  return project.parameterRecords?.find(record => refs.includes(record.id) && record.group === topKey);
}

function assertNoAnimationGroupConflict(
  label: string,
  group: NleParameterGroup,
  animations?: NleAnimationMap,
): void {
  if (animations === undefined) return;
  for (const path of Object.keys(animations)) {
    if (animations[path] === undefined) continue;
    assert(!isSubtreePath(path, group.id),
      `${label} cannot bind shared parameter subtree "${group.id}" because "${path}" is animated.`);
  }
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || right === null || typeof left !== "object" || typeof right !== "object"
    || Array.isArray(left) !== Array.isArray(right)) return false;
  const leftEntries = Object.entries(left);
  const values = right as Readonly<Record<string, unknown>>;
  return leftEntries.length === Object.keys(values).length
    && leftEntries.every(([key, value]) => Object.hasOwn(values, key) && sameValue(value, values[key]));
}

function extractSubtreeObject(parameters: Readonly<Record<string, unknown>>, groupId: string): Readonly<Record<string, unknown>> {
  const raw = parameters[groupId];
  if (raw === undefined) return {};
  assert(isPlainObject(raw), `Parameter subtree "${groupId}" must be a JSON object.`);
  return raw;
}

function extractSubtreeAssets(
  assets: Readonly<Record<string, NleAssetReference>> | undefined,
  groupId: string,
): Readonly<Record<string, NleAssetReference>> | undefined {
  if (assets === undefined) return undefined;
  const prefix = `${groupId}.`;
  const out: Record<string, NleAssetReference> = {};
  for (const [slot, ref] of Object.entries(assets)) {
    if (slot.startsWith(prefix) && slot.length > prefix.length) {
      out[slot.slice(prefix.length)] = ref;
    }
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

function stripSubtreeAssets(
  assets: Readonly<Record<string, NleAssetReference>> | undefined,
  groupId: string,
): Readonly<Record<string, NleAssetReference>> | undefined {
  if (assets === undefined) return undefined;
  const out: Record<string, NleAssetReference> = {};
  for (const [slot, ref] of Object.entries(assets)) {
    if (!isSubtreePath(slot, groupId)) out[slot] = ref;
  }
  return Object.keys(out).length === 0 ? undefined : out;
}

export function planNleProcessParameters<T extends NleProcess | NlePictureTransition>(
  project: NleProject,
  process: T,
  parameters: T["parameters"],
  replace: (local: T["parameters"]) => NleCommand,
  _groups?: readonly NleParameterGroup[],
): NleTransaction {
  const commands: NleCommand[] = [];
  const local: Record<string, unknown> = { ...parameters };
  if (process.parameterRefs !== undefined) for (const record of operatorRecords(recordIndex(project), process)) {
    const subtree = extractSubtreeObject(parameters, record.group);
    if (!sameValue(subtree, record.parameters)) {
      commands.push({ kind: "parameter-record.update", id: record.id, parameters: subtree });
    }
    delete local[record.group];
  }
  if (!sameValue(local, process.parameters)) commands.push(replace(local));
  return { commands };
}

export function planNleComponentParameters(
  project: NleProject,
  item: NleComponentItem,
  parameters: NleComponentItem["parameters"],
  _groups?: readonly NleParameterGroup[],
): NleTransaction {
  const commands: NleCommand[] = [];
  const local: Record<string, unknown> = { ...parameters };
  if (item.parameterRefs !== undefined) for (const record of itemRecords(recordIndex(project), item)) {
    const subtree = extractSubtreeObject(parameters, record.group);
    if (!sameValue(subtree, record.parameters)) {
      commands.push({ kind: "parameter-record.update", id: record.id, parameters: subtree });
    }
    delete local[record.group];
  }
  if (!sameValue(local, item.parameters)) commands.push({ kind: "picture-item.replace", item: { ...item, parameters: local } });
  return { commands };
}

/**
 * Route `<asset-input>` updates atomically to either the referenced `<parameter-record>` (when a slot
 * falls inside a hosted Layer-2 subtree `S.*`) or the local host occurrence.
 */
export function planNleHostAssetEdit(options: {
  readonly project: NleProject;
  readonly target: "component" | "operator";
  readonly symbol: PackageSymbol;
  readonly id: string;
  readonly localAssets: Readonly<Record<string, NleAssetReference>> | undefined;
  readonly parameterRefs: readonly string[] | undefined;
  readonly updates: Readonly<Record<string, string | null>>;
  readonly replaceHostAssets: (nextAssets: Readonly<Record<string, NleAssetReference>> | undefined) => NleCommand;
}): NleTransaction {
  const { project, target, symbol, id, localAssets, parameterRefs, updates, replaceHostAssets } = options;
  const idx = recordIndex(project);
  const records = target === "component"
    ? itemRecords(idx, { id, component: symbol, ...(parameterRefs === undefined ? {} : { parameterRefs }) })
    : operatorRecords(idx, { id, operator: symbol, ...(parameterRefs === undefined ? {} : { parameterRefs }) });
  const recordByGroup = new Map(records.map(rec => [rec.group, rec]));

  const recordUpdates = new Map<string, Record<string, string | null>>();
  const localUpdates: Record<string, string | null> = {};

  for (const [slot, value] of Object.entries(updates)) {
    const dot = slot.indexOf(".");
    const topGroup = dot > 0 ? slot.slice(0, dot) : undefined;
    const owner = topGroup === undefined ? undefined : recordByGroup.get(topGroup);
    if (owner !== undefined) {
      const subSlot = slot.slice(topGroup!.length + 1);
      let bucket = recordUpdates.get(owner.id);
      if (bucket === undefined) {
        bucket = {};
        recordUpdates.set(owner.id, bucket);
      }
      bucket[subSlot] = value;
    } else {
      localUpdates[slot] = value;
    }
  }

  const commands: NleCommand[] = [];

  for (const [recordId, subUpdates] of recordUpdates) {
    const record = idx.get(recordId)!;
    const nextAssets: Record<string, NleAssetReference> = { ...(record.assets ?? {}) };
    for (const [subSlot, value] of Object.entries(subUpdates)) {
      if (value === null) delete nextAssets[subSlot];
      else nextAssets[subSlot] = { path: value };
    }
    const normalized = Object.keys(nextAssets).length === 0 ? undefined : nextAssets;
    if (!sameValue(normalized ?? {}, record.assets ?? {})) {
      commands.push({
        kind: "parameter-record.update",
        id: record.id,
        assets: normalized ?? null,
      });
    }
  }

  if (Object.keys(localUpdates).length > 0) {
    const nextLocal: Record<string, NleAssetReference> = { ...(localAssets ?? {}) };
    for (const [slot, value] of Object.entries(localUpdates)) {
      if (value === null) delete nextLocal[slot];
      else nextLocal[slot] = { path: value };
    }
    const normalized = Object.keys(nextLocal).length === 0 ? undefined : nextLocal;
    if (!sameValue(normalized ?? {}, localAssets ?? {})) {
      commands.push(replaceHostAssets(normalized));
    }
  }

  return { commands };
}

function planParameterSourceEdit(options: {
  readonly project: NleProject;
  readonly target: "component" | "operator";
  readonly symbol: PackageSymbol;
  readonly label: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, NleAssetReference>> | undefined;
  readonly parameterRefs?: readonly string[] | undefined;
  readonly animations?: NleAnimationMap | undefined;
  readonly resolvedParameters: Readonly<Record<string, unknown>>;
  readonly resolvedAssets?: Readonly<Record<string, NleAssetReference>> | undefined;
  readonly group: NleParameterGroup;
  readonly edit: NleParameterSourceEdit;
  readonly replaceHost: (next: {
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly assets?: Readonly<Record<string, NleAssetReference>>;
    readonly parameterRefs?: readonly string[];
  }) => NleCommand;
}): NleTransaction {
  const {
    project, target, symbol, label, parameters: localParameters, assets: localAssets,
    parameterRefs, animations, resolvedParameters, resolvedAssets, group, edit, replaceHost,
  } = options;
  const choices = parameterRecordOptions(project, symbol, group.id, target);
  if (edit.kind === "rename" || edit.kind === "remove") {
    const record = choices.find(record => record.id === edit.record);
    assert(record !== undefined, `Unknown NLE parameter record ${edit.record} for ${group.id}.`);
    if (edit.kind === "remove") return { commands: [{ kind: "parameter-record.remove", id: record.id }] };
    const name = edit.name.trim();
    if (record.name === name) return { commands: [] };
    assert(name !== "" && !choices.some(record => record.name === name), `NLE parameter record name ${JSON.stringify(name)} is empty or already used.`);
    return { commands: [{ kind: "parameter-record.rename", id: record.id, name }] };
  }
  const current = choices.find(record => parameterRefs?.includes(record.id));
  const commands: NleCommand[] = [];
  const subtreeParameters = extractSubtreeObject(resolvedParameters, group.id);
  const subtreeAssets = extractSubtreeAssets(resolvedAssets, group.id);
  let targetId: string | null;
  if (edit.kind === "create") {
    assertNoAnimationGroupConflict(label, group, animations);
    const name = edit.name.trim();
    assert(name !== "" && !choices.some(record => record.name === name), `NLE parameter record name ${JSON.stringify(name)} is empty or already used.`);
    const taken = new Set((project.parameterRecords ?? []).map(record => record.id));
    let ordinal = taken.size + 1;
    while (taken.has(`parameter-${ordinal}`)) ordinal++;
    targetId = `parameter-${ordinal}`;
    commands.push({
      kind: "parameter-record.add",
      record: {
        id: targetId,
        name,
        ...(target === "operator" ? { target: "operator" as const } : {}),
        component: symbol,
        group: group.id,
        parameters: subtreeParameters,
        ...(subtreeAssets === undefined ? {} : { assets: subtreeAssets }),
      },
    });
  } else {
    targetId = edit.record;
    assert(targetId === null || choices.some(record => record.id === targetId), `Unknown NLE parameter record ${targetId} for ${group.id}.`);
    if (targetId === (current?.id ?? null)) return { commands };
    if (targetId !== null) assertNoAnimationGroupConflict(label, group, animations);
  }
  const refs = (parameterRefs ?? []).filter(id => id !== current?.id);
  const nextParameters: Record<string, unknown> = { ...localParameters };
  delete nextParameters[group.id];
  const nextAssetsBase = stripSubtreeAssets(localAssets, group.id);
  let nextAssets: Record<string, NleAssetReference> | undefined = nextAssetsBase === undefined ? undefined : { ...nextAssetsBase };
  if (targetId === null) {
    nextParameters[group.id] = subtreeParameters;
    if (subtreeAssets !== undefined) {
      nextAssets ??= {};
      for (const [subSlot, ref] of Object.entries(subtreeAssets)) {
        nextAssets[`${group.id}.${subSlot}`] = ref;
      }
    }
  } else {
    refs.push(targetId);
  }
  commands.push(replaceHost({
    parameters: nextParameters,
    ...(nextAssets === undefined || Object.keys(nextAssets).length === 0 ? {} : { assets: nextAssets }),
    ...(refs.length === 0 ? {} : { parameterRefs: refs }),
  }));
  return { commands };
}

export function planNleParameterSource(
  project: NleProject,
  item: NleComponentItem,
  group: NleParameterGroup,
  edit: NleParameterSourceEdit,
): NleTransaction {
  const resolved = resolveNleComponentItem(project, item);
  return planParameterSourceEdit({
    project,
    target: "component",
    symbol: item.component,
    label: `NLE Item ${item.id}`,
    parameters: item.parameters,
    assets: item.assets,
    parameterRefs: item.parameterRefs,
    animations: item.animations,
    resolvedParameters: resolved.parameters,
    resolvedAssets: resolved.assets,
    group,
    edit,
    replaceHost: ({ parameters, assets, parameterRefs }) => {
      const { parameterRefs: _prev, assets: _prevAssets, ...occurrence } = item;
      return {
        kind: "picture-item.replace",
        item: {
          ...occurrence,
          parameters,
          ...(assets === undefined ? {} : { assets }),
          ...(parameterRefs === undefined ? {} : { parameterRefs }),
        },
      };
    },
  });
}

export function planNleOperatorParameterSource<T extends NleProcess | NlePictureTransition>(
  project: NleProject,
  host: T,
  group: NleParameterGroup,
  edit: NleParameterSourceEdit,
  replace: (next: {
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly assets?: Readonly<Record<string, NleAssetReference>>;
    readonly parameterRefs?: readonly string[];
  }) => NleCommand,
): NleTransaction {
  const resolved = resolveNleProcess(project, host);
  return planParameterSourceEdit({
    project,
    target: "operator",
    symbol: host.operator,
    label: `NLE Operator ${host.id}`,
    parameters: host.parameters,
    assets: host.assets,
    parameterRefs: host.parameterRefs,
    animations: host.animations,
    resolvedParameters: resolved.parameters,
    resolvedAssets: resolved.assets,
    group,
    edit,
    replaceHost: replace,
  });
}
