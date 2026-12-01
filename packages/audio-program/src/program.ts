import { addExactTemporalValues, assertExactTemporalValue, assertTemporalMap, compareExactTemporalValues, exactTemporalZero,
  isAffineTemporalMapPiece } from "@hypit/temporal/algebra";
import type { AudioProgram } from "./types.js";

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
    for (const node of Object.values(program.nodes)) {
      if (node.kind !== "composition") continue;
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
