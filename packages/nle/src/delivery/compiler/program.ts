import { assertLocalTemporalDomain, compareExactTemporalValues } from "@hypit/temporal/algebra";
import { assertAudioGraph, audioGraphUses, audioInputs } from "./audio.js";
import { assertIdentity } from "../../index.js";
import { assertAudioOccurrence, assertPictureOccurrence } from "./occurrence.js";
import { assertPictureGraph, pictureGraphUses, pictureInputs } from "./picture.js";
import { assertLocalSpatialDomain } from "./spatial.js";
import type { AudioGraph, CompilationGraph, PictureGraph } from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function sameDomain(left: CompilationGraph["domain"], right: CompilationGraph["domain"]): boolean {
  return left.id === right.id && compareExactTemporalValues(left.duration, right.duration) === 0;
}

function assertCompilationGraph(value: CompilationGraph): void {
  assertIdentity(value.id, "CompilationGraph.id");
  assertLocalTemporalDomain(value.domain);
  assert(value.picture !== undefined || value.audio !== undefined, `Programme ${value.id} has no outputs.`);
  if (value.picture === undefined) {
    assert(value.pictureDomain === undefined, `Audio-only Programme ${value.id} contains an unused Picture domain.`);
  } else {
    assert(value.pictureDomain !== undefined, `Programme ${value.id} Picture has no output spatial domain.`);
    assertLocalSpatialDomain(value.pictureDomain);
    for (const [id, occurrence] of Object.entries(value.picture.occurrences)) {
      assertIdentity(id, "PictureOccurrence id");
      assert(id === occurrence.id, `PictureOccurrence key ${id} does not match identity ${occurrence.id}.`);
      assertPictureOccurrence(occurrence);
      assert(sameDomain(occurrence.placement.parent, value.domain),
        `PictureOccurrence ${id} belongs to parent domain ${occurrence.placement.parent.id}, not ${value.domain.id}.`);
    }
    assertPictureGraph(value.picture, value);
  }
  if (value.audio !== undefined) {
    for (const [id, occurrence] of Object.entries(value.audio.occurrences)) {
      assertIdentity(id, "AudioOccurrence id");
      assert(id === occurrence.id, `AudioOccurrence key ${id} does not match identity ${occurrence.id}.`);
      assertAudioOccurrence(occurrence);
      assert(sameDomain(occurrence.placement.parent, value.domain),
        `AudioOccurrence ${id} belongs to parent domain ${occurrence.placement.parent.id}, not ${value.domain.id}.`);
    }
    assertAudioGraph(value.audio, value);
  }
}

function reachableGraph<Node>(
  graph: { readonly root: string; readonly nodes: Readonly<Record<string, Node>> },
  inputs: (node: Node) => readonly string[],
  label: string,
  extraRoots: readonly string[] = [],
): { readonly root: string; readonly nodes: Readonly<Record<string, Node>> } {
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string): void => {
    assert(!visiting.has(id), `${label} contains a cycle through ${id}.`);
    if (visited.has(id)) return;
    const node = graph.nodes[id];
    assert(node !== undefined, `${label} references missing node ${id}.`);
    visiting.add(id);
    for (const input of inputs(node)) visit(input);
    visiting.delete(id);
    visited.add(id);
  };
  visit(graph.root);
  for (const extra of extraRoots) visit(extra);
  return { root: graph.root, nodes: Object.fromEntries(Object.entries(graph.nodes).filter(([id]) => visited.has(id))) };
}

function sealPictureGraph(graph: PictureGraph, label: string): PictureGraph {
  const pruned = reachableGraph(graph, pictureInputs, label);
  const uses = pictureGraphUses({ ...graph, ...pruned });
  const occurrences = Object.fromEntries(Object.entries(graph.occurrences).filter(([id]) => uses.has(id)));
  return { ...graph, ...pruned, occurrences };
}

function sealAudioGraph(graph: AudioGraph, label: string): AudioGraph {
  const busRoots = Object.values(graph.buses ?? {});
  const pruned = reachableGraph(graph, audioInputs, label, busRoots);
  const uses = audioGraphUses({ ...graph, ...pruned });
  const occurrences = Object.fromEntries(Object.entries(graph.occurrences).filter(([id]) => uses.has(id)));
  return { ...graph, ...pruned, occurrences };
}

export function sealCompilationGraph(value: CompilationGraph, clone = true): CompilationGraph {
  const picture = value.picture === undefined ? undefined : sealPictureGraph(value.picture, `Programme ${value.id} Picture`);
  const audio = value.audio === undefined ? undefined : sealAudioGraph(value.audio, `Programme ${value.id} Audio`);
  const programme: CompilationGraph = {
    ...value,
    ...(picture === undefined ? {} : { picture }),
    ...(audio === undefined ? {} : { audio }),
  };
  assertCompilationGraph(programme);
  return clone ? structuredClone(programme) : programme;
}
