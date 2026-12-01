import { compareExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
import { indexNleProject } from "./indexing.js";
import { findNleLayoutItem, nleLayoutItemSourceMap, resolveNlePictureLayoutAt, type NleLayoutSource } from "./layout-source.js";
import { assertNlePictureCrop, assertNlePictureLayout, assertNleProject, isNlePicturePresent,
  nleItemCovers, nleItemEnd, resolveNlePictureLayout } from "./project.js";
import type { NleTransaction } from "./transaction.js";
import type { NleItem, NlePictureCrop, NlePictureLayout, NlePictureLayoutBinding, NlePresentItem, NleProject } from "./types.js";
import { nlePicturePlacement, normalizeNlePictureLayout, normalizeNleRotation } from "./picture.js";

export type NlePictureFrame = Pick<NlePictureLayout, "x" | "y" | "width" | "height">;
export type NlePicturePose = NlePictureFrame & Pick<NlePictureLayout, "rotationDegrees" | "mirrored">;
export type NlePictureFrameGesture = {
  readonly from: NlePicturePose;
  readonly to: NlePicturePose;
  /** Fixed point in the geometric frame before the gesture, ignoring its handedness. */
  readonly anchor: { readonly x: number; readonly y: number };
};

/** Direct spatial intentions over the source window and placement facts owned by NLE. */
export type NleSpatialEdit =
  | { readonly kind: "layout.replace"; readonly layout: NlePictureLayout }
  | { readonly kind: "layout.update"; readonly fields: Partial<NlePictureLayout> }
  | ({ readonly kind: "frame.transform" } & NlePictureFrameGesture)
  | { readonly kind: "frame.translate"; readonly deltaX: number; readonly deltaY: number }
  | { readonly kind: "frame.resize"; readonly frame: NlePictureFrame;
      readonly orientation?: { readonly rotationDegrees: number; readonly mirrored: boolean } }
  | { readonly kind: "frame.rotate"; readonly rotationDegrees: number }
  | { readonly kind: "fit.set"; readonly fit: NlePictureLayout["fit"] }
  | { readonly kind: "focus.set"; readonly contentX: number; readonly contentY: number }
  | { readonly kind: "crop.set"; readonly crop: NlePictureCrop | null }
  | { readonly kind: "layout.follow"; readonly source: string }
  | { readonly kind: "layout.unfollow"; readonly at: ExactTemporalValue };

function assertFinite(value: number, label: string): void {
  if (!Number.isFinite(value)) throw new Error(`${label} must be finite.`);
}

function assertFrame(frame: NlePictureFrame): void {
  assertFinite(frame.x, "NLE Picture frame x");
  assertFinite(frame.y, "NLE Picture frame y");
  assertFinite(frame.width, "NLE Picture frame width");
  assertFinite(frame.height, "NLE Picture frame height");
  if (frame.width <= 0 || frame.height <= 0) {
    throw new Error("NLE Picture frame must have positive width and height.");
  }
}

function assertFocus(value: number, label: string): void {
  assertFinite(value, label);
  if (value < 0 || value > 1) throw new Error(`${label} must be between zero and one.`);
}

function assertPose(pose: NlePicturePose): void {
  assertFrame(pose);
  if (pose.rotationDegrees !== undefined) assertFinite(pose.rotationDegrees, "NLE Picture rotationDegrees");
  if (pose.mirrored !== undefined && typeof pose.mirrored !== "boolean") throw new Error("NLE Picture mirrored must be boolean.");
}

function anchorPoint(pose: NlePicturePose, anchor: NlePictureFrameGesture["anchor"]) {
  const [a, b, c, d, e, f] = nlePicturePlacement(pose);
  const x = anchor.x * pose.width, y = anchor.y * pose.height;
  return { x: a * x + c * y + e, y: b * x + d * y + f };
}

/** Replay a canvas gesture about each frame's own matching point. This also accepts a zero-size pointer draft. */
export function transformNlePictureFrame(
  pose: NlePicturePose, { from, to, anchor }: NlePictureFrameGesture,
): NlePictureFrame & { readonly rotationDegrees: number; readonly mirrored: boolean } {
  if (pose.x === from.x && pose.y === from.y && pose.width === from.width && pose.height === from.height
    && (pose.rotationDegrees ?? 0) === (from.rotationDegrees ?? 0) && (pose.mirrored ?? false) === (from.mirrored ?? false)) {
    const { x, y, width, height, rotationDegrees = 0, mirrored = false } = to;
    return { x, y, width, height, rotationDegrees, mirrored };
  }
  const fromAnchor = { ...anchor, x: from.mirrored ? 1 - anchor.x : anchor.x };
  const ownAnchor = { ...anchor, x: pose.mirrored ? 1 - anchor.x : anchor.x };
  const before = anchorPoint(from, fromAnchor), after = anchorPoint(to, fromAnchor);
  const original = anchorPoint(pose, ownAnchor);
  const next = {
    x: 0, y: 0, width: pose.width * (to.width / from.width), height: pose.height * (to.height / from.height),
    rotationDegrees: normalizeNleRotation((pose.rotationDegrees ?? 0) + (to.rotationDegrees ?? 0) - (from.rotationDegrees ?? 0)),
    mirrored: Boolean(pose.mirrored) !== (Boolean(from.mirrored) !== Boolean(to.mirrored)),
  };
  const moved = anchorPoint(next, ownAnchor);
  return { ...next, x: original.x + (after.x - before.x) - moved.x, y: original.y + (after.y - before.y) - moved.y };
}

export function hasOwnNlePictureLayout(item: NleItem): boolean {
  return isNlePicturePresent(item) && !("item" in item.picture.layout);
}

function replaceLayout(
  item: NlePresentItem & { readonly picture: NonNullable<NlePresentItem["picture"]> },
  layout: NlePictureLayoutBinding,
) {
  return {
    kind: "item.replace",
    item: {
      ...structuredClone(item),
      picture: { ...structuredClone(item.picture), layout: "item" in layout ? { ...layout } : normalizeNlePictureLayout(layout) },
    },
  } as const;
}

/** Plan one spatial user or Agent intention as an ordinary pure NLE transaction. */
export function planNleSpatialEdit(
  project: NleProject,
  itemId: string,
  edit: NleSpatialEdit,
  readLayoutSource?: (path: string) => NleLayoutSource,
  layoutScope: "item" | "track" = "item",
): NleTransaction {
  assertNleProject(project);
  const located = indexNleProject(project).item(itemId);
  if (located === undefined) throw new Error(`Unknown NLE Item: ${itemId}.`);
  const { item, composition, track } = located;
  if (!isNlePicturePresent(item)) throw new Error(`NLE Item ${itemId} has no Picture layout.`);
  const binding = item.picture.layout;
  if (edit.kind === "layout.follow") {
    if ("item" in binding) throw new Error(`NLE Item ${itemId} already follows Layout Item ${binding.item}.`);
    const provider = findNleLayoutItem(composition, edit.source);
    if (!nleItemCovers(provider, item)) throw new Error(`NLE Layout Item ${provider.id} does not cover Item ${itemId}.`);
    if (readLayoutSource !== undefined) nleLayoutItemSourceMap(provider, readLayoutSource(provider.path));
    return { commands: [replaceLayout(item, { item: provider.id })] };
  }
  if (edit.kind === "layout.unfollow") {
    if (!("item" in binding)) throw new Error(`NLE Item ${itemId} does not follow a Layout Item.`);
    if (readLayoutSource === undefined) throw new Error("Stopping layout follow requires a Layout Source reader.");
    const end = nleItemEnd(item);
    const afterEnd = compareExactTemporalValues(edit.at, end) >= 0;
    const at = afterEnd ? end : compareExactTemporalValues(edit.at, item.start) < 0 ? item.start : edit.at;
    const layout = resolveNlePictureLayoutAt(composition, binding, at, readLayoutSource, afterEnd ? "before" : "after");
    return { commands: [replaceLayout(item, layout)] };
  }
  if (edit.kind === "crop.set") {
    if (edit.crop !== null) assertNlePictureCrop(edit.crop);
    const copy = structuredClone(item);
    const { crop: _previous, ...picture } = copy.picture;
    return { commands: [{ kind: "item.replace", item: {
      ...copy,
      picture: { ...picture, ...(edit.crop === null ? {} : { crop: structuredClone(edit.crop) }) },
    } }] };
  }
  const current = resolveNlePictureLayout(binding);
  const update = (change: (layout: NlePictureLayout) => NlePictureLayout): NleTransaction => {
    const commands = (layoutScope === "track" ? track.items : [item]).flatMap(target => {
      if (!isNlePicturePresent(target) || "item" in target.picture.layout) return [];
      const layout = change(target.id === item.id ? current : resolveNlePictureLayout(target.picture.layout));
      assertNlePictureLayout(layout);
      return [replaceLayout(target, layout)];
    });
    return { commands };
  };
  switch (edit.kind) {
    case "layout.replace":
      return update(() => edit.layout);
    case "layout.update":
      if (edit.fields === null || typeof edit.fields !== "object" || Array.isArray(edit.fields)) {
        throw new Error("NLE Picture layout fields must be an object.");
      }
      return update(layout => ({ ...layout, ...edit.fields }));
    case "frame.transform":
      assertPose(edit.from);
      assertPose(edit.to);
      assertFocus(edit.anchor.x, "NLE Picture frame anchor x");
      assertFocus(edit.anchor.y, "NLE Picture frame anchor y");
      return update(layout => ({ ...layout, ...transformNlePictureFrame(layout, edit) }));
    case "frame.translate":
      assertFinite(edit.deltaX, "NLE Picture translation x");
      assertFinite(edit.deltaY, "NLE Picture translation y");
      return update(layout => ({ ...layout, x: layout.x + edit.deltaX, y: layout.y + edit.deltaY }));
    case "frame.resize": {
      assertFrame(edit.frame);
      const { x, y, width, height } = edit.frame;
      const orientation = edit.orientation;
      if (orientation !== undefined) {
        assertFinite(orientation.rotationDegrees, "NLE Picture rotationDegrees");
        if (typeof orientation.mirrored !== "boolean") throw new Error("NLE Picture mirrored must be boolean.");
      }
      return update(layout => ({ ...layout, x, y, width, height, ...orientation }));
    }
    case "frame.rotate":
      assertFinite(edit.rotationDegrees, "NLE Picture rotationDegrees");
      return update(layout => ({ ...layout, rotationDegrees: edit.rotationDegrees }));
    case "fit.set":
      if (edit.fit !== "fill" && edit.fit !== "contain" && edit.fit !== "cover") {
        throw new Error(`Unknown NLE Picture fit: ${String(edit.fit)}.`);
      }
      return update(layout => ({ ...layout, fit: edit.fit }));
    case "focus.set":
      assertFocus(edit.contentX, "NLE Picture contentX");
      assertFocus(edit.contentY, "NLE Picture contentY");
      return update(layout => ({ ...layout, contentX: edit.contentX, contentY: edit.contentY }));
  }
}
