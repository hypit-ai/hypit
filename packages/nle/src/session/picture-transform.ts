import {
  DEFAULT_NLE_PERSPECTIVE,
  fitNlePictureContent,
  isNlePictureBackfaceCulled,
  nlePictureModel4x4,
  nlePictureTransform4x4,
  nleProject25dAboutCenter,
  type NlePictureRect,
} from "../picture.js";
import type { NleCanvas, NlePictureFrame, NlePictureTransform } from "../types.js";
import type { NleStudioPictureTransform } from "./protocol.js";

/** Absolute placement, so a newer installed edit never compounds a pending gesture. */
export function programmePictureTransform(
  item: string,
  frame: NlePictureFrame,
  transform: NlePictureTransform | undefined,
  sample: NlePictureRect,
  canvas?: NleCanvas,
  opacity?: number,
): NleStudioPictureTransform {
  const { width, height } = frame;
  // Crossing a handle can transiently collapse an axis. The frame itself hides the content.
  const content = width > 0 && height > 0
    ? fitNlePictureContent(frame, sample)
    : { x: 0, y: 0, width: 0, height: 0 };
  const sx = content.width / sample.width, sy = content.height / sample.height;
  const culled = isNlePictureBackfaceCulled(transform, frame, canvas);
  const hasZ = (transform?.z ?? 0) !== 0;
  const matrix = hasZ && canvas !== undefined
    ? nleProject25dAboutCenter(
        nlePictureModel4x4(frame, transform),
        canvas,
        transform?.perspective ?? DEFAULT_NLE_PERSPECTIVE,
      )
    : nlePictureTransform4x4(frame, transform);
  return {
    item, width, height,
    transform: matrix,
    fit: [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, 1, 0,
      content.x - sample.x * sx, content.y - sample.y * sy, 0, 1],
    ...(culled ? { culled: true } : {}),
    ...(opacity === undefined ? {} : { opacity }),
  };
}

/** Opacity-only live override for Inspector slider scrubbing without disturbing spatial animations. */
export function programmePictureOpacity(item: string, opacity: number): NleStudioPictureTransform {
  return { item, opacity: Math.max(0, Math.min(1, opacity)) };
}
