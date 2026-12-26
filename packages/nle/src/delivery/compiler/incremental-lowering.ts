import { sealCompilationGraph } from "./program.js";
import {
  isNlePictureSpace,
  isNlePictureStack,
  nleProjectChanges,
  type NleComposition,
  type NleEffectMask,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePictureTrack,
  type NleProject,
  type NleProjectPath,
} from "../../index.js";
import { lowerPictureItem, type NlePictureItemLoweringContext, type NlePictureItemLoweringResult } from "./lower.js";
import type { NleRenderResolver } from "./resolve.js";
import type { CompilationGraph, PictureNode } from "./types.js";
import { recordCompilationGraphChanges, compilationGraphChanges } from "./graph-changes.js";

export type NleLoweringUnit = {
  readonly composition: NleComposition;
  readonly track: NlePictureTrack;
  readonly item: NlePictureItem;
  readonly context: NlePictureItemLoweringContext;
  readonly value: NlePictureItemLoweringResult;
};

type Location = {
  readonly path: NleProjectPath;
  readonly composition: number;
  readonly trackPath: NleProjectPath;
  readonly item: number;
  readonly inSpace3d: boolean;
};
const same = (a: unknown, b: unknown) => a === b || JSON.stringify(a) === JSON.stringify(b);
const at = (project: NleProject, path: NleProjectPath): unknown => path.reduce<unknown>((value, key) =>
  value !== null && typeof value === "object" ? (value as Record<string, unknown>)[key] : undefined, project);

const pictureInputConnection = (input: NlePictureInput | undefined) =>
  input === undefined
    ? undefined
    : input.source === "signal"
      ? { source: "signal", signal: input.signal }
      : input.source === "composition"
        ? { source: "composition", composition: input.composition }
        : { source: input.source };

const pictureInputsConnection = (inputs: NlePictureInputs | undefined) =>
  inputs === undefined
    ? undefined
    : Object.fromEntries(Object.entries(inputs).map(([port, value]) => [port, pictureInputConnection(value)]));

const maskConnection = (mask: NleEffectMask | undefined) =>
  mask?.kind === "picture" ? pictureInputConnection(mask.input) : undefined;

const hasCompositionPictureInput = (inputs: NlePictureInputs | undefined, mask: NleEffectMask | undefined): boolean => {
  if (mask?.kind === "picture" && mask.input.source === "composition") return true;
  if (inputs !== undefined && Object.values(inputs).some(input => input.source === "composition")) return true;
  return false;
};

const itemHasCompositionPictureInput = (item: NlePictureItem): boolean => {
  if (item.kind === "adjust") {
    if (hasCompositionPictureInput(undefined, item.mask)) return true;
    return item.processes.some(proc => hasCompositionPictureInput(proc.pictureInputs, proc.mask));
  }
  if (item.source === "component" && hasCompositionPictureInput(item.pictureInputs, undefined)) return true;
  return (item.picture.processes ?? []).some(proc => hasCompositionPictureInput(proc.pictureInputs, proc.mask));
};

// Inputs to Picture composition selection and parent wiring. Local rendering reads the complete Item separately.
// Items inside a `<space>` also contribute their surface geometry/opacity/blendMode directly to the enclosing `space-3d` node.
const connection = (item: NlePictureItem, inSpace3d: boolean) => ({
  id: item.id,
  kind: item.kind,
  start: item.start,
  duration: item.duration,
  enabled: item.enabled,
  ...(item.kind === "adjust"
    ? {
        processParameterRefs: item.processes.map(process => process.parameterRefs),
        processPictureInputs: item.processes.map(process => ({
          inputs: pictureInputsConnection(process.pictureInputs),
          mask: maskConnection(process.mask),
        })),
        mask: maskConnection(item.mask),
      }
    : {
        source: item.source,
        parameterRefs: item.source === "component" ? item.parameterRefs : undefined,
        pictureInputs: item.source === "component" ? pictureInputsConnection(item.pictureInputs) : undefined,
        processParameterRefs: item.picture.processes?.map(process => process.parameterRefs),
        processPictureInputs: item.picture.processes?.map(process => ({
          inputs: pictureInputsConnection(process.pictureInputs),
          mask: maskConnection(process.mask),
        })),
        ...(item.source === "composition" ? { composition: item.composition } : {}),
        ...(inSpace3d
          ? {
              frame: item.picture.frame,
              transform: item.picture.transform,
              animations: item.picture.animations,
              opacity: item.picture.opacity,
              blendMode: item.picture.blendMode,
              motionBlur: item.picture.motionBlur,
            }
          : {}),
      }),
});

/** Retained Picture lowering units with reverse dependencies on owner addresses. */
export class NleIncrementalLowering {
  units = new Map<string, NleLoweringUnit>();
  readonly #locations = new Map<string, Location>();
  readonly #dependents = new Map<string, Set<string>>();
  readonly #fullRecompileParameterRecords = new Set<string>();
  readonly #graphs = new Map<string, CompilationGraph>();
  readonly #parents = new Map<string, { graph: string; node: string }[]>();

  constructor(readonly snapshot: NleProject, readonly graph: CompilationGraph, previous?: NleIncrementalLowering,
    replacements?: ReadonlyMap<string, CompilationGraph>) {
    if (previous !== undefined) {
      this.#locations = previous.#locations;
      this.#dependents = previous.#dependents;
      this.#fullRecompileParameterRecords = previous.#fullRecompileParameterRecords;
      this.#parents = previous.#parents;
      this.#graphs = new Map(previous.#graphs);
      for (const [id, value] of replacements ?? []) this.#graphs.set(id, value);
      return;
    }
    const markFullRecompileParamRefs = (refs: readonly string[] | undefined) => {
      for (const reference of refs ?? []) {
        const index = snapshot.parameterRecords?.findIndex(value => value.id === reference) ?? -1;
        if (index >= 0) this.#fullRecompileParameterRecords.add(JSON.stringify(["parameterRecords", String(index)]));
      }
    };
    snapshot.compositions.forEach((composition, c) => {
      const walkLayers = (layers: readonly NlePictureLayer[], prefix: NleProjectPath, inSpace3d: boolean) => {
        layers.forEach((layer, idx) => {
          const layerPath = [...prefix, String(idx)];
          if (isNlePictureStack(layer)) {
            if (layer.isolate) {
              for (const process of layer.processes ?? []) markFullRecompileParamRefs(process.parameterRefs);
            }
            walkLayers(layer.tracks, [...layerPath, "tracks"], inSpace3d);
          } else if (isNlePictureSpace(layer)) {
            walkLayers(layer.tracks, [...layerPath, "tracks"], true);
          } else {
            layer.items.forEach((item, i) => {
              this.#locations.set(item.id, {
                path: [...layerPath, "items", String(i)],
                composition: c,
                trackPath: layerPath,
                item: i,
                inSpace3d,
              });
            });
          }
        });
      };
      walkLayers(composition.picture.tracks, ["compositions", String(c), "picture", "tracks"], false);
      for (const transition of composition.picture.transitions) {
        markFullRecompileParamRefs(transition.parameterRefs);
      }
      for (const signalTrack of composition.picture.signals ?? []) {
        for (const item of signalTrack.items) {
          if (item.source === "component") markFullRecompileParamRefs(item.parameterRefs);
          for (const process of item.picture.processes ?? []) markFullRecompileParamRefs(process.parameterRefs);
        }
      }
    });
    const visit = (value: CompilationGraph) => {
      if (this.#graphs.has(value.id)) return;
      this.#graphs.set(value.id, value);
      for (const [id, node] of Object.entries(value.picture?.nodes ?? {})) if (node.kind === "composition") {
        const parents = this.#parents.get(node.child.id) ?? [];
        parents.push({ graph: value.id, node: id });
        this.#parents.set(node.child.id, parents);
        visit(node.child);
      }
    };
    visit(graph);
  }

  install(units: ReadonlyMap<string, NleLoweringUnit>): void {
    for (const [id, unit] of units) {
      this.units.set(id, unit);
      const location = this.#locations.get(id);
      if (location === undefined) continue;
      const dependencies = [location.path];
      const refs: string[] = [];
      if (unit.item.kind === "adjust") {
        for (const process of unit.item.processes) refs.push(...(process.parameterRefs ?? []));
      } else {
        if (unit.item.source === "component") refs.push(...(unit.item.parameterRefs ?? []));
        for (const process of unit.item.picture.processes ?? []) {
          refs.push(...(process.parameterRefs ?? []));
        }
      }
      for (const reference of refs) {
        const index = this.snapshot.parameterRecords?.findIndex(value => value.id === reference) ?? -1;
        if (index >= 0) dependencies.push(["parameterRecords", String(index)]);
      }
      for (const path of dependencies) {
        const key = JSON.stringify(path), dependents = this.#dependents.get(key) ?? new Set<string>();
        dependents.add(id);
        this.#dependents.set(key, dependents);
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
      // Audio-only edits never affect Picture compilation.
      if (path.length >= 4 && path[0] === "compositions" && path[2] === "audio") continue;
      const key = JSON.stringify(path);
      if (this.#fullRecompileParameterRecords.has(key)) return undefined;
      if (path[0] === "compositions" && path[2] === "picture" && (path[3] === "signals" || path[3] === "rigs")) return undefined;
      const dependents = this.#dependents.get(key);
      const isPictureTrackItemPath = path.length >= 7
        && path[0] === "compositions"
        && path[2] === "picture"
        && path[3] === "tracks"
        && path.at(-2) === "items"
        && path.at(-3) !== "camera";
      if (isPictureTrackItemPath) {
        const beforeItem = before as NlePictureItem | undefined;
        const afterItem = after as NlePictureItem | undefined;
        if (beforeItem === undefined || afterItem === undefined) return undefined;
        const inSpace3d = this.#locations.get(beforeItem.id)?.inSpace3d === true;
        if (!same(connection(beforeItem, inSpace3d), connection(afterItem, inSpace3d))) return undefined;
      } else if (path[0] === "compositions" && path[2] === "picture" && path[3] === "tracks") {
        // Container-level edits (stack/space transform, opacity, processes, camera shots) require full re-lower.
        return undefined;
      }
      if (dependents === undefined) {
        if (isPictureTrackItemPath || (path.length === 2 && path[0] === "parameterRecords")) continue;
        return undefined;
      }
      for (const id of dependents) affected.add(id);
    }
    return [...affected];
  }

  input(next: NleProject, id: string) {
    const location = this.#locations.get(id)!;
    const composition = next.compositions[location.composition]!;
    const track = at(next, location.trackPath) as NlePictureTrack;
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
          previous: prior.previous,
          nodes: new Set([...prior.nodes, ...delta.nodes]),
          occurrences: new Set([...prior.occurrences, ...delta.occurrences]),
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
      if ((item.kind === "present" && item.source === "composition") || itemHasCompositionPictureInput(item)) return undefined;
      const value = lowerPictureItem(next, composition, track, item, host, new Map(), prior.context);
      const closed = item.kind === "present" && value.itemPictureRoots.has(id) ? sealCompilationGraph({
        id: `${next.id}:${composition.id}:${id}`,
        domain: prior.context.domain,
        pictureDomain: prior.context.pictureDomain,
        picture: { root: value.itemPictureRoots.get(id)!, nodes: value.pictureNodes, occurrences: value.occurrences },
      }, false) : undefined;
      if (!same([...prior.value.itemPictureRoots], [...value.itemPictureRoots])
        || !same([...prior.value.movingRoom], [...value.movingRoom])) return undefined;
      units.set(id, { ...prior, composition, track, item, value });
      patch(`${next.id}:${composition.id}`, graph => {
        const nextNodes = closed?.picture?.nodes ?? value.pictureNodes;
        const nextOccurrences = closed?.picture?.occurrences ?? value.occurrences;
        const nodes = new Set([...new Set([...Object.keys(prior.value.pictureNodes), ...Object.keys(nextNodes)])]
          .filter(key => !same(graph.picture?.nodes[key], nextNodes[key])));
        const occurrences = new Set([...new Set([...Object.keys(prior.value.occurrences), ...Object.keys(nextOccurrences)])]
          .filter(key => !same(graph.picture?.occurrences[key], nextOccurrences[key])));
        const placementsChanged = !same([...prior.value.placements], [...value.placements]);
        if (!nodes.size && !occurrences.size && !placementsChanged) return graph;
        const pictureNodes = { ...graph.picture!.nodes };
        const reads = { ...graph.picture!.occurrences };
        for (const key of nodes) { const entry = nextNodes[key]; if (entry === undefined) delete pictureNodes[key]; else pictureNodes[key] = entry; }
        for (const key of occurrences) { const entry = nextOccurrences[key]; if (entry === undefined) delete reads[key]; else reads[key] = entry; }
        let placements = graph.picture!.placements;
        if (placementsChanged) {
          const nextPlacements = { ...placements };
          for (const key of prior.value.placements.keys()) delete nextPlacements[key];
          for (const [key, placement] of value.placements) nextPlacements[key] = placement;
          placements = nextPlacements;
        }
        const updated = {
          ...graph,
          picture: {
            ...graph.picture!,
            nodes: pictureNodes,
            occurrences: reads,
            ...(placements === undefined ? {} : { placements }),
          },
        };
        recordCompilationGraphChanges(updated, { previous: graph, nodes, occurrences, ...(placementsChanged ? { placements: true } : {}) });
        return updated;
      });
    }
    const result = new NleIncrementalLowering(next, replacements.get(this.graph.id) ?? this.graph, this, replacements);
    result.units = units;
    return result;
  }
}
