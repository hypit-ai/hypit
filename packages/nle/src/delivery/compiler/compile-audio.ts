import { sealAudioProgram, type AudioProgram } from "@hypit/picture-program/audio";
import type { CompilationGraph } from "./types.js";

export function compileAudio(input: {
  readonly program: CompilationGraph;
  readonly sampleRate: number;
  readonly channels: 1 | 2;
}): AudioProgram {
  // One closed Audio Program per (Composition, read root): the delivered mix or one nested Bus stem.
  const compiled = new Map<CompilationGraph, Map<string, AudioProgram>>();
  const close = (program: CompilationGraph, read?: string): AudioProgram => {
    const graph = program.audio;
    if (graph === undefined) throw new Error("Audio compilation requires Audio output.");
    const root = read ?? graph.root;
    const cached = compiled.get(program)?.get(root);
    if (cached !== undefined) return cached;
    const nodes: AudioProgram["nodes"] = Object.fromEntries(Object.entries(graph.nodes).map(([id, node]) => {
      if (node.kind === "silence") return [id, { kind: "silence", id }];
      if (node.kind === "composition") return [id, { kind: "composition", id, program: close(node.child, node.child.audio!.stems[node.stem]),
        targetStart: node.start, mapping: node.mapping, ...(node.boundaries === undefined ? {} : { boundaries: node.boundaries }) }];
      if (node.kind === "restrict") return [id, { kind: "restrict", id, input: node.input, range: structuredClone(node.range) }];
      if (node.kind === "mix") return [id, { kind: "mix", id, inputs: [...node.inputs] }];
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
    compiled.set(program, (compiled.get(program) ?? new Map()).set(root, result));
    return result;
  };
  return sealAudioProgram(close(input.program));
}
