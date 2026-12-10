import { sealAudioProgram, type AudioProgram } from "@hypit/picture-program/audio";
import { audioInputs } from "./audio.js";
import type { AudioGraph, CompilationGraph } from "./types.js";

function reachableNodeIds(graph: AudioGraph, root: string): Set<string> {
  const reachable = new Set<string>();
  const visit = (id: string): void => {
    if (reachable.has(id)) return;
    const node = graph.nodes[id];
    if (node === undefined) throw new Error(`Audio compilation references missing node ${id}.`);
    reachable.add(id);
    for (const inputId of audioInputs(node)) visit(inputId);
  };
  visit(root);
  return reachable;
}

export function compileAudio(input: {
  readonly program: CompilationGraph;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
  /** Optional Composition Audio Bus identity to compile as root instead of the default "master" mix. */
  readonly bus?: string;
}): AudioProgram {
  // One closed Audio Program per Composition (keyed by graph + selected root node).
  const compiled = new Map<string, AudioProgram>();
  const graphIds = new Map<CompilationGraph, number>();
  const graphKey = (program: CompilationGraph, root: string): string => {
    let serial = graphIds.get(program);
    if (serial === undefined) {
      serial = graphIds.size;
      graphIds.set(program, serial);
    }
    return `${serial}:${root}`;
  };
  const close = (program: CompilationGraph, bus?: string): AudioProgram => {
    const graph = program.audio;
    if (graph === undefined) throw new Error("Audio compilation requires Audio output.");
    const root = bus === undefined ? graph.root : graph.buses?.[bus];
    if (root === undefined) {
      const available = Object.keys(graph.buses ?? {});
      throw new Error(`Audio compilation has no Bus "${bus}". Available buses: ${available.join(", ") || "none"}.`);
    }
    const key = graphKey(program, root);
    const cached = compiled.get(key);
    if (cached !== undefined) return cached;
    const reachable = reachableNodeIds(graph, root);
    const nodes: AudioProgram["nodes"] = Object.fromEntries([...reachable].map(id => {
      const node = graph.nodes[id]!;
      if (node.kind === "silence") return [id, { kind: "silence", id }];
      if (node.kind === "composition") return [id, { kind: "composition", id, program: close(node.child),
        targetStart: node.start, mapping: node.mapping, ...(node.boundaries === undefined ? {} : { boundaries: node.boundaries }) }];
      if (node.kind === "restrict") return [id, { kind: "restrict", id, input: node.input, range: structuredClone(node.range) }];
      if (node.kind === "mix") return [id, { kind: "mix", id, inputs: [...node.inputs] }];
      if (node.kind === "automation") {
        return [id, {
          kind: "automation",
          id,
          input: node.input,
          ...(node.gain === undefined ? {} : { gain: structuredClone(node.gain) }),
          ...(node.pan === undefined ? {} : { pan: structuredClone(node.pan) }),
        }];
      }
      if (node.kind === "use") {
        const occurrence = program.occurrences[node.occurrence]!;
        const content = occurrence.content;
        if (content.kind !== "media" || occurrence.audio === undefined) throw new Error(`Audio use ${id} requires Media.`);
        return [id, { kind: "media", id, media: content.media, targetStart: occurrence.placement.start,
          targetRange: occurrence.placement.active, mapping: occurrence.audio }];
      }
      return [id, { kind: "process", id, inputs: { ...node.inputs },
        program: { filter: node.filter, controls: node.controlMappings } }];
    }));
    const result = { domain: program.domain, sampleRate: input.sampleRate, channels: input.channels, nodes, root };
    compiled.set(key, result);
    return result;
  };
  return sealAudioProgram(close(input.program, input.bus));
}
