import { sealCompilationGraph } from "./program.js";
import { nleProjectChanges, type NleProject, type NleProjectPath, type NleItem, type NleComposition, type NleTrack } from "../../index.js";
import { lowerItem, type RecordItemLowering } from "./lower.js";
import type { NleRenderResolver } from "./resolve.js";
import type { CompilationGraph, PictureNode } from "./types.js";
import { recordCompilationGraphChanges, compilationGraphChanges } from "./graph-changes.js";

export type NleLoweringUnit = { readonly composition: NleComposition; readonly track: NleTrack; readonly item: Extract<NleItem, { kind: "present" | "adjust" }>;
  readonly context: Parameters<RecordItemLowering>[3]; readonly value: ReturnType<typeof lowerItem> };
type Location = { readonly path: NleProjectPath; readonly composition: number; readonly track: number; readonly item: number };
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const at = (project: NleProject, path: NleProjectPath): unknown => path.reduce<unknown>((value, key) =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined, project);
// Inputs to composition selection and parent wiring. Local rendering reads the complete Item separately.
const connection = (item: NleItem) => ({ id: item.id, kind: item.kind, start: item.start, duration: item.duration,
  enabled: item.enabled,
  ...(item.kind === "adjust" ? { parameterRefs: item.parameterRefs }
    : item.kind !== "present" ? {} : { picture: item.picture !== undefined,
      audio: item.audio !== undefined, source: item.source,
      parameterRefs: item.source === "component" ? item.parameterRefs : undefined,
      pictureProcessParameterRefs: item.picture?.processes?.map(process => process.parameterRefs),
      audioProcessParameterRefs: item.audio?.processes?.map(process => process.parameterRefs),
      ...(item.source === "composition" ? { composition: item.composition } : {}) }) });

/** Retained lowering units with reverse dependencies on owner addresses. No component-specific rules. */
export class NleIncrementalLowering {
  units = new Map<string, NleLoweringUnit>();
  readonly #locations = new Map<string, Location>();
  readonly #dependents = new Map<string, Set<string>>();
  readonly #transitionParameterRecords = new Set<string>();
  readonly #graphs = new Map<string, CompilationGraph>();
  readonly #parents = new Map<string, { graph: string; node: string }[]>();
  constructor(readonly snapshot: NleProject, readonly graph: CompilationGraph, previous?: NleIncrementalLowering,
    replacements?: ReadonlyMap<string, CompilationGraph>) {
    if (previous !== undefined) {
      this.#locations = previous.#locations; this.#dependents = previous.#dependents;
      this.#transitionParameterRecords = previous.#transitionParameterRecords; this.#parents = previous.#parents;
      this.#graphs = new Map(previous.#graphs);
      for (const [id, value] of replacements ?? []) this.#graphs.set(id, value);
      return;
    }
    snapshot.compositions.forEach((composition, c) => {
      composition.tracks.forEach((track, t) => track.items.forEach((item, i) => {
        this.#locations.set(item.id, { path: ["compositions", String(c), "tracks", String(t), "items", String(i)], composition: c, track: t, item: i });
      }));
      for (const transition of composition.transitions) {
        for (const reference of transition.parameterRefs ?? []) {
          const index = snapshot.parameterRecords?.findIndex(value => value.id === reference) ?? -1;
          if (index >= 0) this.#transitionParameterRecords.add(JSON.stringify(["parameterRecords", String(index)]));
        }
      }
    });
    const visit = (value: CompilationGraph) => {
      if (this.#graphs.has(value.id)) return;
      this.#graphs.set(value.id, value);
      for (const [id, node] of Object.entries(value.picture?.nodes ?? {})) if (node.kind === "composition") {
        const parents = this.#parents.get(node.child.id) ?? [];
        parents.push({ graph: value.id, node: id }); this.#parents.set(node.child.id, parents);
        visit(node.child);
      }
    };
    visit(graph);
  }
  install(units: ReadonlyMap<string, NleLoweringUnit>): void {
    for (const [id, unit] of units) {
      this.units.set(id, unit);
      const dependencies = [this.#locations.get(id)!.path];
      const refs: string[] = [];
      if (unit.item.kind === "adjust") refs.push(...(unit.item.parameterRefs ?? []));
      else {
        if (unit.item.source === "component") refs.push(...(unit.item.parameterRefs ?? []));
        for (const process of [...(unit.item.picture?.processes ?? []), ...(unit.item.audio?.processes ?? [])]) {
          refs.push(...(process.parameterRefs ?? []));
        }
      }
      for (const reference of refs) {
        const index = this.snapshot.parameterRecords?.findIndex(value => value.id === reference) ?? -1;
        if (index >= 0) dependencies.push(["parameterRecords", String(index)]);
      }
      for (const path of dependencies) {
        const key = JSON.stringify(path), dependents = this.#dependents.get(key) ?? new Set<string>();
        dependents.add(id); this.#dependents.set(key, dependents);
      }
    }
  }
  affected(next: NleProject): readonly string[] | undefined {
    const paths = nleProjectChanges(this.snapshot, next);
    if (paths === undefined) return undefined;
    const affected = new Set<string>();
    for (const path of paths) {
      const before = at(this.snapshot, path), after = at(next, path);
      if (same(before, after)) continue;
      const key = JSON.stringify(path);
      if (this.#transitionParameterRecords.has(key)) return undefined;
      const dependents = this.#dependents.get(key);
      if (path[0] === "compositions" && !same(connection(before as NleItem), connection(after as NleItem))) return undefined;
      if (dependents === undefined) {
        if (path.length === 6 && path[0] === "compositions" && path[4] === "items"
          || path.length === 2 && path[0] === "parameterRecords") continue;
        return undefined;
      }
      for (const id of dependents) affected.add(id);
    }
    return [...affected];
  }
  input(next: NleProject, id: string) {
    const location = this.#locations.get(id)!;
    const composition = next.compositions[location.composition]!;
    const track = composition.tracks[location.track]!;
    return { composition, track, item: track.items[location.item]! };
  }
  update(next: NleProject, affected: readonly string[], host: NleRenderResolver): NleIncrementalLowering | undefined {
    const units = new Map(this.units);
    const replacements = new Map<string, CompilationGraph>();
    const patch = (id: string, operation: (graph: CompilationGraph) => CompilationGraph) => {
      const before = replacements.get(id) ?? this.#graphs.get(id)!;
      const after = operation(before);
      if (after === before) return;
      if (replacements.has(id)) {
        const prior = compilationGraphChanges(before), delta = compilationGraphChanges(after);
        if (prior !== undefined && delta !== undefined) recordCompilationGraphChanges(after, {
          previous: prior.previous, nodes: new Set([...prior.nodes, ...delta.nodes]), occurrences: new Set([...prior.occurrences, ...delta.occurrences]),
          ...(prior.placements || delta.placements ? { placements: true } : {}),
        });
      }
      replacements.set(id, after);
      for (const parent of this.#parents.get(id) ?? []) patch(parent.graph, graph => {
        const node = graph.picture!.nodes[parent.node]! as Extract<PictureNode, { kind: "composition" }>;
        const updated = { ...graph, picture: { ...graph.picture!, nodes: { ...graph.picture!.nodes, [parent.node]: { ...node, child: after } } } };
        recordCompilationGraphChanges(updated, { previous: graph, nodes: new Set([parent.node]), occurrences: new Set() });
        return updated;
      });
    };
    for (const id of affected) {
      const prior = units.get(id)!;
      const { composition, track, item } = this.input(next, id);
      if (item.kind === "present" && item.source === "composition") return undefined;
      const value = lowerItem(next, composition, track, item, host, new Map(), prior.context);
      const closed = item.kind === "present" && value.itemPictureRoots.has(id) ? sealCompilationGraph({
        id: `${next.id}:${composition.id}:${id}`, domain: prior.context.domain, pictureDomain: prior.context.pictureDomain,
        occurrences: value.occurrences, picture: { root: value.itemPictureRoots.get(id)!, nodes: value.pictureNodes },
      }, false) : undefined;
      if (!same([...prior.value.itemPictureRoots], [...value.itemPictureRoots])
        || !same([...prior.value.itemAudioRoots], [...value.itemAudioRoots])
        || !same([...prior.value.movingRoom], [...value.movingRoom])) return undefined;
      units.set(id, { ...prior, composition, track, item, value });
      patch(`${next.id}:${composition.id}`, graph => {
        const nextNodes = closed?.picture?.nodes ?? value.pictureNodes;
        const nextOccurrences = closed?.occurrences ?? value.occurrences;
        const nodes = new Set([...new Set([...Object.keys(prior.value.pictureNodes), ...Object.keys(nextNodes)])]
          .filter(key => !same(graph.picture?.nodes[key], nextNodes[key])));
        const occurrences = new Set([...new Set([...Object.keys(prior.value.occurrences), ...Object.keys(nextOccurrences)])]
          .filter(key => !same(graph.occurrences[key], nextOccurrences[key])));
        const placementsChanged = !same([...prior.value.placements], [...value.placements]);
        if (!nodes.size && !occurrences.size && !placementsChanged) return graph;
        const pictureNodes = { ...graph.picture!.nodes }, reads = { ...graph.occurrences };
        for (const key of nodes) { const value = nextNodes[key]; if (value === undefined) delete pictureNodes[key]; else pictureNodes[key] = value; }
        for (const key of occurrences) { const value = nextOccurrences[key]; if (value === undefined) delete reads[key]; else reads[key] = value; }
        let placements = graph.picture!.placements;
        if (placementsChanged) {
          const next = { ...placements };
          for (const key of prior.value.placements.keys()) delete next[key];
          for (const [key, placement] of value.placements) next[key] = placement;
          placements = next;
        }
        const updated = { ...graph, occurrences: reads, picture: { ...graph.picture!, nodes: pictureNodes,
          ...(placements === undefined ? {} : { placements }) } };
        recordCompilationGraphChanges(updated, { previous: graph, nodes, occurrences, ...(placementsChanged ? { placements: true } : {}) });
        return updated;
      });
    }
    const result = new NleIncrementalLowering(next, replacements.get(this.graph.id) ?? this.graph, this, replacements);
    result.units = units;
    return result;
  }
}
