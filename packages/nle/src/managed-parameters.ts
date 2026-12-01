import { assertIdentity, assertImplementationBinding, type PackageSymbol } from "./implementation.js";
import type { NleCommand, NleTransaction } from "./transaction.js";
import type { NleComponentItem, NleParameterGroup, NleParameterRecord, NleProject } from "./types.js";

export type NleParameterSourceEdit =
  | { readonly kind: "select"; readonly record: string | null }
  | { readonly kind: "create"; readonly name: string }
  | { readonly kind: "rename"; readonly record: string; readonly name: string }
  | { readonly kind: "remove"; readonly record: string };

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

export function sameComponent(left: PackageSymbol, right: PackageSymbol): boolean {
  return left.package === right.package && left.symbol === right.symbol;
}

export function parameterRecordOptions(project: NleProject, component: PackageSymbol, group: string) {
  return (project.parameterRecords ?? []).filter(record => record.group === group && sameComponent(record.component, component));
}

export function parameterRecordUseCounts(project: NleProject): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const composition of project.compositions) for (const track of composition.tracks) for (const item of track.items) {
    if (item.kind !== "present" || item.source !== "component") continue;
    for (const id of item.parameterRefs ?? []) counts.set(id, (counts.get(id) ?? 0) + 1);
  }
  return counts;
}

function itemRecords(index: ReadonlyMap<string, NleParameterRecord>, item: NleComponentItem) {
  return (item.parameterRefs ?? []).map(id => {
    const record = index.get(id);
    assert(record !== undefined && sameComponent(record.component, item.component),
      `NLE Item ${item.id} requires parameter record ${id} for ${item.component.package}#${item.component.symbol}.`);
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
      && Object.keys(record).every(key => ["id", "name", "component", "group", "parameters"].includes(key)),
    "NLE parameter record has invalid fields.");
    assert(typeof record.id === "string" && typeof record.group === "string", "NLE parameter record requires id and group.");
    assertIdentity(record.id, "NLE parameter record id");
    assertIdentity(record.group, `NLE parameter record ${record.id} group`);
    assert(typeof record.name === "string" && record.name.trim() === record.name && record.name !== "",
      `NLE parameter record ${record.id} requires a name.`);
    assertImplementationBinding({ implementation: record.component, parameters: record.parameters }, `NLE parameter record ${record.id}`);
    assert(Object.keys(record.component).length === 2 && Object.keys(record.parameters).length > 0,
      `NLE parameter record ${record.id} requires a component symbol and nonempty parameters.`);
    const name = JSON.stringify([record.component.package, record.component.symbol, record.group, record.name]);
    assert(!index.has(record.id) && !names.has(name), `NLE parameter record ${record.id} repeats an id or name in its group.`);
    index.set(record.id, record);
    names.add(name);
  }
  for (const composition of project.compositions) for (const track of composition.tracks) for (const item of track.items) {
    if (item.kind !== "present" || item.source !== "component" || item.parameterRefs === undefined) continue;
    const occupied = new Set(Object.keys(item.parameters));
    const groups = new Set<string>();
    for (const record of itemRecords(index, item)) {
      assert(!groups.has(record.group), `NLE Item ${item.id} has multiple parameter sources for ${record.group}.`);
      groups.add(record.group);
      for (const key of Object.keys(record.parameters)) {
        assert(!occupied.has(key), `NLE Item ${item.id} has multiple parameter sources for ${key}.`);
        occupied.add(key);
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

function selectKeys(parameters: NleComponentItem["parameters"], keys: readonly string[]) {
  return Object.fromEntries(keys.map(key => {
    assert(Object.hasOwn(parameters, key), `NLE component parameters require ${key}.`);
    return [key, parameters[key]];
  }));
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

export function planNleComponentParameters(project: NleProject, item: NleComponentItem,
  parameters: NleComponentItem["parameters"]): NleTransaction {
  const commands: NleCommand[] = [];
  const local = { ...parameters };
  if (item.parameterRefs !== undefined) for (const record of itemRecords(recordIndex(project), item)) {
    const keys = Object.keys(record.parameters);
    const selected = selectKeys(parameters, keys);
    if (!sameValue(selected, record.parameters)) {
      commands.push({ kind: "parameter-record.update", id: record.id, parameters: selected });
    }
    for (const key of keys) delete local[key];
  }
  if (!sameValue(local, item.parameters)) commands.push({ kind: "item.replace", item: { ...item, parameters: local } });
  return { commands };
}

export function planNleParameterSource(project: NleProject, item: NleComponentItem, group: NleParameterGroup,
  edit: NleParameterSourceEdit): NleTransaction {
  const choices = parameterRecordOptions(project, item.component, group.id);
  if (edit.kind === "rename" || edit.kind === "remove") {
    const record = choices.find(record => record.id === edit.record);
    assert(record !== undefined, `Unknown NLE parameter record ${edit.record} for ${group.id}.`);
    if (edit.kind === "remove") return { commands: [{ kind: "parameter-record.remove", id: record.id }] };
    const name = edit.name.trim();
    if (record.name === name) return { commands: [] };
    assert(name !== "" && !choices.some(record => record.name === name), `NLE parameter record name ${JSON.stringify(name)} is empty or already used.`);
    return { commands: [{ kind: "parameter-record.rename", id: record.id, name }] };
  }
  const current = choices.find(record => item.parameterRefs?.includes(record.id));
  const commands: NleCommand[] = [];
  const values = selectKeys(resolveNleComponentItem(project, item).parameters, group.keys);
  let target: string | null;
  if (edit.kind === "create") {
    const name = edit.name.trim();
    assert(name !== "" && !choices.some(record => record.name === name), `NLE parameter record name ${JSON.stringify(name)} is empty or already used.`);
    target = `parameter-${crypto.randomUUID()}`;
    commands.push({ kind: "parameter-record.add", record: {
      id: target, name, component: item.component, group: group.id, parameters: values,
    } });
  } else {
    target = edit.record;
    assert(target === null || choices.some(record => record.id === target), `Unknown NLE parameter record ${target} for ${group.id}.`);
    if (target === (current?.id ?? null)) return { commands };
  }
  const { parameterRefs, ...occurrence } = item;
  const refs = (parameterRefs ?? []).filter(id => id !== current?.id);
  const parameters = { ...item.parameters, ...values };
  if (target !== null) {
    for (const key of group.keys) delete parameters[key];
    refs.push(target);
  }
  commands.push({ kind: "item.replace", item: {
    ...occurrence, parameters, ...(refs.length === 0 ? {} : { parameterRefs: refs }),
  } });
  return { commands };
}
