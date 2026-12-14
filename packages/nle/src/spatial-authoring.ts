import { indexNleProject } from "./indexing.js";
import { assertNlePictureFrame, assertNlePictureTransform, assertNleProject, isNlePicturePresent } from "./project.js";
import type { NleTransaction } from "./transaction.js";
import type { NlePictureFrame, NlePicturePresentItem, NlePictureTransform, NleProject } from "./types.js";
import {
  nlePicturePlacement,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
  normalizeNleRotation,
  type NlePictureRect,
} from "./picture.js";

export type NlePictureGesturePose = NlePictureRect
  & Pick<NlePictureTransform, "rotationZ" | "mirrored" | "scaleX" | "scaleY" | "anchorX" | "anchorY">;

export type NlePicturePoseGesture = {
  readonly from: NlePictureGesturePose;
  readonly to: NlePictureGesturePose;
  /** Fixed point in the geometric frame before the gesture, ignoring its handedness. */
  readonly anchor: { readonly x: number; readonly y: number };
};

/** Direct spatial intentions over Stage-1 framing and Stage-3 placement owned by NLE. */
export type NleSpatialEdit =
  | { readonly kind: "frame.replace"; readonly frame: NlePictureFrame }
  | { readonly kind: "frame.update"; readonly fields: Partial<NlePictureFrame> }
  | { readonly kind: "transform.replace"; readonly transform: NlePictureTransform | null }
  | { readonly kind: "transform.update"; readonly fields: Partial<NlePictureTransform> }
  | ({ readonly kind: "pose.transform" } & NlePicturePoseGesture)
  | { readonly kind: "pose.translate"; readonly deltaX: number; readonly deltaY: number }
  | {
      readonly kind: "pose.resize";
      readonly box: NlePictureRect;
      readonly orientation?: { readonly rotationZ: number; readonly mirrored: boolean };
    }
  | { readonly kind: "pose.rotate"; readonly rotationZ: number }
  | { readonly kind: "fit.set"; readonly fit: NlePictureFrame["fit"] }
  | { readonly kind: "focus.set"; readonly contentX: number; readonly contentY: number };

function assertFinite(value: number, label: string): void {
  if (!Number.isFinite(value)) throw new Error(`${label} must be finite.`);
}

function assertRect(box: NlePictureRect): void {
  assertFinite(box.x, "NLE Picture pose x");
  assertFinite(box.y, "NLE Picture pose y");
  assertFinite(box.width, "NLE Picture pose width");
  assertFinite(box.height, "NLE Picture pose height");
  if (box.width <= 0 || box.height <= 0) {
    throw new Error("NLE Picture pose must have positive width and height.");
  }
}

function assertFocus(value: number, label: string): void {
  assertFinite(value, label);
  if (value < 0 || value > 1) throw new Error(`${label} must be between zero and one.`);
}

function assertPose(pose: NlePictureGesturePose): void {
  assertRect(pose);
  if (pose.rotationZ !== undefined) assertFinite(pose.rotationZ, "NLE Picture rotationZ");
  if (pose.mirrored !== undefined && typeof pose.mirrored !== "boolean") throw new Error("NLE Picture mirrored must be boolean.");
  for (const name of ["scaleX", "scaleY"] as const) {
    const scale = pose[name];
    if (scale !== undefined) {
      assertFinite(scale, `NLE Picture ${name}`);
      if (scale <= 0) throw new Error(`NLE Picture ${name} must be positive.`);
    }
  }
  if (pose.anchorX !== undefined) assertFinite(pose.anchorX, "NLE Picture anchorX");
  if (pose.anchorY !== undefined) assertFinite(pose.anchorY, "NLE Picture anchorY");
}

function anchorPoint(pose: NlePictureGesturePose, anchor: NlePicturePoseGesture["anchor"]) {
  const [a, b, c, d, e, f] = nlePicturePlacement(pose, pose);
  const x = anchor.x * pose.width, y = anchor.y * pose.height;
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

/** Replay a canvas gesture about each frame's own matching point. This also accepts a zero-size pointer draft. */
export function transformNlePicturePose(
  pose: NlePictureGesturePose,
  { from, to, anchor }: NlePicturePoseGesture,
): NlePictureRect & { readonly rotationZ: number; readonly mirrored: boolean } {
  if (pose.x === from.x && pose.y === from.y && pose.width === from.width && pose.height === from.height
    && (pose.rotationZ ?? 0) === (from.rotationZ ?? 0) && (pose.mirrored ?? false) === (from.mirrored ?? false)
    && (pose.scaleX ?? 1) === (from.scaleX ?? 1) && (pose.scaleY ?? 1) === (from.scaleY ?? 1)
    && (pose.anchorX ?? 0.5) === (from.anchorX ?? 0.5) && (pose.anchorY ?? 0.5) === (from.anchorY ?? 0.5)) {
    const { x, y, width, height, rotationZ = 0, mirrored = false } = to;
    return { x, y, width, height, rotationZ, mirrored };
  }
  const fromAnchor = { ...anchor, x: from.mirrored ? 1 - anchor.x : anchor.x };
  const ownAnchor = { ...anchor, x: pose.mirrored ? 1 - anchor.x : anchor.x };
  const before = anchorPoint(from, fromAnchor), after = anchorPoint(to, fromAnchor);
  const original = anchorPoint(pose, ownAnchor);
  const next = {
    x: 0, y: 0, width: pose.width * (to.width / from.width), height: pose.height * (to.height / from.height),
    rotationZ: normalizeNleRotation((pose.rotationZ ?? 0) + (to.rotationZ ?? 0) - (from.rotationZ ?? 0)),
    mirrored: Boolean(pose.mirrored) !== (Boolean(from.mirrored) !== Boolean(to.mirrored)),
  };
  const moved = anchorPoint({
    ...next,
    ...(pose.scaleX === undefined ? {} : { scaleX: pose.scaleX }),
    ...(pose.scaleY === undefined ? {} : { scaleY: pose.scaleY }),
    ...(pose.anchorX === undefined ? {} : { anchorX: pose.anchorX }),
    ...(pose.anchorY === undefined ? {} : { anchorY: pose.anchorY }),
  }, ownAnchor);
  return { ...next, x: original.x + (after.x - before.x) - moved.x, y: original.y + (after.y - before.y) - moved.y };
}

function replacePlacement(
  item: NlePicturePresentItem,
  nextFrame: NlePictureFrame,
  nextTransform: NlePictureTransform | undefined,
) {
  const frame = normalizeNlePictureFrame(nextFrame);
  const transform = normalizeNlePictureTransform(nextTransform);
  const copy = structuredClone(item);
  const { transform: _prevTransform, ...restPicture } = copy.picture;
  return {
    kind: "picture-item.replace",
    item: {
      ...copy,
      picture: {
        ...restPicture,
        frame,
        ...(transform === undefined ? {} : { transform }),
      },
    },
  } as const;
}

function toGesturePose(item: NlePicturePresentItem): NlePictureGesturePose {
  const f = item.picture.frame;
  const t = item.picture.transform;
  return {
    x: t?.x ?? 0,
    y: t?.y ?? 0,
    width: f.width,
    height: f.height,
    ...(t?.rotationZ === undefined ? {} : { rotationZ: t.rotationZ }),
    ...(t?.mirrored === undefined ? {} : { mirrored: t.mirrored }),
    ...(t?.scaleX === undefined ? {} : { scaleX: t.scaleX }),
    ...(t?.scaleY === undefined ? {} : { scaleY: t.scaleY }),
    ...(t?.anchorX === undefined ? {} : { anchorX: t.anchorX }),
    ...(t?.anchorY === undefined ? {} : { anchorY: t.anchorY }),
  };
}

/** Plan one spatial user or Agent intention as an ordinary pure NLE transaction. */
export function planNleSpatialEdit(
  project: NleProject,
  itemId: string,
  edit: NleSpatialEdit,
  layoutScope: "item" | "track" = "item",
): NleTransaction {
  assertNleProject(project);
  const located = indexNleProject(project).item(itemId);
  if (located === undefined) throw new Error(`Unknown NLE Item: ${itemId}.`);
  if ((located.medium !== "picture" && located.medium !== "signal") || !isNlePicturePresent(located.item)) {
    throw new Error(`NLE Item ${itemId} has no Picture placement.`);
  }
  const { item, track } = located;
  const update = (
    change: (target: NlePicturePresentItem) => { readonly frame: NlePictureFrame; readonly transform?: NlePictureTransform },
  ): NleTransaction => {
    const commands = (layoutScope === "track" ? track.items : [item]).flatMap(target => {
      if (!isNlePicturePresent(target)) return [];
      const next = change(target);
      assertNlePictureFrame(next.frame);
      if (next.transform !== undefined) assertNlePictureTransform(next.transform);
      return [replacePlacement(target, next.frame, next.transform)];
    });
    return { commands };
  };
  switch (edit.kind) {
    case "frame.replace":
      return update(target => ({
        frame: edit.frame,
        ...(target.picture.transform === undefined ? {} : { transform: target.picture.transform }),
      }));
    case "frame.update":
      if (edit.fields === null || typeof edit.fields !== "object" || Array.isArray(edit.fields)) {
        throw new Error("NLE Picture frame fields must be an object.");
      }
      return update(target => ({
        frame: { ...target.picture.frame, ...edit.fields },
        ...(target.picture.transform === undefined ? {} : { transform: target.picture.transform }),
      }));
    case "transform.replace":
      return update(target => ({
        frame: target.picture.frame,
        ...(edit.transform === null ? {} : { transform: edit.transform }),
      }));
    case "transform.update":
      if (edit.fields === null || typeof edit.fields !== "object" || Array.isArray(edit.fields)) {
        throw new Error("NLE Picture transform fields must be an object.");
      }
      return update(target => ({
        frame: target.picture.frame,
        transform: { ...(target.picture.transform ?? {}), ...edit.fields },
      }));
    case "pose.transform":
      assertPose(edit.from);
      assertPose(edit.to);
      assertFocus(edit.anchor.x, "NLE Picture pose anchor x");
      assertFocus(edit.anchor.y, "NLE Picture pose anchor y");
      return update(target => {
        const moved = transformNlePicturePose(toGesturePose(target), edit);
        return {
          frame: { ...target.picture.frame, width: moved.width, height: moved.height },
          transform: {
            ...(target.picture.transform ?? {}),
            x: moved.x,
            y: moved.y,
            rotationZ: moved.rotationZ,
            mirrored: moved.mirrored,
          },
        };
      });
    case "pose.translate":
      assertFinite(edit.deltaX, "NLE Picture translation deltaX");
      assertFinite(edit.deltaY, "NLE Picture translation deltaY");
      return update(target => ({
        frame: target.picture.frame,
        transform: {
          ...(target.picture.transform ?? {}),
          x: (target.picture.transform?.x ?? 0) + edit.deltaX,
          y: (target.picture.transform?.y ?? 0) + edit.deltaY,
        },
      }));
    case "pose.resize":
      assertRect(edit.box);
      if (edit.orientation !== undefined) {
        assertFinite(edit.orientation.rotationZ, "NLE Picture orientation rotationZ");
        if (typeof edit.orientation.mirrored !== "boolean") throw new Error("NLE Picture orientation mirrored must be boolean.");
      }
      return update(target => ({
        frame: { ...target.picture.frame, width: edit.box.width, height: edit.box.height },
        transform: {
          ...(target.picture.transform ?? {}),
          x: edit.box.x,
          y: edit.box.y,
          ...(edit.orientation === undefined ? {} : {
            rotationZ: edit.orientation.rotationZ,
            mirrored: edit.orientation.mirrored,
          }),
        },
      }));
    case "pose.rotate":
      assertFinite(edit.rotationZ, "NLE Picture rotationZ");
      return update(target => ({
        frame: target.picture.frame,
        transform: { ...(target.picture.transform ?? {}), rotationZ: edit.rotationZ },
      }));
    case "fit.set":
      return update(target => ({
        frame: { ...target.picture.frame, fit: edit.fit },
        ...(target.picture.transform === undefined ? {} : { transform: target.picture.transform }),
      }));
    case "focus.set":
      assertFocus(edit.contentX, "NLE Picture focus contentX");
      assertFocus(edit.contentY, "NLE Picture focus contentY");
      return update(target => ({
        frame: { ...target.picture.frame, contentX: edit.contentX, contentY: edit.contentY },
        ...(target.picture.transform === undefined ? {} : { transform: target.picture.transform }),
      }));
  }
}
