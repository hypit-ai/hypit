import {
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  type LocalTemporalDomain,
  type TemporalRange,
} from "@hypit/temporal/algebra";
import { assertIdentity } from "../../index.js";
import type { AudioGraph, AudioNode, CompilationGraph } from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertRange(value: TemporalRange, domain: LocalTemporalDomain, label: string): void {
  assertExactTemporalValue(value.start, `${label}.start`);
  assertExactTemporalValue(value.end, `${label}.end`);
  assert(compareExactTemporalValues(value.start, value.end) < 0, `${label} must be non-empty.`);
  assert(compareExactTemporalValues(value.start, exactTemporalZero()) >= 0
    && compareExactTemporalValues(value.end, domain.duration) <= 0,
  `${label} lies outside Programme domain ${domain.id}.`);
}

export function audioInputs(node: AudioNode): readonly string[] {
  switch (node.kind) {
    case "silence": case "use": case "composition": return [];
    case "restrict": case "automation": return [node.input];
    case "mix": return node.inputs;
    case "apply": return Object.values(node.inputs);
  }
}

function assertNode(id: string, node: AudioNode, value: AudioGraph, program: CompilationGraph): void {
  assertIdentity(id, "Audio node id");
  switch (node.kind) {
    case "silence": return;
    case "composition":
      assert(node.child.audio !== undefined, `Audio ${id} requires Composition Audio output.`);
      return;
    case "use": {
      const occurrence = value.occurrences[node.occurrence];
      assert(occurrence !== undefined, `Audio use ${id} requires an AudioOccurrence ${node.occurrence}.`);
      return;
    }
    case "restrict": assertRange(node.range, program.domain, `Audio restrict ${id}`); return;
    case "automation": return;
    case "mix": assert(node.inputs.length > 0, `Audio mix ${id} has no inputs.`); return;
    case "apply": assert(Object.keys(node.inputs).length > 0, `Audio apply ${id} has no inputs.`); return;
  }
}

export function assertAudioGraph(value: AudioGraph, program: CompilationGraph): void {
  assertIdentity(value.root, "AudioGraph.root");
  assert(value.nodes[value.root] !== undefined, `Programme ${program.id} has no Audio root node ${value.root}.`);
  for (const [bus, nodeId] of Object.entries(value.buses ?? {})) {
    assertIdentity(bus, "AudioGraph bus id");
    assert(value.nodes[nodeId] !== undefined, `Programme ${program.id} has no Audio node ${nodeId} for Bus ${bus}.`);
  }
  const entries = Object.entries(value.nodes);
  assert(entries.length > 0, `Programme ${program.id} has no Audio nodes.`);
  for (const [id, node] of entries) assertNode(id, node, value, program);
}

export function audioGraphUses(value: AudioGraph): Set<string> {
  return new Set(Object.values(value.nodes).flatMap(node => node.kind === "use" ? [node.occurrence] : []));
}
