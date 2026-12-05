import { addExactTemporalValues, assertExactTemporalValue, assertTemporalMap, compareExactTemporalValues, exactTemporalZero,
  isAffineTemporalMapPiece } from "@hypit/temporal/algebra";
import type { AudioProgram, AudioProgramNode } from "./types.js";

function nodeInputs(node: AudioProgramNode): readonly string[] {
  switch (node.kind) {
    case "silence": case "media": case "composition": return [];
    case "restrict": return [node.input];
    case "mix": return node.inputs;
    case "process": return Object.values(node.inputs);
  }
}

export function assertAudioProgram(value: AudioProgram): void {
  const visiting = new Set<AudioProgram>(), visited = new Set<AudioProgram>();
  const assertProgram = (program: AudioProgram) => {
    if (visited.has(program)) return;
    if (visiting.has(program)) throw new Error("Audio Program contains a Composition cycle.");
    if (program === null || typeof program !== "object" || Array.isArray(program)) throw new Error("Audio Program must be an object.");
    if (!Number.isSafeInteger(program.sampleRate) || program.sampleRate <= 0 || ![1, 2].includes(program.channels)) {
      throw new Error("Audio Program output sampling is invalid.");
    }
    if (program.nodes[program.root] === undefined) throw new Error(`Audio Program has no root ${program.root}.`);
    visiting.add(program);
    const activeNodes = new Set<string>(), checkedNodes = new Set<string>();
    const visitNode = (id: string) => {
      if (checkedNodes.has(id)) return;
      if (activeNodes.has(id)) throw new Error(`Audio Program contains a cycle at node ${id}.`);
      const node = program.nodes[id];
      if (node === undefined) throw new Error(`Audio Program references missing node ${id}.`);
      activeNodes.add(id);
      for (const inputId of nodeInputs(node)) visitNode(inputId);
      activeNodes.delete(id);
      checkedNodes.add(id);
    };
    visitNode(program.root);
    for (const [id, node] of Object.entries(program.nodes)) {
      if (node.kind === "silence") continue;
      if (node.kind === "media") {
        assertTemporalMap(node.mapping);
        assertExactTemporalValue(node.targetStart, `Audio Program Media ${id} targetStart`);
        assertExactTemporalValue(node.targetRange.start, `Audio Program Media ${id} targetRange.start`);
        assertExactTemporalValue(node.targetRange.end, `Audio Program Media ${id} targetRange.end`);
        if (compareExactTemporalValues(node.targetRange.start, node.targetRange.end) >= 0) {
          throw new Error(`Audio Program Media ${id} targetRange must be non-empty.`);
        }
        continue;
      }
      if (node.kind === "restrict") {
        assertExactTemporalValue(node.range.start, `Audio Program Restrict ${id} start`);
        assertExactTemporalValue(node.range.end, `Audio Program Restrict ${id} end`);
        if (compareExactTemporalValues(node.range.start, node.range.end) >= 0) {
          throw new Error(`Audio Program Restrict ${id} range must be non-empty.`);
        }
        continue;
      }
      if (node.kind === "mix") {
        if (node.inputs.length === 0) throw new Error(`Audio Program Mix ${id} requires at least one input.`);
        continue;
      }
      if (node.kind === "process") {
        if (Object.keys(node.inputs).length === 0) throw new Error(`Audio Program Process ${id} requires at least one input.`);
        if (typeof node.program.filter !== "string" || node.program.filter.trim().length === 0) {
          throw new Error(`Audio Program Process ${id} requires a non-empty filter.`);
        }
        for (const map of Object.values(node.program.controls)) assertTemporalMap(map);
        continue;
      }
      assertProgram(node.program);
      const [window, basis] = node.mapping.stages;
      const piece = window?.pieces[0];
      assertTemporalMap(node.mapping);
      if (node.mapping.stages.length !== 2 || basis === undefined || window === undefined || window.pieces.length !== 1
        || piece === undefined || !isAffineTemporalMapPiece(piece) || piece.wrap !== undefined
        || piece.rate.numerator !== piece.rate.denominator || compareExactTemporalValues(piece.target.start, exactTemporalZero()) !== 0
        || compareExactTemporalValues(piece.target.end, window.target.duration) !== 0
        || compareExactTemporalValues(node.targetStart, exactTemporalZero()) < 0
        || compareExactTemporalValues(addExactTemporalValues(node.targetStart, window.target.duration), program.domain.duration) > 0
        || compareExactTemporalValues(basis.source.duration, node.program.domain.duration) < 0
        || node.program.sampleRate !== program.sampleRate || node.program.channels !== program.channels) {
        throw new Error(`Audio Program Composition ${node.id} has an invalid read window or output sampling.`);
      }
      let previous = exactTemporalZero();
      for (const at of node.boundaries ?? []) {
        assertExactTemporalValue(at, `Audio Program Composition ${node.id} read boundary`);
        if (compareExactTemporalValues(previous, at) >= 0 || compareExactTemporalValues(at, basis.target.duration) >= 0
          || !basis.pieces.some(candidate => compareExactTemporalValues(candidate.target.start, at) === 0)
          || !basis.pieces.some(candidate => compareExactTemporalValues(candidate.target.end, at) === 0)) {
          throw new Error(`Audio Program Composition ${node.id} requires ordered read boundaries at piece joins.`);
        }
        previous = at;
      }
    }
    visiting.delete(program);
    visited.add(program);
  };
  assertProgram(value);
}

export function sealAudioProgram(value: AudioProgram): AudioProgram {
  assertAudioProgram(value);
  return structuredClone(value);
}
