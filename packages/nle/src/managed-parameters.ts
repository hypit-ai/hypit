import type { NleAnimationMap } from "./animated.js";
import { assertIdentity, assertImplementationBinding, type PackageSymbol } from "./implementation.js";
import type { NleCommand, NleTransaction } from "./transaction.js";
import {
  isNlePictureSpace,
  isNlePictureStack,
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

export function assertNleParameterGroups(
  groups: readonly NleParameterGroup[] | undefined,
  label: string,
): void {
  if (groups === undefined) return;
  assert(Array.isArray(groups), `${label} parameterGroups must be an array.`);
  const ids = new Set<string>();
  const keys = new Set<string>();
  for (const group of groups) {
    assert(group !== null && typeof group === "object" && !Array.isArray(group)
      && Object.keys(group).length === 2
      && typeof group.id === "string" && Array.isArray(group.keys) && group.keys.length > 0 && !ids.has(group.id),
    `${label} has an invalid parameter group.`);
    assertIdentity(group.id, `${label} parameter group`);
    ids.add(group.id);
    for (const member of group.keys) {
      assert(typeof member === "string" && member !== "" && !keys.has(member),
        `${label} parameter group keys must be distinct nonempty strings.`);
      keys.add(member);
    }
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

function itemRecords(index: ReadonlyMap<string, NleParameterRecord>, item: NleComponentItem) {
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
    assert(record !== null && typeof record === "object" && !Array.isArray(record)
      && Object.keys(record).every(key => ["id", "name", "target", "component", "group", "parameters"].includes(key)),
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
    const name = JSON.stringify([record.target ?? "component", record.component.package, record.component.symbol, record.group, record.name]);
    assert(!index.has(record.id) && !names.has(name), `NLE parameter record ${record.id} repeats an id or name in its group.`);
    index.set(record.id, record);
    names.add(name);
  }
  const assertNoConflicts = (
    label: string,
    parameters: Readonly<Record<string, unknown>>,
    records: readonly NleParameterRecord[],
    animations?: NleAnimationMap,
  ) => {
    const occupied = new Set(Object.keys(parameters));
    const sharedKeys = new Set<string>();
    const groups = new Set<string>();
    for (const record of records) {
      assert(!groups.has(record.group), `${label} has multiple parameter sources for ${record.group}.`);
      groups.add(record.group);
      for (const key of Object.keys(record.parameters)) {
        assert(!occupied.has(key), `${label} has multiple parameter sources for ${key}.`);
        occupied.add(key);
        sharedKeys.add(key);
      }
    }
    if (animations !== undefined) {
      for (const path of Object.keys(animations)) {
        if (animations[path] === undefined) continue;
        const topKey = path.split(".")[0]!;
        assert(!sharedKeys.has(topKey),
          `${label} cannot animate "${path}" because "${topKey}" is owned by a referenced parameter record.`);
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
                assertNoConflicts(`NLE Stack ${layer.id} Process ${process.id}`, process.parameters, operatorRecords(index, process), process.animations);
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
                assertNoConflicts(`NLE Process ${process.id}`, process.parameters, operatorRecords(index, process), process.animations);
              }
            }
            continue;
          }
          if (item.source === "component" && item.parameterRefs !== undefined) {
            assertNoConflicts(`NLE Item ${item.id}`, item.parameters, itemRecords(index, item), item.animations);
          }
          for (const process of item.picture.processes ?? []) {
            if (process.parameterRefs !== undefined) {
              assertNoConflicts(`NLE Process ${process.id}`, process.parameters, operatorRecords(index, process), process.animations);
            }
          }
        }
      }
    };
    walkAssert(composition.picture.tracks);
    for (const signal of composition.picture.signals ?? []) {
      for (const item of signal.items) {
        if (item.source === "component" && item.parameterRefs !== undefined) {
          assertNoConflicts(`NLE Item ${item.id}`, item.parameters, itemRecords(index, item), item.animations);
        }
        for (const process of item.picture.processes ?? []) {
          if (process.parameterRefs !== undefined) {
            assertNoConflicts(`NLE Process ${process.id}`, process.parameters, operatorRecords(index, process), process.animations);
          }
        }
      }
    }
    for (const transition of composition.picture.transitions) {
      if (transition.parameterRefs !== undefined) {
        assertNoConflicts(`NLE Transition ${transition.id}`, transition.parameters, operatorRecords(index, transition), transition.animations);
      }
    }
    for (const track of composition.audio.tracks) {
      for (const process of track.processes ?? []) {
        if (process.parameterRefs !== undefined) {
          assertNoConflicts(`NLE Audio Track ${track.id} Process ${process.id}`, process.parameters, operatorRecords(index, process), process.animations);
        }
      }
      for (const item of track.items) {
        for (const process of item.processes ?? []) {
          if (process.parameterRefs !== undefined) {
            assertNoConflicts(`NLE Audio Process ${process.id}`, process.parameters, operatorRecords(index, process), process.animations);
          }
        }
      }
    }
    for (const bus of composition.audio.buses) {
      for (const process of bus.processes ?? []) {
        if (process.parameterRefs !== undefined) {
          assertNoConflicts(`NLE Audio Bus ${bus.id} Process ${process.id}`, process.parameters, operatorRecords(index, process), process.animations);
        }
      }
    }
  }
}

/** Package code reads the effective parameters. Only the document occurrence carries the authored references. */
export function resolveNleComponentItem(project: NleProject, item: NleComponentItem): NleComponentItem {
  if (item.parameterRefs === undefined) return item;
  const { parameterRefs: _refs, ...occurrence } = item;
  const shared = itemRecords(recordIndex(project), item).flatMap(record => Object.entries(record.parameters));
  return { ...occurrence, parameters: { ...item.parameters, ...Object.fromEntries(shared) } };
}

/** Resolve shared operator parameter records for a Process, Adjust, or Picture Transition. */
export function resolveNleProcess<T extends NleProcess | NlePictureTransition>(project: NleProject, process: T): T {
  if (process.parameterRefs === undefined) return process;
  const { parameterRefs: _refs, ...occurrence } = process;
  const shared = operatorRecords(recordIndex(project), process).flatMap(record => Object.entries(record.parameters));
  return { ...occurrence, parameters: { ...process.parameters, ...Object.fromEntries(shared) } } as T;
}

/** Resolve shared operator parameter records for a Picture Transition. */
export function resolveNleTransition(project: NleProject, transition: NlePictureTransition): NlePictureTransition {
  return resolveNleProcess(project, transition);
}

function selectPresentKeys(parameters: Readonly<Record<string, unknown>>, keys: readonly string[]): Record<string, unknown> {
  const selected: Record<string, unknown> = {};
  for (const key of keys) {
    if (Object.hasOwn(parameters, key)) selected[key] = parameters[key];
  }
  return selected;
}

export function groupKeysForRecord(record: NleParameterRecord, groups?: readonly NleParameterGroup[]): readonly string[] {
  const declared = groups?.find(group => group.id === record.group)?.keys;
  return declared ?? Object.keys(record.parameters);
}

export function sharedParameterSource(project: NleProject, refs: readonly string[] | undefined,
  groups: readonly NleParameterGroup[], property: string) {
  if (!refs?.length) return;
  const key = property.split(".")[0]!;
  return project.parameterRecords?.find(record => refs.includes(record.id) && groupKeysForRecord(record, groups).includes(key));
}

function assertNoAnimationGroupConflict(
  label: string,
  group: NleParameterGroup,
  animations?: NleAnimationMap,
): void {
  if (animations === undefined) return;
  const owned = new Set(group.keys);
  for (const path of Object.keys(animations)) {
    if (animations[path] === undefined) continue;
    const topKey = path.split(".")[0]!;
    assert(!owned.has(topKey),
      `${label} cannot bind shared parameter group "${group.id}" because "${path}" is animated.`);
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

export function planNleProcessParameters<T extends NleProcess | NlePictureTransition>(
  project: NleProject,
  process: T,
  parameters: T["parameters"],
  replace: (local: T["parameters"]) => NleCommand,
  groups?: readonly NleParameterGroup[],
): NleTransaction {
  const commands: NleCommand[] = [];
  const local: Record<string, unknown> = { ...parameters };
  if (process.parameterRefs !== undefined) for (const record of operatorRecords(recordIndex(project), process)) {
    const keys = groupKeysForRecord(record, groups);
    const selected = selectPresentKeys(parameters, keys);
    if (!sameValue(selected, record.parameters)) {
      commands.push({ kind: "parameter-record.update", id: record.id, parameters: selected });
    }
    for (const key of keys) delete local[key];
  }
  if (!sameValue(local, process.parameters)) commands.push(replace(local));
  return { commands };
}

export function planNleComponentParameters(project: NleProject, item: NleComponentItem,
  parameters: NleComponentItem["parameters"], groups?: readonly NleParameterGroup[]): NleTransaction {
  const commands: NleCommand[] = [];
  const local: Record<string, unknown> = { ...parameters };
  if (item.parameterRefs !== undefined) for (const record of itemRecords(recordIndex(project), item)) {
    const keys = groupKeysForRecord(record, groups);
    const selected = selectPresentKeys(parameters, keys);
    if (!sameValue(selected, record.parameters)) {
      commands.push({ kind: "parameter-record.update", id: record.id, parameters: selected });
    }
    for (const key of keys) delete local[key];
  }
  if (!sameValue(local, item.parameters)) commands.push({ kind: "picture-item.replace", item: { ...item, parameters: local } });
  return { commands };
}

function planParameterSourceEdit(options: {
  readonly project: NleProject;
  readonly target: "component" | "operator";
  readonly symbol: PackageSymbol;
  readonly label: string;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly parameterRefs?: readonly string[] | undefined;
  readonly animations?: NleAnimationMap | undefined;
  readonly resolvedParameters: Readonly<Record<string, unknown>>;
  readonly group: NleParameterGroup;
  readonly edit: NleParameterSourceEdit;
  readonly replaceHost: (next: {
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly parameterRefs?: readonly string[];
  }) => NleCommand;
}): NleTransaction {
  const { project, target, symbol, label, parameters: localParameters, parameterRefs, animations,
    resolvedParameters, group, edit, replaceHost } = options;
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
  const values = selectPresentKeys(resolvedParameters, group.keys);
  let targetId: string | null;
  if (edit.kind === "create") {
    assertNoAnimationGroupConflict(label, group, animations);
    const name = edit.name.trim();
    assert(name !== "" && !choices.some(record => record.name === name), `NLE parameter record name ${JSON.stringify(name)} is empty or already used.`);
    const taken = new Set((project.parameterRecords ?? []).map(record => record.id));
    let ordinal = taken.size + 1;
    while (taken.has(`parameter-${ordinal}`)) ordinal++;
    targetId = `parameter-${ordinal}`;
    commands.push({ kind: "parameter-record.add", record: {
      id: targetId,
      name,
      ...(target === "operator" ? { target: "operator" as const } : {}),
      component: symbol,
      group: group.id,
      parameters: values,
    } });
  } else {
    targetId = edit.record;
    assert(targetId === null || choices.some(record => record.id === targetId), `Unknown NLE parameter record ${targetId} for ${group.id}.`);
    if (targetId === (current?.id ?? null)) return { commands };
    if (targetId !== null) assertNoAnimationGroupConflict(label, group, animations);
  }
  const refs = (parameterRefs ?? []).filter(id => id !== current?.id);
  const nextParameters: Record<string, unknown> = { ...localParameters };
  for (const key of group.keys) delete nextParameters[key];
  if (targetId === null) {
    Object.assign(nextParameters, values);
  } else {
    refs.push(targetId);
  }
  commands.push(replaceHost({
    parameters: nextParameters,
    ...(refs.length === 0 ? {} : { parameterRefs: refs }),
  }));
  return { commands };
}

export function planNleParameterSource(project: NleProject, item: NleComponentItem, group: NleParameterGroup,
  edit: NleParameterSourceEdit): NleTransaction {
  return planParameterSourceEdit({
    project,
    target: "component",
    symbol: item.component,
    label: `NLE Item ${item.id}`,
    parameters: item.parameters,
    parameterRefs: item.parameterRefs,
    animations: item.animations,
    resolvedParameters: resolveNleComponentItem(project, item).parameters,
    group,
    edit,
    replaceHost: ({ parameters, parameterRefs }) => {
      const { parameterRefs: _prev, ...occurrence } = item;
      return {
        kind: "picture-item.replace",
        item: { ...occurrence, parameters, ...(parameterRefs === undefined ? {} : { parameterRefs }) },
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
    readonly parameterRefs?: readonly string[];
  }) => NleCommand,
): NleTransaction {
  return planParameterSourceEdit({
    project,
    target: "operator",
    symbol: host.operator,
    label: `NLE Operator ${host.id}`,
    parameters: host.parameters,
    parameterRefs: host.parameterRefs,
    animations: host.animations,
    resolvedParameters: resolveNleProcess(project, host).parameters,
    group,
    edit,
    replaceHost: replace,
  });
}
