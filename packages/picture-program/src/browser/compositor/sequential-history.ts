/**
 * Shared sequential-history checkpoint & preroll planning helpers used by both
 * GPU shader feedback (`shader-feedback.ts`) and sequential canvas leaves (`leaves.ts`).
 */

export const SHADER_FEEDBACK_CHECKPOINT_STRIDE = 15;

export function computeSequentialFloorPf(
  targetPf: number,
  prerollFrames: number,
  clipOriginPf: number,
): number {
  return Math.max(clipOriginPf, targetPf - Math.max(0, prerollFrames));
}

export function shouldSaveSequentialCheckpoint(
  pf: number,
  clipOriginPf: number,
  stride: number,
  fullHistoryValid: boolean,
): boolean {
  if (!fullHistoryValid) return false;
  const safeStride = Math.max(1, stride | 0);
  return pf === clipOriginPf || (pf - clipOriginPf) % safeStride === 0;
}

export function findBestCheckpointInRange<T extends { readonly progFrame: number }>(
  checkpoints: readonly T[],
  minPfInclusive: number,
  maxPf: number,
  inclusiveUpper = false,
): T | null {
  let best: T | null = null;
  for (let i = 0; i < checkpoints.length; i += 1) {
    const cp = checkpoints[i]!;
    const upperOk = inclusiveUpper ? cp.progFrame <= maxPf : cp.progFrame < maxPf;
    if (cp.progFrame >= minPfInclusive && upperOk) {
      if (best === null || cp.progFrame > best.progFrame) {
        best = cp;
      }
    }
  }
  return best;
}
