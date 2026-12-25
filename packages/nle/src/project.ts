import {
  assertNleAnimatedTrack,
  assertNleAnimationMap,
  assertNlePath,
  computeNleNumberTrackBounds,
  computeNleSpatialTrackBounds,
  nleAnimatedTrackType,
  type NleAnimatedBounds,
  type NleAnimatedValueType,
  type NleKeyframeAnimatedTrack,
  type NleNumberAnimatedTrack,
  type NleVec2AnimatedTrack,
  type NleVec3AnimatedTrack,
} from "./animated.js";
import { snapshotNleProject } from "./project-changes.js";
import { resolveNleCompositionSignals } from "./composition-signals.js";
import { inferAudiovisualMediaType } from "@hypit/media";
import { assertProjectRelativePath, HypitError } from "@hypit/project";
import { NleDocumentError } from "./document-error.js";
import { assertImplementationBinding, assertPackageSymbol } from "./implementation.js";
import {
  addExactTemporalValues,
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  isAffineTemporalMapPiece,
  sealLocalTemporalDomain,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalMapPiece,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { resolveNleProcessTime } from "./process-time.js";
import { assertNleTimeMapping, nleCompositionSourceMap, nlePictureInputSourceMap, nleTimeMappingRequiredDuration } from "./source-time.js";
import { parseSvml, printSvml } from "./svml.js";
import { nleTransitionWindow } from "./transition-cut.js";
import { assertNleParameterReferences } from "./managed-parameters.js";
import {
  enumerateNleCompositionDependencies,
  forEachNlePictureInput,
  forEachNlePictureRigRef,
  forEachNlePointProjectionRef,
  forEachNleValRef,
  type NleAnimatedTrackHost,
} from "./references.js";
import {
  defaultNleAudioBusId,
  defaultNleEditRate,
  DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE,
  flattenNlePictureSpaces,
  flattenNlePictureTracks,
  isNlePictureSpace,
  isNlePictureStack,
  nleAdjustAnimatedProperties,
  nleAudioAnimatedProperties,
  nleAudioCrossfadeCurves,
  nleAudioSendAnimatedProperties,
  nleCameraAnimatedProperties,
  nleEffectMaskChannels,
  nlePathEffectMaskModes,
  nlePictureAnimatedProperties,
  nlePictureBlendModes,
  nlePictureMotionBlurAnchors,
  nleProjectFormat,
  nleRigAnimatedProperties,
  nleStackAnimatedProperties,
  type NleAudioAnimatedProperty,
  type NleAudioBus,
  type NleAudioCrossfade,
  type NleAudioCrossfadeCurve,
  type NleAudioItem,
  type NleAudioSendAnimatedProperty,
  type NleAudioTrack,
  type NleCameraAnimatedProperty,
  type NleCanvas,
  type NleComponentItem,
  type NleComposition,
  type NleCompositionItem,
  type NleCompositionSourceWindow,
  type NleEffectMaskChannel,
  type NleItem,
  type NleOperatorCallBase,
  type NlePathEffectMaskMode,
  type NlePictureAnimatedProperty,
  type NlePictureBlendMode,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureCameraTransform,
  type NlePictureClipRect,
  type NlePictureCropInsets,
  type NlePictureFrame,
  type NlePictureInput,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePictureMotionBlur,
  type NlePictureMotionBlurAnchor,
  type NlePicturePlacement,
  type NlePicturePresentItem,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureRigTransform,
  type NlePictureSignalTrack,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureStackTransform,
  type NlePictureTrack,
  type NlePictureTransform,
  type NlePictureTransition,
  type NleProject,
  type NleRigAnimatedProperty,
  type NleStackAnimatedProperty,
  type NleTimeMapping,
  type NleTimelineItemBase,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new NleDocumentError(message);
}

function record(value: unknown, label: string): asserts value is Record<string, unknown> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
}

function onlyKeys(value: object, keys: readonly string[], label: string): void {
  const allowed = new Set(keys);
  const unknown = Object.keys(value).filter((key) => !allowed.has(key));
  assert(unknown.length === 0, `${label} contains unknown fields: ${unknown.join(", ")}.`);
}

function identity(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u.test(value), `${label} is invalid.`);
}

function text(value: unknown, label: string): asserts value is string {
  assert(typeof value === "string" && value.trim().length > 0, `${label} must be non-empty.`);
}

function assertTimeShape(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, ["ticks", "timeBase"], label);
  record(value.timeBase, `${label}.timeBase`);
  onlyKeys(value.timeBase, ["numerator", "denominator"], `${label}.timeBase`);
  assertExactTemporalValue(value as ExactTemporalValue, label);
}

function assertRangeShape(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, ["start", "end"], label);
  assertTimeShape(value.start, `${label}.start`);
  assertTimeShape(value.end, `${label}.end`);
}

function assertRateShape(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, ["numerator", "denominator"], label);
  assert(Number.isSafeInteger(value.numerator), `${label}.numerator must be a safe integer.`);
  assert(Number.isSafeInteger(value.denominator) && (value.denominator as number) > 0,
    `${label}.denominator must be a positive safe integer.`);
}

function assertPieceShape(value: unknown, label: string): asserts value is TemporalMapPiece {
  record(value, label);
  const affine = Object.hasOwn(value, "rate");
  onlyKeys(value, affine
    ? ["target", "sourceAtStart", "rate", "wrap", "holdSide"]
    : ["target", "sourceAtStart", "sourceControl1", "sourceControl2", "sourceAtEnd"], label);
  assertRangeShape(value.target, `${label}.target`);
  assertTimeShape(value.sourceAtStart, `${label}.sourceAtStart`);
  if (affine) {
    assertRateShape(value.rate, `${label}.rate`);
    if (value.wrap !== undefined) assertRangeShape(value.wrap, `${label}.wrap`);
    if (value.holdSide !== undefined) {
      assert(
        (value.holdSide === "before" || value.holdSide === "after")
          && (value.rate as { readonly numerator: number }).numerator === 0,
        `${label}.holdSide requires rate numerator 0 and must be "before" or "after".`,
      );
    }
  } else {
    assertTimeShape(value.sourceControl1, `${label}.sourceControl1`);
    assertTimeShape(value.sourceControl2, `${label}.sourceControl2`);
    assertTimeShape(value.sourceAtEnd, `${label}.sourceAtEnd`);
  }
}

function assertNonNegativeTime(value: unknown, label: string): asserts value is ExactTemporalValue {
  assertTimeShape(value, label);
  assert(compareExactTemporalValues(value as ExactTemporalValue, exactTemporalZero()) >= 0,
    `${label} must not be negative.`);
}

function assertPositiveTime(value: unknown, label: string): asserts value is ExactTemporalValue {
  assertTimeShape(value, label);
  assert(compareExactTemporalValues(value as ExactTemporalValue, exactTemporalZero()) > 0,
    `${label} must be positive.`);
}

function assertCanvas(value: unknown): asserts value is NleCanvas {
  record(value, "NLE Canvas");
  onlyKeys(value, ["width", "height"], "NLE Canvas");
  assert(typeof value.width === "number" && Number.isFinite(value.width) && value.width > 0,
    "NLE Canvas width must be finite and positive.");
  assert(typeof value.height === "number" && Number.isFinite(value.height) && value.height > 0,
    "NLE Canvas height must be finite and positive.");
}

const cropInsetKeys = ["cropLeft", "cropTop", "cropRight", "cropBottom"] as const;

export function assertNlePictureCropInsets(
  value: unknown,
  label = "NLE Picture crop",
  allowExtraKeys = false,
): asserts value is NlePictureCropInsets {
  record(value, label);
  if (!allowExtraKeys) onlyKeys(value, cropInsetKeys, label);
  const inset = (key: typeof cropInsetKeys[number]): number => {
    const coordinate = value[key];
    if (coordinate === undefined) return 0;
    assert(typeof coordinate === "number" && Number.isFinite(coordinate) && coordinate >= 0 && coordinate < 1,
      `${label}.${key} must be at least zero and below one.`);
    return coordinate;
  };
  const horizontal = inset("cropLeft") + inset("cropRight");
  const vertical = inset("cropTop") + inset("cropBottom");
  assert(horizontal < 1 && vertical < 1, `${label} must leave a positive source area.`);
}

export function assertNlePictureFrame(value: unknown, label = "NLE Picture frame"): asserts value is NlePictureFrame {
  record(value, label);
  onlyKeys(value, ["width", "height", "fit", "contentX", "contentY", ...cropInsetKeys], label);
  for (const name of ["width", "height"] as const) {
    assert(typeof value[name] === "number" && Number.isFinite(value[name]), `${label}.${name} must be finite.`);
  }
  assert((value.width as number) > 0 && (value.height as number) > 0, `${label} must have positive extent.`);
  assert(value.fit === "fill" || value.fit === "contain" || value.fit === "cover", `${label}.fit is invalid.`);
  for (const name of ["contentX", "contentY"] as const) {
    const coordinate = value[name];
    assert(coordinate === undefined || typeof coordinate === "number" && Number.isFinite(coordinate)
      && coordinate >= 0 && coordinate <= 1, `${label}.${name} must lie between zero and one.`);
  }
  assertNlePictureCropInsets(value, label, true);
}

export function assertNlePictureTransform(value: unknown, label = "NLE Picture transform"): asserts value is NlePictureTransform {
  record(value, label);
  onlyKeys(value, [
    "x", "y", "z", "scaleX", "scaleY",
    "anchorX", "anchorY",
    "rotationX", "rotationY", "rotationZ", "perspective", "backfaceVisible", "mirrored", "parent",
  ], label);
  for (const name of ["x", "y", "z"] as const) {
    assert(value[name] === undefined || typeof value[name] === "number" && Number.isFinite(value[name]),
      `${label}.${name} must be finite.`);
  }
  for (const name of ["scaleX", "scaleY"] as const) {
    const scale = value[name];
    assert(scale === undefined || typeof scale === "number" && Number.isFinite(scale) && scale > 0,
      `${label}.${name} must be finite and positive.`);
  }
  for (const name of ["rotationX", "rotationY", "rotationZ"] as const) {
    const angle = value[name];
    assert(angle === undefined || typeof angle === "number" && Number.isFinite(angle),
      `${label}.${name} must be finite.`);
  }
  assert(value.perspective === undefined || typeof value.perspective === "number" && Number.isFinite(value.perspective) && value.perspective > 0,
    `${label}.perspective must be finite and positive.`);
  assert(value.backfaceVisible === undefined || typeof value.backfaceVisible === "boolean",
    `${label}.backfaceVisible must be boolean.`);
  assert(value.mirrored === undefined || typeof value.mirrored === "boolean", `${label}.mirrored must be boolean.`);
  for (const name of ["anchorX", "anchorY"] as const) {
    const coordinate = value[name];
    assert(coordinate === undefined || typeof coordinate === "number" && Number.isFinite(coordinate),
      `${label}.${name} must be finite.`);
  }
  if (value.parent !== undefined) identity(value.parent, `${label}.parent`);
}

export function assertNlePicturePlacement(value: unknown, label = "NLE Picture placement"): asserts value is NlePicturePlacement {
  record(value, label);
  onlyKeys(value, ["frame", "transform"], label);
  assertNlePictureFrame(value.frame, `${label}.frame`);
  if (value.transform !== undefined) assertNlePictureTransform(value.transform, `${label}.transform`);
}

export function assertNleRigTransform(value: unknown, label = "NLE Picture Rig transform"): asserts value is NlePictureRigTransform {
  record(value, label);
  onlyKeys(value, [
    "x", "y", "z", "scaleX", "scaleY", "scaleZ",
    "rotationX", "rotationY", "rotationZ", "anchorX", "anchorY", "parent",
  ], label);
  for (const name of ["x", "y"] as const) {
    assert(typeof value[name] === "number" && Number.isFinite(value[name]), `${label}.${name} must be finite.`);
  }
  assert(value.z === undefined || typeof value.z === "number" && Number.isFinite(value.z),
    `${label}.z must be finite.`);
  for (const name of ["scaleX", "scaleY", "scaleZ"] as const) {
    const scale = value[name];
    assert(scale === undefined || typeof scale === "number" && Number.isFinite(scale) && scale > 0,
      `${label}.${name} must be finite and positive.`);
  }
  for (const name of ["rotationX", "rotationY", "rotationZ", "anchorX", "anchorY"] as const) {
    const coordinate = value[name];
    assert(coordinate === undefined || typeof coordinate === "number" && Number.isFinite(coordinate),
      `${label}.${name} must be finite.`);
  }
  if (value.parent !== undefined) identity(value.parent, `${label}.parent`);
}

export function assertNlePictureStackTransform(value: unknown, label = "NLE Picture Stack transform"): asserts value is NlePictureStackTransform {
  record(value, label);
  onlyKeys(value, [
    "x", "y", "z", "scaleX", "scaleY", "scaleZ",
    "rotationX", "rotationY", "rotationZ", "anchorX", "anchorY", "perspective", "parent",
  ], label);
  for (const name of ["x", "y", "z"] as const) {
    assert(value[name] === undefined || typeof value[name] === "number" && Number.isFinite(value[name]),
      `${label}.${name} must be finite.`);
  }
  for (const name of ["scaleX", "scaleY", "scaleZ"] as const) {
    const scale = value[name];
    assert(scale === undefined || typeof scale === "number" && Number.isFinite(scale) && scale > 0,
      `${label}.${name} must be finite and positive.`);
  }
  for (const name of ["rotationX", "rotationY", "rotationZ", "anchorX", "anchorY"] as const) {
    const coordinate = value[name];
    assert(coordinate === undefined || typeof coordinate === "number" && Number.isFinite(coordinate),
      `${label}.${name} must be finite.`);
  }
  assert(value.perspective === undefined || typeof value.perspective === "number" && Number.isFinite(value.perspective) && value.perspective > 0,
    `${label}.perspective must be finite and positive.`);
  if (value.parent !== undefined) identity(value.parent, `${label}.parent`);
}

export function assertNlePictureClipRect(value: unknown, label = "NLE Picture clip"): asserts value is NlePictureClipRect {
  record(value, label);
  onlyKeys(value, ["x", "y", "width", "height"], label);
  for (const name of ["x", "y", "width", "height"] as const) {
    assert(typeof value[name] === "number" && Number.isFinite(value[name]), `${label}.${name} must be finite.`);
  }
  assert((value.width as number) > 0 && (value.height as number) > 0, `${label} must have positive width and height.`);
}

export function assertNlePictureMotionBlur(
  value: unknown,
  label = "NLE Picture motionBlur",
): asserts value is NlePictureMotionBlur {
  record(value, label);
  onlyKeys(value, ["shutterAngle", "anchor"], label);
  if (value.shutterAngle !== undefined) {
    assert(
      typeof value.shutterAngle === "number" && Number.isFinite(value.shutterAngle)
      && value.shutterAngle > 0 && value.shutterAngle <= 360,
      `${label}.shutterAngle must be a finite number in (0, 360].`,
    );
  }
  if (value.anchor !== undefined) {
    assert(
      typeof value.anchor === "string" && nlePictureMotionBlurAnchors.includes(value.anchor as NlePictureMotionBlurAnchor),
      `${label}.anchor must be 'centered', 'trailing', or 'leading'.`,
    );
  }
}

export function resolveNlePictureMotionBlur(value: NlePictureMotionBlur): {
  readonly shutterAngle: number;
  readonly anchor: NlePictureMotionBlurAnchor;
} {
  return {
    shutterAngle: value.shutterAngle ?? DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE,
    anchor: value.anchor ?? "centered",
  };
}

function assertAssetReference(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, ["path"], label);
  text(value.path, `${label}.path`);
  assertProjectRelativePath(value.path, `${label}.path`);
}

function assertMediaReference(value: unknown, label: string): void {
  assertAssetReference(value, label);
  const path = (value as { readonly path: string }).path;
  assert(inferAudiovisualMediaType(path) !== undefined, `${label}.path must name an audiovisual Media Asset file.`);
}

function assertPositiveRateShape(value: unknown, label: string): asserts value is TemporalRate {
  assertRateShape(value, label);
  assert(((value as TemporalRate).numerator) > 0, `${label}.numerator must be a positive safe integer.`);
}

function assertTimeMapping(value: unknown, duration: ExactTemporalValue | undefined, label: string): void {
  record(value, label);
  onlyKeys(value, ["pieces", "posterize"], label);
  assert(Array.isArray(value.pieces), `${label}.pieces must be an array.`);
  for (const [index, piece] of value.pieces.entries()) assertPieceShape(piece, `${label}.pieces[${index}]`);
  if (value.posterize !== undefined) assertPositiveRateShape(value.posterize, `${label}.posterize`);
  const mapping = value as NleTimeMapping;
  const extent = duration ?? mapping.pieces.at(-1)?.target.end;
  if (extent !== undefined) assertNleTimeMapping(mapping, extent, label);
}

function assertAssetInputs(value: unknown, label: string): void {
  record(value, label);
  for (const [input, reference] of Object.entries(value)) {
    identity(input, `${label} input`);
    assertAssetReference(reference, `${label}.${input}`);
  }
}

function assertParameterRefs(value: unknown, label: string): void {
  assert(Array.isArray(value) && value.length > 0, `${label} must be nonempty.`);
  for (const id of value) identity(id, `${label} record id`);
}

function assertAudioGain(value: unknown, label: string): void {
  assert(typeof value === "number" && Number.isFinite(value) && value >= 0,
    `${label} must be a finite non-negative number.`);
}

function assertAudioPan(value: unknown, label: string): void {
  assert(typeof value === "number" && Number.isFinite(value) && value >= -1 && value <= 1,
    `${label} must be a finite number in [-1, 1].`);
}

function assertAudioAnimations(value: unknown, label: string, allowEndEdge: boolean): void {
  record(value, label);
  onlyKeys(value, nleAudioAnimatedProperties, label);
  for (const [prop, track] of Object.entries(value)) {
    if (track === undefined) continue;
    const property = prop as NleAudioAnimatedProperty;
    const bounds = property === "gain" ? { min: 0 } : { min: -1, max: 1 };
    assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: "number", allowEndEdge, allowProject3d: false, bounds });
  }
}

function assertAudioSendAnimations(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, nleAudioSendAnimatedProperties, label);
  for (const [prop, track] of Object.entries(value)) {
    if (track === undefined) continue;
    const property = prop as NleAudioSendAnimatedProperty;
    assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: "number", allowEndEdge: false, allowProject3d: false, bounds: { min: 0 } });
  }
}

function assertAudioSends(value: unknown, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const targets = new Set<string>();
  for (const send of value) {
    record(send, `${label} send`);
    onlyKeys(send, ["to", "gain", "animations"], `${label} send`);
    identity(send.to, `${label} send.to`);
    assert(!targets.has(send.to), `${label} repeats send target ${send.to}.`);
    targets.add(send.to);
    if (send.gain !== undefined) assertAudioGain(send.gain, `${label} send to ${send.to}.gain`);
    if (send.animations !== undefined) assertAudioSendAnimations(send.animations, `${label} send to ${send.to}.animations`);
  }
}

function assertProcessTime(value: unknown, duration: ExactTemporalValue, label: string): void {
  record(value, label);
  if (Object.hasOwn(value, "edge")) {
    onlyKeys(value, ["edge", "duration", "controlDuration", "posterize"], label);
    assert(value.edge === "start" || value.edge === "end", `${label}.edge must be start or end.`);
    assertPositiveTime(value.duration, `${label}.duration`);
    assertPositiveTime(value.controlDuration, `${label}.controlDuration`);
    if (value.posterize !== undefined) assertPositiveRateShape(value.posterize, `${label}.posterize`);
    resolveNleProcessTime({
      edge: value.edge,
      duration: value.duration,
      controlDuration: value.controlDuration,
      ...(value.posterize === undefined ? {} : { posterize: value.posterize as TemporalRate }),
    }, duration);
    return;
  }
  onlyKeys(value, ["pieces", "controlDuration", "posterize"], label);
  const mapping = {
    pieces: value.pieces,
    ...(value.posterize === undefined ? {} : { posterize: value.posterize }),
  };
  assertTimeMapping(mapping, undefined, label);
  if (value.controlDuration === undefined) return;
  assertPositiveTime(value.controlDuration, `${label}.controlDuration`);
  assert(compareExactTemporalValues(nleTimeMappingRequiredDuration(mapping as NleTimeMapping), value.controlDuration) <= 0,
    `${label} reads beyond its Control duration.`);
}

function assertOperatorCallBase(value: Record<string, unknown>, label: string): void {
  record(value.operator, `${label}.operator`);
  onlyKeys(value.operator, ["package", "symbol"], `${label}.operator`);
  assertPackageSymbol(value.operator as NleOperatorCallBase["operator"], `${label}.operator`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  assertImplementationBinding({
    implementation: value.operator as NleOperatorCallBase["operator"],
    parameters: value.parameters as NleOperatorCallBase["parameters"],
  }, `${label}.parameters`);
  if (value.parameterRefs !== undefined) assertParameterRefs(value.parameterRefs, `${label}.parameterRefs`);
  if (value.assets !== undefined) assertAssetInputs(value.assets, `${label}.assets`);
}

function assertItemProcessClock(
  process: Record<string, unknown>,
  duration: ExactTemporalValue,
  label: string,
): void {
  let windowDuration = duration;
  if (process.activeRange !== undefined) {
    assertRangeShape(process.activeRange, `${label}.activeRange`);
    const active = process.activeRange as { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
    assert(compareExactTemporalValues(active.start, exactTemporalZero()) >= 0
      && compareExactTemporalValues(active.start, active.end) < 0
      && compareExactTemporalValues(active.end, duration) <= 0,
    `${label}.activeRange must lie inside Item duration.`);
    windowDuration = subtractExactTemporalValues(active.end, active.start);
  }
  if (process.animations !== undefined) {
    assertNleAnimationMap(process.animations, `${label}.animations`, { allowEndEdge: true });
  }
  if (process.controlTime !== undefined) {
    assertProcessTime(process.controlTime, windowDuration, `${label}.controlTime`);
  }
}

function assertCompositionProcessClock(process: Record<string, unknown>, label: string): void {
  let hasActiveRange = false;
  let windowDuration: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: 1 } };
  if (process.activeRange !== undefined) {
    assertRangeShape(process.activeRange, `${label}.activeRange`);
    const active = process.activeRange as { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
    assert(compareExactTemporalValues(active.start, exactTemporalZero()) >= 0
      && compareExactTemporalValues(active.start, active.end) < 0,
    `${label}.activeRange must be a non-empty non-negative range.`);
    hasActiveRange = true;
    windowDuration = subtractExactTemporalValues(active.end, active.start);
  }
  if (process.animations !== undefined) {
    assertNleAnimationMap(process.animations, `${label}.animations`, { allowEndEdge: hasActiveRange });
  }
  if (process.controlTime !== undefined) {
    assertProcessTime(process.controlTime, windowDuration, `${label}.controlTime`);
  }
}

const MASK_PATH_ID = /^[A-Za-z][A-Za-z0-9_-]{0,127}$/u;

function assertUnitInterval(value: unknown, label: string): void {
  assert(typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1,
    `${label} must be between zero and one.`);
}

function assertPictureInput(
  value: unknown,
  duration: ExactTemporalValue | undefined,
  label: string,
): asserts value is NlePictureInput {
  record(value, label);
  const input: Readonly<Record<string, unknown>> = value;
  const source = input.source;
  assert(source === "signal" || source === "media" || source === "composition",
    `${label}.source must be signal, media or composition.`);
  assertNlePictureCropInsets(value, label, true);
  if (input.fit !== undefined) {
    assert(input.fit === "fill" || input.fit === "contain" || input.fit === "cover", `${label}.fit is invalid.`);
  }
  if (source === "signal") {
    onlyKeys(input, ["source", "signal", ...cropInsetKeys, "fit"], label);
    identity(input.signal, `${label}.signal`);
    return;
  }
  if (source === "media") {
    onlyKeys(input, ["source", "asset", "sourceTime", "reconstruction", ...cropInsetKeys, "fit"], label);
    assertMediaReference(input.asset, `${label}.asset`);
    assertTimeMapping(input.sourceTime, duration, `${label}.sourceTime`);
    if (input.reconstruction !== undefined) assertReconstruction(input.reconstruction, `${label}.reconstruction`);
    return;
  }
  onlyKeys(input, ["source", "composition", "sourceTime", "sourceWindow", ...cropInsetKeys, "fit"], label);
  identity(input.composition, `${label}.composition`);
  if (duration !== undefined) {
    assertCompositionSourceWindow(input.sourceWindow, input.sourceTime, duration, label);
  } else {
    assert(input.sourceWindow === undefined, `${label}.sourceWindow is not supported on open Composition-clock inputs.`);
    assertTimeMapping(input.sourceTime, undefined, `${label}.sourceTime`);
  }
}

function assertPictureInputs(
  value: unknown,
  duration: ExactTemporalValue | undefined,
  label: string,
  options?: { readonly forbiddenPorts?: readonly string[]; readonly existingAssetPorts?: Readonly<Record<string, unknown>> },
): void {
  record(value, label);
  const forbidden = new Set(["signal", ...(options?.forbiddenPorts ?? [])]);
  for (const [port, input] of Object.entries(value)) {
    identity(port, `${label} port`);
    assert(!forbidden.has(port), `${label} cannot bind reserved input port ${port}.`);
    assert(options?.existingAssetPorts?.[port] === undefined,
      `${label} port ${port} collides with an asset-input of the same name.`);
    assertPictureInput(input, duration, `${label}.${port}`);
  }
}

function assertEffectMask(value: unknown, duration: ExactTemporalValue | undefined, label: string): void {
  const allowEndEdge = duration !== undefined;
  record(value, label);
  assert(value.kind === "path" || value.kind === "picture", `${label}.kind must be path or picture.`);
  if (value.kind === "path") {
    onlyKeys(value, ["kind", "paths", "feather", "expansion", "opacity", "invert", "animations"], label);
    assert(Array.isArray(value.paths) && value.paths.length > 0, `${label}.paths must be a non-empty array.`);
    const pathIds = new Set<string>();
    for (const [index, entry] of value.paths.entries()) {
      const entryLabel = `${label}.paths[${index}]`;
      record(entry, entryLabel);
      onlyKeys(entry, ["id", "mode", "path", "opacity", "invert"], entryLabel);
      assert(typeof entry.id === "string" && MASK_PATH_ID.test(entry.id), `${entryLabel}.id is invalid.`);
      assert(!pathIds.has(entry.id), `${label} repeats path id ${entry.id}.`);
      pathIds.add(entry.id);
      if (entry.mode !== undefined) {
        assert(typeof entry.mode === "string" && nlePathEffectMaskModes.includes(entry.mode as NlePathEffectMaskMode),
          `${entryLabel}.mode must be add, subtract or intersect.`);
      }
      assertNlePath(entry.path, `${entryLabel}.path`);
      if (entry.opacity !== undefined) assertUnitInterval(entry.opacity, `${entryLabel}.opacity`);
      if (entry.invert !== undefined) assert(typeof entry.invert === "boolean", `${entryLabel}.invert must be boolean.`);
    }
    if (value.feather !== undefined) {
      assert(typeof value.feather === "number" && Number.isFinite(value.feather) && value.feather >= 0,
        `${label}.feather must be a finite non-negative number.`);
    }
    if (value.expansion !== undefined) {
      assert(typeof value.expansion === "number" && Number.isFinite(value.expansion),
        `${label}.expansion must be a finite number.`);
    }
    if (value.opacity !== undefined) assertUnitInterval(value.opacity, `${label}.opacity`);
    if (value.invert !== undefined) assert(typeof value.invert === "boolean", `${label}.invert must be boolean.`);
    if (value.animations !== undefined) {
      record(value.animations, `${label}.animations`);
      for (const [property, track] of Object.entries(value.animations)) {
        if (track === undefined) continue;
        if (property === "feather") {
          assertNleAnimatedTrack(track, `${label}.animations.feather`, { expectedType: "number", allowEndEdge, bounds: { min: 0 } });
        } else if (property === "expansion") {
          assertNleAnimatedTrack(track, `${label}.animations.expansion`, { expectedType: "number", allowEndEdge });
        } else if (property === "opacity") {
          assertNleAnimatedTrack(track, `${label}.animations.opacity`, { expectedType: "number", allowEndEdge, bounds: { min: 0, max: 1 } });
        } else {
          const segments = property.split(".");
          assert(segments.length === 3 && segments[0] === "paths" && pathIds.has(segments[1]!)
            && (segments[2] === "path" || segments[2] === "opacity"),
          `${label}.animations.${property} is not a valid path mask property.`);
          if (segments[2] === "path") {
            assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "path", allowEndEdge });
          } else {
            assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "number", allowEndEdge, bounds: { min: 0, max: 1 } });
          }
        }
      }
    }
    return;
  }
  onlyKeys(value, ["kind", "input", "channel", "feather", "opacity", "invert", "animations"], label);
  assertPictureInput(value.input, duration, `${label}.input`);
  if (value.channel !== undefined) {
    assert(typeof value.channel === "string" && nleEffectMaskChannels.includes(value.channel as NleEffectMaskChannel),
      `${label}.channel must be alpha or luma.`);
  }
  if (value.feather !== undefined) {
    assert(typeof value.feather === "number" && Number.isFinite(value.feather) && value.feather >= 0,
      `${label}.feather must be a finite non-negative number.`);
  }
  if (value.opacity !== undefined) assertUnitInterval(value.opacity, `${label}.opacity`);
  if (value.invert !== undefined) assert(typeof value.invert === "boolean", `${label}.invert must be boolean.`);
  if (value.animations !== undefined) {
    record(value.animations, `${label}.animations`);
    onlyKeys(value.animations, ["feather", "opacity"], `${label}.animations`);
    for (const [property, track] of Object.entries(value.animations)) {
      if (track === undefined) continue;
      const bounds = property === "feather" ? { min: 0 } : { min: 0, max: 1 };
      assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "number", allowEndEdge, bounds });
    }
  }
}

function assertCompositionPictureProcesses(value: unknown, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const ids = new Set<string>();
  for (const process of value) {
    record(process, `${label} Process`);
    onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "pictureInputs", "animations", "mask", "activeRange", "controlTime"], `${label} Process`);
    identity(process.id, `${label} Process.id`);
    assert(!ids.has(process.id), `${label} repeats Process ${process.id}.`);
    ids.add(process.id);
    const procLabel = `${label} Process ${process.id}`;
    assertOperatorCallBase(process, procLabel);
    assertCompositionProcessClock(process, procLabel);
    const active = process.activeRange as { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue } | undefined;
    const scopeDuration = active === undefined ? undefined : subtractExactTemporalValues(active.end, active.start);
    if (process.pictureInputs !== undefined) {
      const existingAssets = process.assets as Readonly<Record<string, unknown>> | undefined;
      assertPictureInputs(process.pictureInputs, scopeDuration, `${procLabel}.pictureInputs`, {
        ...(existingAssets === undefined ? {} : { existingAssetPorts: existingAssets }),
      });
    }
    if (process.mask !== undefined) assertEffectMask(process.mask, scopeDuration, `${procLabel}.mask`);
  }
}

function assertPictureProcesses(value: unknown, duration: ExactTemporalValue, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const ids = new Set<string>();
  for (const process of value) {
    record(process, `${label} Process`);
    onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "pictureInputs", "animations", "mask", "activeRange", "controlTime"], `${label} Process`);
    identity(process.id, `${label} Process.id`);
    assert(!ids.has(process.id), `${label} repeats Process ${process.id}.`);
    ids.add(process.id);
    const procLabel = `${label} Process ${process.id}`;
    assertOperatorCallBase(process, procLabel);
    assertItemProcessClock(process, duration, procLabel);
    const active = process.activeRange as { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue } | undefined;
    const scopeDuration = active === undefined ? duration : subtractExactTemporalValues(active.end, active.start);
    if (process.pictureInputs !== undefined) {
      const existingAssets = process.assets as Readonly<Record<string, unknown>> | undefined;
      assertPictureInputs(process.pictureInputs, scopeDuration, `${procLabel}.pictureInputs`, {
        ...(existingAssets === undefined ? {} : { existingAssetPorts: existingAssets }),
      });
    }
    if (process.mask !== undefined) assertEffectMask(process.mask, scopeDuration, `${procLabel}.mask`);
  }
}

function assertAudioItemProcesses(value: unknown, duration: ExactTemporalValue, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const ids = new Set<string>();
  for (const process of value) {
    record(process, `${label} Process`);
    onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "animations", "activeRange", "controlTime"], `${label} Process`);
    identity(process.id, `${label} Process.id`);
    assert(!ids.has(process.id), `${label} repeats Process ${process.id}.`);
    ids.add(process.id);
    const procLabel = `${label} Process ${process.id}`;
    assertOperatorCallBase(process, procLabel);
    assertItemProcessClock(process, duration, procLabel);
  }
}

function assertAudioTrackProcesses(value: unknown, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const ids = new Set<string>();
  for (const process of value) {
    record(process, `${label} Process`);
    onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "animations", "activeRange", "controlTime"], `${label} Process`);
    identity(process.id, `${label} Process.id`);
    assert(!ids.has(process.id), `${label} repeats Process ${process.id}.`);
    ids.add(process.id);
    const procLabel = `${label} Process ${process.id}`;
    assertOperatorCallBase(process, procLabel);
    assertCompositionProcessClock(process, procLabel);
  }
}

function assertReconstruction(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, ["using", "parameters"], label);
  record(value.using, `${label}.using`);
  onlyKeys(value.using, ["package", "symbol"], `${label}.using`);
  assertPackageSymbol(value.using as NleOperatorCallBase["operator"], `${label}.using`);
  record(value.parameters, `${label}.parameters`);
  assertImplementationBinding({
    implementation: value.using as NleOperatorCallBase["operator"],
    parameters: value.parameters,
  }, label);
}

function assertPictureAppearance(value: unknown, duration: ExactTemporalValue, label: string): void {
  record(value, label);
  onlyKeys(value, ["frame", "transform", "motionBlur", "opacity", "blendMode", "animations", "processes"], label);
  assertNlePictureFrame(value.frame, `${label}.frame`);
  if (value.transform !== undefined) assertNlePictureTransform(value.transform, `${label}.transform`);
  if (value.motionBlur !== undefined) assertNlePictureMotionBlur(value.motionBlur, `${label}.motionBlur`);
  if (value.opacity !== undefined) {
    assert(typeof value.opacity === "number" && Number.isFinite(value.opacity) && value.opacity >= 0 && value.opacity <= 1,
      `${label}.opacity must be between zero and one.`);
  }
  if (value.blendMode !== undefined) {
    assert(typeof value.blendMode === "string" && nlePictureBlendModes.includes(value.blendMode as NlePictureBlendMode),
      `${label}.blendMode is invalid.`);
  }
  if (value.animations !== undefined) {
    record(value.animations, `${label}.animations`);
    onlyKeys(value.animations, nlePictureAnimatedProperties, `${label}.animations`);
    const animRecord = value.animations as Readonly<Record<string, unknown>>;
    if (animRecord.position !== undefined && (animRecord.x !== undefined || animRecord.y !== undefined)) {
      throw new Error(`${label}.animations cannot combine "position" with separate "x" or "y" tracks.`);
    }
    if (animRecord.position !== undefined
      && typeof animRecord.position === "object" && animRecord.position !== null
      && (animRecord.position as { readonly type?: unknown }).type === "vec3"
      && animRecord.z !== undefined) {
      throw new Error(`${label}.animations cannot combine vec3 "position" with a separate "z" track.`);
    }
    if (animRecord.scale !== undefined && (animRecord.scaleX !== undefined || animRecord.scaleY !== undefined)) {
      throw new Error(`${label}.animations cannot combine "scale" with separate "scaleX" or "scaleY" tracks.`);
    }
    if (animRecord.size !== undefined && (animRecord.width !== undefined || animRecord.height !== undefined)) {
      throw new Error(`${label}.animations cannot combine "size" with separate "width" or "height" tracks.`);
    }
    if (animRecord.content !== undefined && (animRecord.contentX !== undefined || animRecord.contentY !== undefined)) {
      throw new Error(`${label}.animations cannot combine "content" with separate "contentX" or "contentY" tracks.`);
    }
    if (animRecord.anchor !== undefined && (animRecord.anchorX !== undefined || animRecord.anchorY !== undefined)) {
      throw new Error(`${label}.animations cannot combine "anchor" with separate "anchorX" or "anchorY" tracks.`);
    }
    for (const [prop, track] of Object.entries(value.animations)) {
      if (track === undefined) continue;
      const property = prop as NlePictureAnimatedProperty;
      if (property === "position") {
        assertNleAnimatedTrack(track, `${label}.animations.position`, { expectedType: ["vec2", "vec3"], allowEndEdge: true, allowAutoOrient: true });
        continue;
      }
      if (property === "size") {
        assertNleAnimatedTrack(track, `${label}.animations.size`, { expectedType: "vec2", allowEndEdge: true, bounds: { exclusiveMin: 0 } });
        continue;
      }
      if (property === "content") {
        assertNleAnimatedTrack(track, `${label}.animations.content`, { expectedType: "vec2", allowEndEdge: true, bounds: { min: 0, max: 1 } });
        continue;
      }
      if (property === "anchor") {
        assertNleAnimatedTrack(track, `${label}.animations.anchor`, { expectedType: "vec2", allowEndEdge: true });
        continue;
      }
      if (property === "scale") {
        assertNleAnimatedTrack(track, `${label}.animations.scale`, { expectedType: "vec2", allowEndEdge: true, bounds: { min: 0 } });
        continue;
      }
      const bounds = property === "opacity"
        ? { min: 0, max: 1 }
        : property === "width" || property === "height"
          ? { exclusiveMin: 0 }
          : property === "contentX" || property === "contentY"
            ? { min: 0, max: 1 }
            : property === "cropLeft" || property === "cropTop" || property === "cropRight" || property === "cropBottom"
              ? { min: 0, exclusiveMax: 1 }
              : property === "scaleX" || property === "scaleY"
                ? { min: 0 }
                : property === "perspective"
                  ? { min: 1 }
                  : undefined;
      assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "number", allowEndEdge: true, ...(bounds === undefined ? {} : { bounds }) });
    }
  }
  if (value.processes !== undefined) assertPictureProcesses(value.processes, duration, `${label}.processes`);
}

function assertCompositionSourceWindow(
  sourceWindow: unknown,
  sourceTime: unknown,
  duration: ExactTemporalValue,
  label: string,
): void {
  let sourceClock = duration;
  if (sourceWindow !== undefined) {
    record(sourceWindow, `${label}.sourceWindow`);
    onlyKeys(sourceWindow, ["start", "duration", "boundaries"], `${label}.sourceWindow`);
    assertNonNegativeTime(sourceWindow.start, `${label}.sourceWindow.start`);
    assertPositiveTime(sourceWindow.duration, `${label}.sourceWindow.duration`);
    assert(compareExactTemporalValues(addExactTemporalValues(sourceWindow.start, sourceClock), sourceWindow.duration) <= 0,
      `${label}.sourceWindow lies outside its source clock.`);
    sourceClock = sourceWindow.duration;
  }
  assertTimeMapping(sourceTime, sourceClock, `${label}.sourceTime`);
  if (sourceWindow !== undefined) {
    const window = sourceWindow as NleCompositionSourceWindow;
    const { pieces } = sourceTime as NleTimeMapping;
    if (window.boundaries !== undefined) {
      assert(Array.isArray(window.boundaries) && window.boundaries.length > 0, `${label}.sourceWindow.boundaries must be a nonempty list.`);
      let previous = exactTemporalZero();
      for (const at of window.boundaries) {
        assertPositiveTime(at, `${label}.sourceWindow boundary`);
        assert(compareExactTemporalValues(previous, at) < 0 && compareExactTemporalValues(at, window.duration) < 0
          && pieces.some(piece => compareExactTemporalValues(piece.target.start, at) === 0)
          && pieces.some(piece => compareExactTemporalValues(piece.target.end, at) === 0),
        `${label}.sourceWindow boundaries must be ordered joins between source-time pieces.`);
        previous = at;
      }
    }
  }
}

function assertPictureItem(
  value: unknown,
  container: { readonly kind: "track"; readonly track: NlePictureTrack } | { readonly kind: "signal"; readonly signal: NlePictureSignalTrack },
  ids: Set<string>,
): asserts value is NlePictureItem {
  const containerLabel = container.kind === "track" ? `Track ${container.track.id}` : `Signal Track ${container.signal.id}`;
  record(value, `NLE Picture Item on ${containerLabel}`);
  const label = `NLE Item ${String(value.id)}`;
  const common = ["id", "name", "kind", "start", "duration", "enabled"];
  assert(value.kind === "present" || value.kind === "adjust", `${label}.kind is invalid.`);
  if (value.kind === "adjust") {
    assert(container.kind === "track", `${label} cannot place an Adjust on offscreen Signal Track ${container.kind === "signal" ? container.signal.id : ""}.`);
    onlyKeys(value, [...common, "processes", "opacity", "blendMode", "animations", "mask"], label);
  } else {
    assert(value.source === "media" || value.source === "component" || value.source === "composition",
      `${label}.source is invalid.`);
    const present = [...common, "source", "sourceTime", "picture"];
    onlyKeys(value, value.source === "media"
      ? [...present, "asset", "reconstruction"]
      : value.source === "component"
        ? [...present, "component", "parameters", "parameterRefs", "assets", "pictureInputs", "animations", "sourceSize", "sourceDuration"]
        : [...present, "composition", "sourceWindow"], label);
  }
  identity(value.id, `${label}.id`);
  assert(!ids.has(value.id), `NLE Project repeats Item ${value.id}.`);
  ids.add(value.id);
  if (value.name !== undefined) text(value.name, `${label}.name`);
  assertNonNegativeTime(value.start, `${label}.start`);
  assertPositiveTime(value.duration, `${label}.duration`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  if (value.kind === "adjust") {
    assertPictureProcesses(value.processes, value.duration as ExactTemporalValue, `${label}.processes`);
    if (value.opacity !== undefined) assertUnitInterval(value.opacity, `${label}.opacity`);
    if (value.blendMode !== undefined) {
      assert(typeof value.blendMode === "string" && nlePictureBlendModes.includes(value.blendMode as NlePictureBlendMode),
        `${label}.blendMode must be a valid Picture blend mode.`);
    }
    if (value.animations !== undefined) {
      record(value.animations, `${label}.animations`);
      onlyKeys(value.animations, ["opacity"], `${label}.animations`);
      if (value.animations.opacity !== undefined) {
        assertNleAnimatedTrack(value.animations.opacity, `${label}.animations.opacity`, {
          expectedType: "number", allowEndEdge: true, bounds: { min: 0, max: 1 },
        });
      }
    }
    if (value.mask !== undefined) assertEffectMask(value.mask, value.duration as ExactTemporalValue, `${label}.mask`);
    return;
  }
  assertPictureAppearance(value.picture, value.duration as ExactTemporalValue, `${label}.picture`);
  if (value.source === "media") {
    assertTimeMapping(value.sourceTime, value.duration as ExactTemporalValue, `${label}.sourceTime`);
    assertMediaReference(value.asset, `${label}.asset`);
    if (value.reconstruction !== undefined) assertReconstruction(value.reconstruction, `${label}.reconstruction`);
  } else if (value.source === "component") {
    assertTimeMapping(value.sourceTime, value.duration as ExactTemporalValue, `${label}.sourceTime`);
    record(value.component, `${label}.component`);
    onlyKeys(value.component, ["package", "symbol"], `${label}.component`);
    assertPackageSymbol(value.component as NleComponentItem["component"], `${label}.component`);
    record(value.parameters, `${label}.parameters`);
    assertImplementationBinding({
      implementation: value.component as NleComponentItem["component"],
      parameters: value.parameters,
    }, label);
    if (value.parameterRefs !== undefined) assertParameterRefs(value.parameterRefs, `${label}.parameterRefs`);
    if (value.assets !== undefined) assertAssetInputs(value.assets, `${label}.assets`);
    if (value.pictureInputs !== undefined) {
      const existingAssets = value.assets as Readonly<Record<string, unknown>> | undefined;
      assertPictureInputs(value.pictureInputs, value.duration as ExactTemporalValue, `${label}.pictureInputs`, {
        ...(existingAssets === undefined ? {} : { existingAssetPorts: existingAssets }),
      });
    }
    if (value.animations !== undefined) assertNleAnimationMap(value.animations, `${label}.animations`, { allowEndEdge: true });
    if (value.sourceSize !== undefined) {
      record(value.sourceSize, `${label}.sourceSize`);
      onlyKeys(value.sourceSize, ["width", "height"], `${label}.sourceSize`);
      assert(typeof value.sourceSize.width === "number" && Number.isFinite(value.sourceSize.width) && value.sourceSize.width > 0,
        `${label}.sourceSize.width must be finite and positive.`);
      assert(typeof value.sourceSize.height === "number" && Number.isFinite(value.sourceSize.height) && value.sourceSize.height > 0,
        `${label}.sourceSize.height must be finite and positive.`);
    }
    if (value.sourceDuration !== undefined) assertPositiveTime(value.sourceDuration, `${label}.sourceDuration`);
  } else {
    identity(value.composition, `${label}.composition`);
    assertCompositionSourceWindow(value.sourceWindow, value.sourceTime, value.duration as ExactTemporalValue, label);
  }
}

function assertAudioItem(value: unknown, track: NleAudioTrack, ids: Set<string>): asserts value is NleAudioItem {
  record(value, `NLE Audio Item on Track ${track.id}`);
  const label = `NLE Audio Item ${String(value.id)}`;
  assert(value.kind === "present", `${label}.kind must be present.`);
  assert(value.source === "media" || value.source === "composition", `${label}.source must be media or composition.`);
  const common = ["id", "name", "kind", "source", "start", "duration", "enabled", "sourceTime", "gain", "pan", "animations", "processes"];
  onlyKeys(value, value.source === "media" ? [...common, "asset", "audioStream"] : [...common, "composition", "sourceWindow"], label);
  identity(value.id, `${label}.id`);
  assert(!ids.has(value.id), `NLE Project repeats Item ${value.id}.`);
  ids.add(value.id);
  if (value.name !== undefined) text(value.name, `${label}.name`);
  assertNonNegativeTime(value.start, `${label}.start`);
  assertPositiveTime(value.duration, `${label}.duration`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  if (value.gain !== undefined) assertAudioGain(value.gain, `${label}.gain`);
  if (value.pan !== undefined) assertAudioPan(value.pan, `${label}.pan`);
  if (value.animations !== undefined) assertAudioAnimations(value.animations, `${label}.animations`, true);
  if (value.processes !== undefined) assertAudioItemProcesses(value.processes, value.duration as ExactTemporalValue, `${label}.processes`);
  if (value.source === "media") {
    assertTimeMapping(value.sourceTime, value.duration as ExactTemporalValue, `${label}.sourceTime`);
    assertMediaReference(value.asset, `${label}.asset`);
    if (value.audioStream !== undefined) {
      assert(typeof value.audioStream === "number" && Number.isSafeInteger(value.audioStream) && value.audioStream >= 0,
        `${label}.audioStream must be a non-negative integer.`);
    }
  } else {
    identity(value.composition, `${label}.composition`);
    assertCompositionSourceWindow(value.sourceWindow, value.sourceTime, value.duration as ExactTemporalValue, label);
  }
}

function assertDisjointTrackItems(items: readonly NleTimelineItemBase[], trackId: string): void {
  const ordered = items.toSorted((left, right) => compareExactTemporalValues(left.start, right.start));
  for (let index = 1; index < ordered.length; index++) {
    const before = ordered[index - 1]!;
    const after = ordered[index]!;
    assert(compareExactTemporalValues(nleItemEnd(before), after.start) <= 0,
      `NLE Track ${trackId} has intersecting Items ${before.id} and ${after.id}.`);
  }
}

function assertRigAnimations(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, nleRigAnimatedProperties, label);
  const animRecord = value as Readonly<Record<string, unknown>>;
  if (animRecord.position !== undefined && (animRecord.x !== undefined || animRecord.y !== undefined)) {
    throw new Error(`${label} cannot combine "position" with separate "x" or "y" tracks.`);
  }
  if (animRecord.position !== undefined
    && typeof animRecord.position === "object" && animRecord.position !== null
    && (animRecord.position as { readonly type?: unknown }).type === "vec3"
    && animRecord.z !== undefined) {
    throw new Error(`${label} cannot combine vec3 "position" with a separate "z" track.`);
  }
  if (animRecord.scale !== undefined && (animRecord.scaleX !== undefined || animRecord.scaleY !== undefined)) {
    throw new Error(`${label} cannot combine "scale" with separate "scaleX" or "scaleY" tracks.`);
  }
  if (animRecord.scale !== undefined
    && typeof animRecord.scale === "object" && animRecord.scale !== null
    && (animRecord.scale as { readonly type?: unknown }).type === "vec3"
    && animRecord.scaleZ !== undefined) {
    throw new Error(`${label} cannot combine vec3 "scale" with a separate "scaleZ" track.`);
  }
  for (const [prop, track] of Object.entries(value)) {
    if (track === undefined) continue;
    const property = prop as NleRigAnimatedProperty;
    if (property === "position") {
      assertNleAnimatedTrack(track, `${label}.position`, { expectedType: ["vec2", "vec3"], allowEndEdge: true, allowAutoOrient: true });
      continue;
    }
    if (property === "scale") {
      assertNleAnimatedTrack(track, `${label}.scale`, { expectedType: ["vec2", "vec3"], allowEndEdge: true, bounds: { min: 0 } });
      continue;
    }
    const bounds = property === "scaleX" || property === "scaleY" || property === "scaleZ" ? { min: 0 } : undefined;
    assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: "number", allowEndEdge: true, ...(bounds === undefined ? {} : { bounds }) });
  }
}

function assertPictureRigItem(value: unknown, rig: NlePictureRigTrack, itemIds: Set<string>): asserts value is NlePictureRigItem {
  record(value, `NLE Picture Rig Item on Rig ${rig.id}`);
  const label = `NLE Rig Item ${String(value.id)}`;
  onlyKeys(value, ["id", "name", "kind", "start", "duration", "enabled", "transform", "animations"], label);
  assert(value.kind === "rig", `${label}.kind must be rig.`);
  identity(value.id, `${label}.id`);
  assert(!itemIds.has(value.id), `NLE Project repeats Item ${value.id}.`);
  itemIds.add(value.id);
  if (value.name !== undefined) text(value.name, `${label}.name`);
  assertNonNegativeTime(value.start, `${label}.start`);
  assertPositiveTime(value.duration, `${label}.duration`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  assertNleRigTransform(value.transform, `${label}.transform`);
  if (value.animations !== undefined) assertRigAnimations(value.animations, `${label}.animations`);
}

function assertPictureRigTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureRigTrack {
  record(value, "NLE Picture Rig Track");
  onlyKeys(value, ["id", "name", "enabled", "items"], "NLE Picture Rig Track");
  identity(value.id, "NLE Picture Rig Track.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track, Signal or Rig ${value.id}.`);
  trackIds.add(value.id);
  if (value.name !== undefined) text(value.name, `NLE Picture Rig Track ${value.id}.name`);
  assert(typeof value.enabled === "boolean", `NLE Picture Rig Track ${value.id}.enabled must be boolean.`);
  assert(Array.isArray(value.items), `NLE Picture Rig Track ${value.id}.items must be an array.`);
  const rig = value as unknown as NlePictureRigTrack;
  for (const item of value.items) assertPictureRigItem(item, rig, itemIds);
  assertDisjointTrackItems(value.items as NlePictureRigItem[], value.id);
}

function assertPictureRigGraph(composition: NleComposition): void {
  const declaredIds = new Set((composition.picture.rigs ?? []).map(rig => rig.id));
  const dependencies = new Map<string, Set<string>>();
  for (const id of declaredIds) dependencies.set(id, new Set());

  forEachNlePictureRigRef(composition, (owner) => {
    const target = owner.rig;
    assert(declaredIds.has(target),
      `NLE Composition ${composition.id} references undeclared Picture Rig Track ${target}.`);
    if (owner.kind === "rig") {
      const ownerRigId = owner.rigTrack.id;
      assert(target !== ownerRigId,
        `NLE Composition ${composition.id} Picture Rig Track ${ownerRigId} cannot parent to itself.`);
      dependencies.get(ownerRigId)!.add(target);
    }
  });

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, trail: readonly string[]): void => {
    if (visiting.has(id)) {
      throw new Error(`NLE Composition ${composition.id} Picture Rig parent graph contains a cycle: ${[...trail, id].join(" -> ")}.`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of dependencies.get(id) ?? []) visit(dep, [...trail, id]);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of dependencies.keys()) visit(id, []);
}

function assertStackAnimations(value: unknown, isolate: boolean, label: string): void {
  record(value, label);
  onlyKeys(value, isolate ? nleStackAnimatedProperties : nleRigAnimatedProperties, label);
  const animRecord = value as Readonly<Record<string, unknown>>;
  if (animRecord.position !== undefined && (animRecord.x !== undefined || animRecord.y !== undefined)) {
    throw new Error(`${label} cannot combine "position" with separate "x" or "y" tracks.`);
  }
  if (animRecord.position !== undefined
    && typeof animRecord.position === "object" && animRecord.position !== null
    && (animRecord.position as { readonly type?: unknown }).type === "vec3"
    && animRecord.z !== undefined) {
    throw new Error(`${label} cannot combine vec3 "position" with a separate "z" track.`);
  }
  if (animRecord.scale !== undefined && (animRecord.scaleX !== undefined || animRecord.scaleY !== undefined)) {
    throw new Error(`${label} cannot combine "scale" with separate "scaleX" or "scaleY" tracks.`);
  }
  if (animRecord.scale !== undefined
    && typeof animRecord.scale === "object" && animRecord.scale !== null
    && (animRecord.scale as { readonly type?: unknown }).type === "vec3"
    && animRecord.scaleZ !== undefined) {
    throw new Error(`${label} cannot combine vec3 "scale" with a separate "scaleZ" track.`);
  }
  for (const [prop, track] of Object.entries(value)) {
    if (track === undefined) continue;
    const property = prop as NleStackAnimatedProperty;
    if (property === "position") {
      assertNleAnimatedTrack(track, `${label}.position`, { expectedType: ["vec2", "vec3"], allowEndEdge: false, allowAutoOrient: true });
      continue;
    }
    if (property === "scale") {
      assertNleAnimatedTrack(track, `${label}.scale`, { expectedType: ["vec2", "vec3"], allowEndEdge: false, bounds: { min: 0 } });
      continue;
    }
    const bounds = property === "opacity"
      ? { min: 0, max: 1 }
      : property === "perspective"
        ? { min: 1 }
        : property === "scaleX" || property === "scaleY" || property === "scaleZ"
          ? { min: 0 }
          : undefined;
    assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: "number", allowEndEdge: false, ...(bounds === undefined ? {} : { bounds }) });
  }
}

function assertPictureStack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureStack {
  record(value, "NLE Picture Stack");
  assert(value.kind === "stack", "NLE Picture Stack.kind must be stack.");
  assert(typeof value.isolate === "boolean", "NLE Picture Stack.isolate must be boolean.");
  const isolate = value.isolate as boolean;
  onlyKeys(
    value,
    isolate
      ? ["kind", "id", "name", "enabled", "isolate", "transform", "clip", "motionBlur", "opacity", "blendMode", "animations", "processes", "mask", "tracks"]
      : ["kind", "id", "name", "enabled", "isolate", "transform", "animations", "tracks"],
    "NLE Picture Stack",
  );
  identity(value.id, "NLE Picture Stack.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track, Stack, Signal or Rig ${value.id}.`);
  trackIds.add(value.id);
  const label = `NLE Picture Stack ${value.id}`;
  if (value.name !== undefined) text(value.name, `${label}.name`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  if (value.transform !== undefined) assertNlePictureStackTransform(value.transform, `${label}.transform`);
  if (value.animations !== undefined) assertStackAnimations(value.animations, isolate, `${label}.animations`);
  if (isolate) {
    if (value.clip !== undefined) assertNlePictureClipRect(value.clip, `${label}.clip`);
    if (value.motionBlur !== undefined) assertNlePictureMotionBlur(value.motionBlur, `${label}.motionBlur`);
    if (value.opacity !== undefined) assertUnitInterval(value.opacity, `${label}.opacity`);
    if (value.blendMode !== undefined) {
      assert(typeof value.blendMode === "string" && nlePictureBlendModes.includes(value.blendMode as NlePictureBlendMode),
        `${label}.blendMode is invalid.`);
    }
    if (value.processes !== undefined) assertCompositionPictureProcesses(value.processes, `${label}.processes`);
    if (value.mask !== undefined) assertEffectMask(value.mask, undefined, `${label}.mask`);
  }
  assert(Array.isArray(value.tracks), `${label}.tracks must be an array.`);
  for (const child of value.tracks) assertPictureLayer(child, trackIds, itemIds);
}

export function assertNlePictureCameraTransform(value: unknown, label = "NLE Picture Camera"): asserts value is NlePictureCameraTransform {
  record(value, label);
  onlyKeys(
    value,
    ["x", "y", "z", "targetX", "targetY", "targetZ", "fov", "near", "far", "roll", "rotationX", "rotationY", "rotationZ", "parent"],
    label,
  );
  for (const name of ["x", "y", "z"] as const) {
    assert(typeof value[name] === "number" && Number.isFinite(value[name]), `${label}.${name} must be finite.`);
  }
  for (const name of ["targetX", "targetY", "targetZ", "roll", "rotationX", "rotationY", "rotationZ"] as const) {
    assert(value[name] === undefined || typeof value[name] === "number" && Number.isFinite(value[name]),
      `${label}.${name} must be finite.`);
  }
  if (value.fov !== undefined) {
    assert(typeof value.fov === "number" && Number.isFinite(value.fov) && value.fov > 0 && value.fov < 180,
      `${label}.fov must be finite in (0, 180).`);
  }
  const near = value.near === undefined ? 1 : value.near;
  if (value.near !== undefined) {
    assert(typeof value.near === "number" && Number.isFinite(value.near) && value.near > 0,
      `${label}.near must be finite and positive.`);
  }
  if (value.far !== undefined) {
    assert(typeof value.far === "number" && Number.isFinite(value.far) && value.far > (near as number),
      `${label}.far must be finite and greater than near.`);
  }
  if (value.parent !== undefined) identity(value.parent, `${label}.parent`);
}

function assertCameraAnimations(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, nleCameraAnimatedProperties, label);
  const animRecord = value as Readonly<Record<string, unknown>>;
  if (animRecord.position !== undefined && (animRecord.x !== undefined || animRecord.y !== undefined)) {
    throw new Error(`${label} cannot combine "position" with separate "x" or "y" tracks.`);
  }
  if (animRecord.position !== undefined
    && typeof animRecord.position === "object" && animRecord.position !== null
    && (animRecord.position as { readonly type?: unknown }).type === "vec3"
    && animRecord.z !== undefined) {
    throw new Error(`${label} cannot combine vec3 "position" with a separate "z" track.`);
  }
  if (animRecord.target !== undefined && (animRecord.targetX !== undefined || animRecord.targetY !== undefined)) {
    throw new Error(`${label} cannot combine "target" with separate "targetX" or "targetY" tracks.`);
  }
  if (animRecord.target !== undefined
    && typeof animRecord.target === "object" && animRecord.target !== null
    && (animRecord.target as { readonly type?: unknown }).type === "vec3"
    && animRecord.targetZ !== undefined) {
    throw new Error(`${label} cannot combine vec3 "target" with a separate "targetZ" track.`);
  }
  for (const [prop, track] of Object.entries(value)) {
    if (track === undefined) continue;
    const property = prop as NleCameraAnimatedProperty;
    if (property === "position" || property === "target") {
      assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: ["vec2", "vec3"], allowEndEdge: true });
      continue;
    }
    const bounds = property === "fov" ? { exclusiveMin: 0, exclusiveMax: 180 } : undefined;
    assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: "number", allowEndEdge: true, ...(bounds === undefined ? {} : { bounds }) });
  }
}

function assertPictureCameraItem(value: unknown, cameraTrack: NlePictureCameraTrack, itemIds: Set<string>): asserts value is NlePictureCameraItem {
  record(value, `NLE Camera Shot on Camera ${cameraTrack.id}`);
  const label = `NLE Camera Shot ${String(value.id)}`;
  onlyKeys(value, ["id", "name", "kind", "start", "duration", "enabled", "camera", "animations"], label);
  assert(value.kind === "camera", `${label}.kind must be camera.`);
  identity(value.id, `${label}.id`);
  assert(!itemIds.has(value.id), `NLE Project repeats Item ${value.id}.`);
  itemIds.add(value.id);
  if (value.name !== undefined) text(value.name, `${label}.name`);
  assertNonNegativeTime(value.start, `${label}.start`);
  assertPositiveTime(value.duration, `${label}.duration`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  assertNlePictureCameraTransform(value.camera, `${label}.camera`);
  if (value.animations !== undefined) assertCameraAnimations(value.animations, `${label}.animations`);
}

function assertPictureCameraTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureCameraTrack {
  record(value, "NLE Picture Camera Track");
  onlyKeys(value, ["id", "name", "enabled", "items"], "NLE Picture Camera Track");
  identity(value.id, "NLE Picture Camera Track.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track, Stack, Space, Camera, Signal or Rig ${value.id}.`);
  trackIds.add(value.id);
  if (value.name !== undefined) text(value.name, `NLE Picture Camera Track ${value.id}.name`);
  assert(typeof value.enabled === "boolean", `NLE Picture Camera Track ${value.id}.enabled must be boolean.`);
  assert(Array.isArray(value.items), `NLE Picture Camera Track ${value.id}.items must be an array.`);
  const cameraTrack = value as unknown as NlePictureCameraTrack;
  for (const item of value.items) assertPictureCameraItem(item, cameraTrack, itemIds);
  assertDisjointTrackItems(value.items as NlePictureCameraItem[], value.id);
}

function assertPictureSpace(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureSpace {
  record(value, "NLE Picture Space");
  assert(value.kind === "space", "NLE Picture Space.kind must be space.");
  onlyKeys(value, ["kind", "id", "name", "enabled", "camera", "tracks", "opacity", "blendMode", "motionBlur", "animations", "mask"], "NLE Picture Space");
  identity(value.id, "NLE Picture Space.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track, Stack, Space, Signal or Rig ${value.id}.`);
  trackIds.add(value.id);
  const label = `NLE Picture Space ${value.id}`;
  if (value.name !== undefined) text(value.name, `${label}.name`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  if (value.camera !== undefined) assertPictureCameraTrack(value.camera, trackIds, itemIds);
  if (value.opacity !== undefined) assertUnitInterval(value.opacity, `${label}.opacity`);
  if (value.blendMode !== undefined) {
    assert(typeof value.blendMode === "string" && nlePictureBlendModes.includes(value.blendMode as NlePictureBlendMode),
      `${label}.blendMode is invalid.`);
  }
  if (value.motionBlur !== undefined) assertNlePictureMotionBlur(value.motionBlur, `${label}.motionBlur`);
  if (value.animations !== undefined) {
    record(value.animations, `${label}.animations`);
    onlyKeys(value.animations, nleAdjustAnimatedProperties, `${label}.animations`);
    const opacityTrack = (value.animations as Readonly<Record<string, unknown>>).opacity;
    if (opacityTrack !== undefined) {
      assertNleAnimatedTrack(opacityTrack, `${label}.animations.opacity`, { expectedType: "number", allowEndEdge: false, bounds: { min: 0, max: 1 } });
    }
  }
  if (value.mask !== undefined) assertEffectMask(value.mask, undefined, `${label}.mask`);
  assert(Array.isArray(value.tracks), `${label}.tracks must be an array.`);
  for (const child of value.tracks) {
    assertPictureTrack(child, trackIds, itemIds);
    for (const item of child.items) {
      assert(item.kind === "present", `${label} Track ${child.id} cannot contain Adjust Item ${item.id}; place <adjust> outside <space>.`);
    }
  }
}

function assertPictureLayer(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureLayer {
  record(value, "NLE Picture Layer");
  if (value.kind === "stack") {
    assertPictureStack(value, trackIds, itemIds);
    return;
  }
  if (value.kind === "space") {
    assertPictureSpace(value, trackIds, itemIds);
    return;
  }
  assertPictureTrack(value, trackIds, itemIds);
}

function assertPictureTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureTrack {
  record(value, "NLE Picture Track");
  onlyKeys(value, ["kind", "id", "name", "enabled", "items"], "NLE Picture Track");
  assert(value.kind === "picture", `NLE Picture Track ${String(value.id)}.kind must be "picture".`);
  identity(value.id, "NLE Picture Track.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track ${value.id}.`);
  trackIds.add(value.id);
  if (value.name !== undefined) text(value.name, `NLE Picture Track ${value.id}.name`);
  assert(typeof value.enabled === "boolean", `NLE Picture Track ${value.id}.enabled must be boolean.`);
  assert(Array.isArray(value.items), `NLE Picture Track ${value.id}.items must be an array.`);
  const track = value as unknown as NlePictureTrack;
  const items = value.items as NlePictureItem[];
  for (const item of items) assertPictureItem(item, { kind: "track", track }, itemIds);
  if (items.some(item => item.kind === "present") && items.some(item => item.kind === "adjust")) {
    throw new Error(`NLE Picture Track ${value.id} cannot mix Present and Adjust Items.`);
  }
  assertDisjointTrackItems(items, value.id);
}

function assertPictureSignalTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureSignalTrack {
  record(value, "NLE Picture Signal Track");
  onlyKeys(value, ["id", "name", "enabled", "items"], "NLE Picture Signal Track");
  identity(value.id, "NLE Picture Signal Track.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track or Signal ${value.id}.`);
  trackIds.add(value.id);
  if (value.name !== undefined) text(value.name, `NLE Picture Signal Track ${value.id}.name`);
  assert(typeof value.enabled === "boolean", `NLE Picture Signal Track ${value.id}.enabled must be boolean.`);
  assert(Array.isArray(value.items), `NLE Picture Signal Track ${value.id}.items must be an array.`);
  const signal = value as unknown as NlePictureSignalTrack;
  for (const item of value.items) assertPictureItem(item, { kind: "signal", signal }, itemIds);
  assertDisjointTrackItems(value.items as NlePicturePresentItem[], value.id);
}

function assertPictureSignalGraph(composition: NleComposition): void {
  const declaredIds = new Set((composition.picture.signals ?? []).map(signal => signal.id));
  const dependencies = new Map<string, Set<string>>();
  for (const id of declaredIds) dependencies.set(id, new Set());

  forEachNlePictureInput(composition, (entry) => {
    if (entry.input.source !== "signal") return;
    const target = entry.input.signal;
    assert(declaredIds.has(target),
      `NLE Composition ${composition.id} references undeclared Picture Signal Track ${target}.`);
    if (entry.container?.kind === "signal") {
      const ownerId = entry.container.signal.id;
      assert(target !== ownerId,
        `NLE Composition ${composition.id} Picture Signal Track ${ownerId} cannot reference itself.`);
      dependencies.get(ownerId)!.add(target);
    }
  });

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, trail: readonly string[]): void => {
    if (visiting.has(id)) {
      throw new Error(`NLE Composition ${composition.id} Picture Signal graph contains a cycle: ${[...trail, id].join(" -> ")}.`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of dependencies.get(id) ?? []) visit(dep, [...trail, id]);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of dependencies.keys()) visit(id, []);
}

function assertValueChannels(value: unknown, compositionId: string): void {
  if (value === undefined) return;
  assert(Array.isArray(value), `NLE Composition ${compositionId}.values must be an array.`);
  const ids = new Set<string>();
  for (const entry of value) {
    const label = `NLE Composition ${compositionId} <val>`;
    record(entry, label);
    onlyKeys(entry, ["id", "name", "track"], label);
    identity(entry.id, `${label}.id`);
    assert(!ids.has(entry.id), `NLE Composition ${compositionId} repeats <val> ${entry.id}.`);
    ids.add(entry.id);
    if (entry.name !== undefined) text(entry.name, `NLE Composition ${compositionId} <val id="${entry.id}">.name`);
    assertNleAnimatedTrack(entry.track, `NLE Composition ${compositionId} <val id="${entry.id}">.track`, {
      allowEndEdge: false,
      allowRef: false,
      allowProject3d: false,
    });
  }
}

function builtInHostAnimationExpectation(
  host: NleAnimatedTrackHost,
): { readonly expectedTypes?: readonly NleAnimatedValueType[]; readonly bounds?: NleAnimatedBounds } {
  const prop = host.property;
  if (host.kind === "picture-item") {
    if (host.slot === "appearance") {
      if (host.item.kind === "adjust") return { expectedTypes: ["number"], bounds: { min: 0, max: 1 } };
      if (prop === "position") return { expectedTypes: ["vec2", "vec3"] };
      if (prop === "size") return { expectedTypes: ["vec2"], bounds: { exclusiveMin: 0 } };
      if (prop === "content") return { expectedTypes: ["vec2"], bounds: { min: 0, max: 1 } };
      if (prop === "anchor") return { expectedTypes: ["vec2"] };
      if (prop === "scale") return { expectedTypes: ["vec2"], bounds: { min: 0 } };
      const bounds: NleAnimatedBounds | undefined = prop === "opacity"
        ? { min: 0, max: 1 }
        : prop === "width" || prop === "height"
          ? { exclusiveMin: 0 }
          : prop === "contentX" || prop === "contentY"
            ? { min: 0, max: 1 }
            : prop === "cropLeft" || prop === "cropTop" || prop === "cropRight" || prop === "cropBottom"
              ? { min: 0, exclusiveMax: 1 }
              : prop === "scaleX" || prop === "scaleY"
                ? { min: 0 }
                : prop === "perspective"
                  ? { min: 1 }
                  : undefined;
      return { expectedTypes: ["number"], ...(bounds === undefined ? {} : { bounds }) };
    }
    if (host.slot === "mask") {
      if (/^paths\.[^.]+\.path$/u.test(prop)) return { expectedTypes: ["path"] };
      if (prop === "feather") return { expectedTypes: ["number"], bounds: { min: 0 } };
      if (prop === "opacity" || /^paths\.[^.]+\.opacity$/u.test(prop)) return { expectedTypes: ["number"], bounds: { min: 0, max: 1 } };
      return { expectedTypes: ["number"] };
    }
    return {};
  }
  if (host.kind === "stack") {
    if (host.slot === "transform") {
      if (prop === "position") return { expectedTypes: ["vec2", "vec3"] };
      if (prop === "scale") return { expectedTypes: ["vec2", "vec3"], bounds: { min: 0 } };
      const bounds: NleAnimatedBounds | undefined = prop === "opacity"
        ? { min: 0, max: 1 }
        : prop === "scaleX" || prop === "scaleY" || prop === "scaleZ"
          ? { min: 0 }
          : prop === "perspective"
            ? { min: 1 }
            : undefined;
      return { expectedTypes: ["number"], ...(bounds === undefined ? {} : { bounds }) };
    }
    if (host.slot === "mask") {
      if (/^paths\.[^.]+\.path$/u.test(prop)) return { expectedTypes: ["path"] };
      if (prop === "feather") return { expectedTypes: ["number"], bounds: { min: 0 } };
      if (prop === "opacity" || /^paths\.[^.]+\.opacity$/u.test(prop)) return { expectedTypes: ["number"], bounds: { min: 0, max: 1 } };
      return { expectedTypes: ["number"] };
    }
    return {};
  }
  if (host.kind === "space") {
    if (host.slot === "appearance") return { expectedTypes: ["number"], bounds: { min: 0, max: 1 } };
    if (/^paths\.[^.]+\.path$/u.test(prop)) return { expectedTypes: ["path"] };
    if (prop === "feather") return { expectedTypes: ["number"], bounds: { min: 0 } };
    if (prop === "opacity" || /^paths\.[^.]+\.opacity$/u.test(prop)) return { expectedTypes: ["number"], bounds: { min: 0, max: 1 } };
    return { expectedTypes: ["number"] };
  }
  if (host.kind === "rig") {
    if (prop === "position") return { expectedTypes: ["vec2", "vec3"] };
    if (prop === "scale") return { expectedTypes: ["vec2", "vec3"], bounds: { min: 0 } };
    const bounds: NleAnimatedBounds | undefined = prop === "scaleX" || prop === "scaleY" || prop === "scaleZ" ? { min: 0 } : undefined;
    return { expectedTypes: ["number"], ...(bounds === undefined ? {} : { bounds }) };
  }
  if (host.kind === "camera") {
    if (prop === "position" || prop === "target") return { expectedTypes: ["vec2", "vec3"] };
    const bounds: NleAnimatedBounds | undefined = prop === "fov" ? { exclusiveMin: 0, exclusiveMax: 180 } : undefined;
    return { expectedTypes: ["number"], ...(bounds === undefined ? {} : { bounds }) };
  }
  if (host.kind === "audio-item" || host.kind === "audio-track" || host.kind === "audio-bus") {
    if (host.slot === "appearance") {
      return { expectedTypes: ["number"], bounds: prop === "gain" ? { min: 0 } : { min: -1, max: 1 } };
    }
    if (host.slot === "send") {
      return { expectedTypes: ["number"], bounds: { min: 0 } };
    }
    return {};
  }
  return {};
}

function assertBoundsSatisfied(
  range: { readonly min: number; readonly max: number },
  bounds: NleAnimatedBounds,
  label: string,
): void {
  if (bounds.min !== undefined && range.min < bounds.min - 1e-9) {
    throw new Error(`${label} evaluates below minimum ${bounds.min} (min=${range.min}).`);
  }
  if (bounds.exclusiveMin !== undefined && range.min <= bounds.exclusiveMin) {
    throw new Error(`${label} must evaluate strictly above ${bounds.exclusiveMin} (min=${range.min}).`);
  }
  if (bounds.max !== undefined && range.max > bounds.max + 1e-9) {
    throw new Error(`${label} evaluates above maximum ${bounds.max} (max=${range.max}).`);
  }
  if (bounds.exclusiveMax !== undefined && range.max >= bounds.exclusiveMax) {
    throw new Error(`${label} must evaluate strictly below ${bounds.exclusiveMax} (max=${range.max}).`);
  }
}

function assertCompositionValuesAndProjections(composition: NleComposition): void {
  const valsById = new Map<string, NleKeyframeAnimatedTrack>(
    (composition.values ?? []).map(val => [val.id, val.track] as const),
  );
  const resolveVal = (id: string) => valsById.get(id);
  const zero = exactTemporalZero();

  forEachNleValRef(composition, (entry) => {
    const valTrack = valsById.get(entry.ref);
    assert(valTrack !== undefined,
      `${entry.label} references undeclared <val id="${entry.ref}"> in Composition ${composition.id}.`);
    const valType = nleAnimatedTrackType(valTrack);
    const { track } = entry;
    if (track.component !== undefined) {
      if (track.component === "z") {
        assert(valType === "vec3",
          `${entry.label} extracts component "z" from <val id="${entry.ref}"> of type "${valType}" (requires vec3).`);
      } else {
        assert(valType === "vec2" || valType === "vec3",
          `${entry.label} extracts component "${track.component}" from <val id="${entry.ref}"> of type "${valType}" (requires vec2 or vec3).`);
      }
    }
    const resolvedType: NleAnimatedValueType = track.component !== undefined ? "number" : valType;
    if (track.type !== undefined) {
      assert(track.type === resolvedType,
        `${entry.label} declares type "${track.type}" but <val id="${entry.ref}"> resolves to "${resolvedType}".`);
    }
    const isNumericOrVec = resolvedType === "number" || resolvedType === "vec2" || resolvedType === "vec3";
    if (track.scale !== undefined || track.offset !== undefined || track.min !== undefined || track.max !== undefined) {
      assert(isNumericOrVec,
        `${entry.label} affine remap/clamp requires a numeric or vector <val> (got "${resolvedType}").`);
      const dims = resolvedType === "number" ? 1 : resolvedType === "vec2" ? 2 : 3;
      if (Array.isArray(track.scale)) {
        const scaleTuple = track.scale as readonly number[];
        assert(dims > 1 && scaleTuple.length === dims,
          `${entry.label}.scale tuple length ${scaleTuple.length} does not match "${resolvedType}".`);
      }
      if (Array.isArray(track.offset)) {
        const offsetTuple = track.offset as readonly number[];
        assert(dims > 1 && offsetTuple.length === dims,
          `${entry.label}.offset tuple length ${offsetTuple.length} does not match "${resolvedType}".`);
      }
    }
    if ("autoOrient" in track && (track as { readonly autoOrient?: boolean }).autoOrient === true) {
      assert(resolvedType === "vec2" || resolvedType === "vec3",
        `${entry.label}.autoOrient requires a vec2 or vec3 <val> (got "${resolvedType}").`);
    }
    // Check vec3 position vs separate z conflict when position uses a vec3 <val> ref.
    if (entry.property === "position" && resolvedType === "vec3") {
      const hostAnims = entry.kind === "picture-item" && entry.slot === "appearance" && entry.item.kind === "present"
        ? entry.item.picture.animations
        : entry.kind === "stack" && entry.slot === "transform"
          ? entry.stack.animations
          : entry.kind === "rig"
            ? entry.item.animations
            : entry.kind === "camera"
              ? entry.item.animations
              : undefined;
      if (hostAnims !== undefined && (hostAnims as Readonly<Record<string, unknown>>).z !== undefined) {
        throw new Error(`${entry.label} cannot combine vec3 <val> "position" with a separate "z" track.`);
      }
    }
    const expect = builtInHostAnimationExpectation(entry);
    if (expect.expectedTypes !== undefined) {
      assert(expect.expectedTypes.includes(resolvedType),
        `${entry.label} resolves to "${resolvedType}" from <val id="${entry.ref}">, expected ${expect.expectedTypes.join(" or ")}.`);
    }
    if (expect.bounds !== undefined) {
      if (resolvedType === "number") {
        const range = computeNleNumberTrackBounds(track as NleNumberAnimatedTrack, zero, { resolveVal });
        assertBoundsSatisfied(range, expect.bounds, entry.label);
      } else if (resolvedType === "vec2" || resolvedType === "vec3") {
        const ranges = computeNleSpatialTrackBounds(track as NleVec2AnimatedTrack | NleVec3AnimatedTrack, zero, { resolveVal });
        for (const [axis, range] of ranges.entries()) {
          assertBoundsSatisfied(range, expect.bounds, `${entry.label}[${axis}]`);
        }
      }
    }
  });

  // Validate 3D -> 2D point projections and build acyclic <space> dependency graph.
  const spaces = flattenNlePictureSpaces(composition.picture.tracks);
  const spacesById = new Map(spaces.map(space => [space.id, space] as const));
  const rigsById = new Map((composition.picture.rigs ?? []).map(rig => [rig.id, rig] as const));
  const spaceTargets = new Map<string, Set<string>>();
  for (const space of spaces) {
    const ids = new Set<string>();
    for (const track of space.tracks) {
      for (const item of track.items) {
        if (item.kind === "present") ids.add(item.id);
      }
    }
    spaceTargets.set(space.id, ids);
  }

  // Map each stack ID to the set of spaces contained inside it (for cycle detection when an outer stack projects a contained space).
  const stackContainedSpaces = new Map<string, Set<string>>();
  const collectContainedSpaces = (layers: readonly NlePictureLayer[]): Set<string> => {
    const result = new Set<string>();
    for (const layer of layers) {
      if (isNlePictureSpace(layer)) {
        result.add(layer.id);
      } else if (isNlePictureStack(layer)) {
        const inner = collectContainedSpaces(layer.tracks);
        stackContainedSpaces.set(layer.id, inner);
        for (const id of inner) result.add(id);
      }
    }
    return result;
  };
  collectContainedSpaces(composition.picture.tracks);

  // Map each rig ID to the set of spaces that depend on it (transitively through rig parent chains, cameras, space surfaces, and stacks containing spaces).
  const rigToParents = new Map<string, Set<string>>();
  for (const rig of composition.picture.rigs ?? []) {
    const parents = new Set<string>();
    for (const item of rig.items) {
      if (item.transform.parent !== undefined) parents.add(item.transform.parent);
    }
    rigToParents.set(rig.id, parents);
  }
  const rigFeedsSpaces = new Map<string, Set<string>>();
  const markRigFeedsSpace = (rigId: string, spaceId: string) => {
    const seen = new Set<string>();
    const stack = [rigId];
    while (stack.length > 0) {
      const curr = stack.pop()!;
      if (seen.has(curr)) continue;
      seen.add(curr);
      const set = rigFeedsSpaces.get(curr) ?? new Set<string>();
      set.add(spaceId);
      rigFeedsSpaces.set(curr, set);
      for (const p of rigToParents.get(curr) ?? []) stack.push(p);
    }
  };
  for (const space of spaces) {
    for (const shot of space.camera?.items ?? []) {
      if (shot.camera.parent !== undefined) markRigFeedsSpace(shot.camera.parent, space.id);
    }
    for (const track of space.tracks) {
      for (const item of track.items) {
        if (item.kind === "present" && item.picture.transform?.parent !== undefined) {
          markRigFeedsSpace(item.picture.transform.parent, space.id);
        }
      }
    }
  }
  const markStackRigs = (layers: readonly NlePictureLayer[]) => {
    for (const layer of layers) {
      if (!isNlePictureStack(layer)) continue;
      const contained = stackContainedSpaces.get(layer.id);
      if (contained !== undefined && layer.transform?.parent !== undefined) {
        for (const spaceId of contained) markRigFeedsSpace(layer.transform.parent, spaceId);
      }
      markStackRigs(layer.tracks);
    }
  };
  markStackRigs(composition.picture.tracks);

  const spaceDeps = new Map<string, Set<string>>();
  const addSpaceDep = (dependentSpace: string, projectedSpace: string) => {
    const set = spaceDeps.get(dependentSpace) ?? new Set<string>();
    set.add(projectedSpace);
    spaceDeps.set(dependentSpace, set);
  };

  forEachNlePointProjectionRef(composition, (entry) => {
    assert(entry.medium === "picture",
      `${entry.label} cannot use 3D point projection on an Audio host.`);
    assert(spacesById.has(entry.projectSpace),
      `${entry.label} references undeclared Picture Space "${entry.projectSpace}" in Composition ${composition.id}.`);
    if (entry.projectTarget !== undefined) {
      assert(spaceTargets.get(entry.projectSpace)?.has(entry.projectTarget) === true,
        `${entry.label} projectTarget "${entry.projectTarget}" is not a Picture Present inside Space "${entry.projectSpace}".`);
    }
    if (entry.projectRig !== undefined) {
      assert(rigsById.has(entry.projectRig),
        `${entry.label} projectRig "${entry.projectRig}" references undeclared Rig Track in Composition ${composition.id}.`);
    }
    // Register space dependency edges for cycle detection.
    if (entry.kind === "camera" || entry.kind === "space") {
      addSpaceDep(entry.enclosingSpace, entry.projectSpace);
    } else if (entry.kind === "picture-item" && entry.enclosingSpace !== undefined) {
      addSpaceDep(entry.enclosingSpace, entry.projectSpace);
    } else if (entry.kind === "rig") {
      for (const fedSpace of rigFeedsSpaces.get(entry.rigTrack.id) ?? []) {
        addSpaceDep(fedSpace, entry.projectSpace);
      }
    } else if (entry.kind === "stack") {
      for (const containedSpace of stackContainedSpaces.get(entry.stack.id) ?? []) {
        addSpaceDep(containedSpace, entry.projectSpace);
      }
    }
  });

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visitSpace = (id: string, trail: readonly string[]): void => {
    if (visiting.has(id)) {
      throw new Error(`NLE Composition ${composition.id} 3D point projection graph contains a cycle: ${[...trail, id].join(" -> ")}.`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of spaceDeps.get(id) ?? []) visitSpace(dep, [...trail, id]);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of spaceDeps.keys()) visitSpace(id, []);
}

function assertAudioTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NleAudioTrack {
  record(value, "NLE Audio Track");
  onlyKeys(value, ["kind", "id", "name", "enabled", "audioBus", "gain", "pan", "animations", "sends", "processes", "items"], "NLE Audio Track");
  assert(value.kind === "audio", `NLE Audio Track ${String(value.id)}.kind must be "audio".`);
  identity(value.id, "NLE Audio Track.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track ${value.id}.`);
  trackIds.add(value.id);
  if (value.name !== undefined) text(value.name, `NLE Audio Track ${value.id}.name`);
  assert(typeof value.enabled === "boolean", `NLE Audio Track ${value.id}.enabled must be boolean.`);
  if (value.audioBus !== undefined) identity(value.audioBus, `NLE Audio Track ${value.id}.audioBus`);
  if (value.gain !== undefined) assertAudioGain(value.gain, `NLE Audio Track ${value.id}.gain`);
  if (value.pan !== undefined) assertAudioPan(value.pan, `NLE Audio Track ${value.id}.pan`);
  if (value.animations !== undefined) assertAudioAnimations(value.animations, `NLE Audio Track ${value.id}.animations`, false);
  if (value.sends !== undefined) assertAudioSends(value.sends, `NLE Audio Track ${value.id}.sends`);
  if (value.processes !== undefined) assertAudioTrackProcesses(value.processes, `NLE Audio Track ${value.id}.processes`);
  assert(Array.isArray(value.items), `NLE Audio Track ${value.id}.items must be an array.`);
  for (const item of value.items) assertAudioItem(item, value as unknown as NleAudioTrack, itemIds);
  assertDisjointTrackItems(value.items as NleAudioItem[], value.id);
}

function assertRelationBinding(operator: unknown, parameters: unknown, label: string): void {
  record(operator, `${label}.operator`);
  onlyKeys(operator, ["package", "symbol"], `${label}.operator`);
  assertPackageSymbol(operator as NleOperatorCallBase["operator"], `${label}.operator`);
  record(parameters, `${label}.parameters`);
  assertImplementationBinding({
    implementation: operator as NleOperatorCallBase["operator"],
    parameters,
  }, label);
}

function assertCutWindowList<T extends { readonly id: string; readonly outgoing: string; readonly incoming: string; readonly duration: ExactTemporalValue }>(
  relations: readonly T[],
  located: ReadonlyMap<string, { readonly trackId: string; readonly item: NleItem }>,
  labelPrefix: string,
  addIdentity: (id: unknown, label: string) => asserts id is string,
  assertExtra: (value: T, left: NleItem, right: NleItem) => void,
): void {
  const outgoing = new Map<string, T>();
  const incoming = new Map<string, T>();
  for (const value of relations) {
    record(value, labelPrefix);
    addIdentity(value.id, `${labelPrefix} id`);
    identity(value.outgoing, `${labelPrefix} ${value.id}.outgoing`);
    identity(value.incoming, `${labelPrefix} ${value.id}.incoming`);
    const left = located.get(value.outgoing);
    const right = located.get(value.incoming);
    assert(left !== undefined && right !== undefined, `${labelPrefix} ${value.id} references a missing Item.`);
    assert(left.trackId === right.trackId, `${labelPrefix} ${value.id} Items must belong to one Track.`);
    assertExtra(value, left.item, right.item);
    assert(!outgoing.has(left.item.id), `NLE Item ${left.item.id} has multiple outgoing ${labelPrefix}s.`);
    assert(!incoming.has(right.item.id), `NLE Item ${right.item.id} has multiple incoming ${labelPrefix}s.`);
    outgoing.set(left.item.id, value);
    incoming.set(right.item.id, value);
    assert(compareExactTemporalValues(nleItemEnd(left.item), right.item.start) === 0,
      `${labelPrefix} ${value.id} requires adjacent Items at one cut.`);
    assertPositiveTime(value.duration, `${labelPrefix} ${value.id}.duration`);
    const window = nleTransitionWindow(right.item.start, value.duration);
    assert(compareExactTemporalValues(window.start, left.item.start) >= 0
      && compareExactTemporalValues(window.end, nleItemEnd(right.item)) <= 0,
    `${labelPrefix} ${value.id} must fit on both sides of its cut.`);
  }
  for (const [id, before] of incoming) {
    const after = outgoing.get(id);
    if (after === undefined) continue;
    const first = nleTransitionWindow(located.get(id)!.item.start, before.duration);
    const second = nleTransitionWindow(located.get(after.incoming)!.item.start, after.duration);
    assert(compareExactTemporalValues(first.end, second.start) <= 0,
      `${labelPrefix}s ${before.id} and ${after.id} intersect on Item ${id}.`);
  }
}

function assertAudioBuses(composition: NleComposition): void {
  const buses = composition.audio.buses;
  assert(Array.isArray(buses), `NLE Composition ${composition.id}.audio.buses must be an array.`);
  const declaredIds = new Set<string>();
  for (const raw of buses) {
    record(raw, `NLE Composition ${composition.id} Audio Bus`);
    onlyKeys(raw, ["id", "name", "enabled", "output", "gain", "pan", "animations", "sends", "processes"], `NLE Composition ${composition.id} Audio Bus`);
    identity(raw.id, `NLE Composition ${composition.id} Audio Bus.id`);
    assert(!declaredIds.has(raw.id), `NLE Composition ${composition.id} repeats Audio Bus ${raw.id}.`);
    declaredIds.add(raw.id);
    text(raw.name, `NLE Audio Bus ${raw.id}.name`);
    assert(typeof raw.enabled === "boolean", `NLE Audio Bus ${raw.id}.enabled must be boolean.`);
    if (raw.gain !== undefined) assertAudioGain(raw.gain, `NLE Audio Bus ${raw.id}.gain`);
    if (raw.pan !== undefined) assertAudioPan(raw.pan, `NLE Audio Bus ${raw.id}.pan`);
    if (raw.animations !== undefined) assertAudioAnimations(raw.animations, `NLE Audio Bus ${raw.id}.animations`, false);
    if (raw.id === defaultNleAudioBusId) {
      assert(raw.output === undefined, `NLE Audio Bus ${defaultNleAudioBusId} cannot declare an output Bus.`);
    } else if (raw.output !== undefined) {
      identity(raw.output, `NLE Audio Bus ${raw.id}.output`);
    }
    if (raw.sends !== undefined) assertAudioSends(raw.sends, `NLE Audio Bus ${raw.id}.sends`);
  }
  const knownBus = (id: string, label: string): void => {
    assert(id === defaultNleAudioBusId || declaredIds.has(id),
      `${label} references undeclared Audio Bus ${id} in Composition ${composition.id}.`);
  };
  for (const track of composition.audio.tracks) {
    if (track.audioBus !== undefined) knownBus(track.audioBus, `NLE Audio Track ${track.id}.audioBus`);
    for (const send of track.sends ?? []) knownBus(send.to, `NLE Audio Track ${track.id}.sends`);
  }

  const dependencies = new Map<string, Set<string>>();
  const depend = (id: string, on: string) => {
    if (!dependencies.has(on)) dependencies.set(on, new Set());
    const set = dependencies.get(id) ?? new Set<string>();
    set.add(on);
    dependencies.set(id, set);
  };

  for (const bus of buses) {
    if (bus.id !== defaultNleAudioBusId) {
      const target = bus.output ?? defaultNleAudioBusId;
      knownBus(target, `NLE Audio Bus ${bus.id}.output`);
      assert(target !== bus.id, `NLE Audio Bus ${bus.id} cannot route to itself.`);
      depend(target, bus.id);
    }
    for (const send of bus.sends ?? []) {
      knownBus(send.to, `NLE Audio Bus ${bus.id}.sends`);
      assert(send.to !== bus.id, `NLE Audio Bus ${bus.id} cannot send to itself.`);
      depend(send.to, bus.id);
    }
    if (bus.processes === undefined) continue;
    assert(Array.isArray(bus.processes), `NLE Audio Bus ${bus.id}.processes must be an array.`);
    const processIds = new Set<string>();
    for (const process of bus.processes) {
      const label = `NLE Audio Bus ${bus.id} Process`;
      record(process, label);
      onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "busInputs", "animations", "activeRange", "controlTime"], label);
      identity(process.id, `${label}.id`);
      assert(!processIds.has(process.id), `NLE Audio Bus ${bus.id} repeats Process ${process.id}.`);
      processIds.add(process.id);
      const procLabel = `${label} ${process.id}`;
      assertOperatorCallBase(process, procLabel);
      if (process.busInputs !== undefined) {
        record(process.busInputs, `${procLabel}.busInputs`);
        for (const [port, sourceBus] of Object.entries(process.busInputs)) {
          identity(port, `${procLabel}.busInputs port`);
          assert(port !== "signal", `${procLabel}.busInputs cannot rebind primary input signal.`);
          identity(sourceBus, `${procLabel}.busInputs.${port}`);
          knownBus(sourceBus, `${procLabel}.busInputs.${port}`);
          assert(sourceBus !== bus.id, `${procLabel} cannot read its own Audio Bus ${bus.id}.`);
          depend(bus.id, sourceBus);
        }
      }
      assertCompositionProcessClock(process, procLabel);
    }
  }

  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, trail: readonly string[]): void => {
    if (visiting.has(id)) {
      throw new Error(`NLE Composition ${composition.id} Audio Bus graph contains a cycle: ${[...trail, id].join(" -> ")}.`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of dependencies.get(id) ?? []) visit(dep, [...trail, id]);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of dependencies.keys()) visit(id, []);
}

function assertRelations(composition: NleComposition, localItemIds: Set<string>): void {
  const pictureLocated = new Map<string, { readonly trackId: string; readonly item: NlePictureItem }>();
  for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
    for (const item of track.items) pictureLocated.set(item.id, { trackId: track.id, item });
  }
  for (const signal of composition.picture.signals ?? []) {
    for (const item of signal.items) pictureLocated.set(item.id, { trackId: signal.id, item });
  }
  const audioLocated = new Map<string, { readonly trackId: string; readonly item: NleAudioItem }>();
  for (const track of composition.audio.tracks) {
    for (const item of track.items) audioLocated.set(item.id, { trackId: track.id, item });
  }
  const identities = new Set(localItemIds);
  const addIdentity: (id: unknown, label: string) => asserts id is string = (id, label) => {
    identity(id, label);
    assert(!identities.has(id), `${label} ${id} is duplicated in the NLE Project.`);
    identities.add(id);
  };

  const grouped = new Set<string>();
  for (const group of composition.groups) {
    record(group, "NLE Group");
    onlyKeys(group, ["id", "items"], "NLE Group");
    addIdentity(group.id, "NLE Group id");
    assert(Array.isArray(group.items) && group.items.length >= 2, `NLE Group ${group.id} requires at least two Items.`);
    for (const item of group.items) {
      identity(item, `NLE Group ${group.id} member`);
      assert(localItemIds.has(item), `NLE Group ${group.id} references missing Item ${item} in Composition ${composition.id}.`);
      assert(!grouped.has(item), `NLE Item ${item} must occur only once across the Groups of Composition ${composition.id}.`);
      grouped.add(item);
    }
  }

  const spaceItemIds = new Set<string>();
  for (const space of flattenNlePictureSpaces(composition.picture.tracks)) {
    for (const track of space.tracks) {
      for (const item of track.items) spaceItemIds.add(item.id);
    }
  }

  assertCutWindowList<NlePictureTransition>(
    composition.picture.transitions,
    pictureLocated,
    "NLE Transition",
    addIdentity,
    (value, left, right) => {
      onlyKeys(value, ["id", "name", "enabled", "outgoing", "incoming", "duration", "operator", "parameters", "parameterRefs", "assets", "pictureInputs", "animations"], "NLE Transition");
      if (value.name !== undefined) text(value.name, `NLE Transition ${value.id}.name`);
      if (value.enabled !== undefined) assert(typeof value.enabled === "boolean", `NLE Transition ${value.id}.enabled must be boolean.`);
      assert(left.kind === "present" && right.kind === "present", `NLE Transition ${value.id} requires Picture Present Items.`);
      assert(!spaceItemIds.has(left.id) && !spaceItemIds.has(right.id), `NLE Transition ${value.id} cannot span Items inside a 3D Picture Space.`);
      assertRelationBinding(value.operator, value.parameters, `NLE Transition ${value.id}`);
      if (value.parameterRefs !== undefined) assertParameterRefs(value.parameterRefs, `NLE Transition ${value.id}.parameterRefs`);
      if (value.assets !== undefined) assertAssetInputs(value.assets, `NLE Transition ${value.id}.assets`);
      if (value.pictureInputs !== undefined) {
        assertPictureInputs(value.pictureInputs, value.duration, `NLE Transition ${value.id}.pictureInputs`, {
          forbiddenPorts: ["outgoing", "incoming"],
          ...(value.assets === undefined ? {} : { existingAssetPorts: value.assets }),
        });
      }
      if (value.animations !== undefined) assertNleAnimationMap(value.animations, `NLE Transition ${value.id}.animations`, { allowEndEdge: true });
    },
  );

  assertCutWindowList<NleAudioCrossfade>(
    composition.audio.crossfades,
    audioLocated,
    "NLE Audio Crossfade",
    addIdentity,
    (value) => {
      onlyKeys(value, ["id", "enabled", "outgoing", "incoming", "duration", "curve"], "NLE Audio Crossfade");
      if (value.enabled !== undefined) assert(typeof value.enabled === "boolean", `NLE Audio Crossfade ${value.id}.enabled must be boolean.`);
      if (value.curve !== undefined) {
        assert(typeof value.curve === "string" && nleAudioCrossfadeCurves.includes(value.curve as NleAudioCrossfadeCurve),
          `NLE Audio Crossfade ${value.id}.curve must be equal-power or linear.`);
      }
    },
  );
}

export function assertNleProject(value: unknown): asserts value is NleProject {
  record(value, "NLE Project");
  onlyKeys(value, ["format", "id", "name", "rootComposition", "editRate", "compositions", "parameterRecords"],
    "NLE Project");
  assert(value.format === nleProjectFormat, `Unsupported NLE Project format: ${String(value.format)}.`);
  identity(value.id, "NLE Project.id");
  text(value.name, "NLE Project.name");
  identity(value.rootComposition, "NLE Project.rootComposition");
  assertRateShape(value.editRate, "NLE Project.editRate");
  assert((value.editRate as TemporalRate).numerator > 0, "NLE Project.editRate.numerator must be positive.");
  assert(Array.isArray(value.compositions) && value.compositions.length > 0,
    "NLE Project.compositions must be a non-empty array.");
  const compositionIds = new Set<string>();
  const trackIds = new Set<string>();
  const itemIds = new Set<string>();
  const relationIds = new Set<string>();
  for (const candidate of value.compositions) {
    record(candidate, "NLE Composition");
    onlyKeys(candidate, ["id", "name", "values", "picture", "audio", "groups"], "NLE Composition");
    identity(candidate.id, "NLE Composition.id");
    assert(!compositionIds.has(candidate.id), `NLE Project repeats Composition ${candidate.id}.`);
    compositionIds.add(candidate.id);
    text(candidate.name, `NLE Composition ${candidate.id}.name`);
    assertValueChannels(candidate.values, candidate.id);

    record(candidate.picture, `NLE Composition ${candidate.id}.picture`);
    onlyKeys(candidate.picture, ["canvas", "colorSpace", "displayTransform", "tracks", "signals", "rigs", "transitions"], `NLE Composition ${candidate.id}.picture`);
    assertCanvas(candidate.picture.canvas);
    if (candidate.picture.colorSpace !== undefined) {
      assert(
        candidate.picture.colorSpace === "srgb" || candidate.picture.colorSpace === "linear-srgb",
        `NLE Composition ${candidate.id}.picture.colorSpace must be "srgb" or "linear-srgb".`,
      );
    }
    if (candidate.picture.displayTransform !== undefined) {
      assert(
        candidate.picture.displayTransform === "standard"
          || candidate.picture.displayTransform === "filmic"
          || candidate.picture.displayTransform === "agx",
        `NLE Composition ${candidate.id}.picture.displayTransform must be "standard", "filmic", or "agx".`,
      );
    }
    assert(Array.isArray(candidate.picture.tracks), `NLE Composition ${candidate.id}.picture.tracks must be an array.`);
    if (candidate.picture.signals !== undefined) {
      assert(Array.isArray(candidate.picture.signals), `NLE Composition ${candidate.id}.picture.signals must be an array.`);
    }
    if (candidate.picture.rigs !== undefined) {
      assert(Array.isArray(candidate.picture.rigs), `NLE Composition ${candidate.id}.picture.rigs must be an array.`);
    }
    assert(Array.isArray(candidate.picture.transitions), `NLE Composition ${candidate.id}.picture.transitions must be an array.`);

    record(candidate.audio, `NLE Composition ${candidate.id}.audio`);
    onlyKeys(candidate.audio, ["tracks", "buses", "crossfades"], `NLE Composition ${candidate.id}.audio`);
    assert(Array.isArray(candidate.audio.tracks), `NLE Composition ${candidate.id}.audio.tracks must be an array.`);
    assert(Array.isArray(candidate.audio.buses), `NLE Composition ${candidate.id}.audio.buses must be an array.`);
    assert(Array.isArray(candidate.audio.crossfades), `NLE Composition ${candidate.id}.audio.crossfades must be an array.`);

    assert(Array.isArray(candidate.groups), `NLE Composition ${candidate.id}.groups must be an array.`);

    const beforeItems = new Set(itemIds);
    for (const layer of candidate.picture.tracks) assertPictureLayer(layer, trackIds, itemIds);
    for (const signal of (candidate.picture.signals as unknown[] | undefined) ?? []) {
      assertPictureSignalTrack(signal, trackIds, itemIds);
    }
    for (const rig of (candidate.picture.rigs as unknown[] | undefined) ?? []) {
      assertPictureRigTrack(rig, trackIds, itemIds);
    }
    for (const track of candidate.audio.tracks) assertAudioTrack(track, trackIds, itemIds);
    const localItemIds = new Set([...itemIds].filter((id) => !beforeItems.has(id)));
    const composition = candidate as unknown as NleComposition;
    assertAudioBuses(composition);
    assertRelations(composition, localItemIds);
    assertPictureSignalGraph(composition);
    assertPictureRigGraph(composition);
    assertCompositionValuesAndProjections(composition);
    for (const relation of [...composition.picture.transitions, ...composition.audio.crossfades, ...composition.groups]) {
      assert(!relationIds.has(relation.id), `NLE Project repeats relation ${relation.id}.`);
      relationIds.add(relation.id);
    }
  }
  assert(compositionIds.has(value.rootComposition),
    `NLE Project root Composition ${value.rootComposition} does not exist.`);
  const project = value as unknown as NleProject;
  assertNleParameterReferences(project);
  const compositionsById = new Map(project.compositions.map(composition => [composition.id, composition]));
  const nestedItems: NleCompositionItem[] = [];
  const nestedPictureInputs: { readonly id: string; readonly duration: ExactTemporalValue; readonly input: Extract<NlePictureInput, { readonly source: "composition" }> }[] = [];
  const references = new Map<string, readonly { readonly target: string; readonly label: string }[]>();
  for (const composition of project.compositions) {
    const deps = enumerateNleCompositionDependencies(composition);
    for (const dep of deps) {
      assert(compositionIds.has(dep.target),
        `NLE Composition reference ${dep.label} targets missing Composition ${dep.target}.`);
    }
    references.set(composition.id, deps);
    for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
      for (const item of track.items) {
        if (item.kind === "present" && item.source === "composition") nestedItems.push(item);
      }
    }
    for (const signal of composition.picture.signals ?? []) {
      for (const item of signal.items) {
        if (item.source === "composition") nestedItems.push(item);
      }
    }
    for (const track of composition.audio.tracks) {
      for (const item of track.items) {
        if (item.source === "composition") nestedItems.push(item);
      }
    }
    forEachNlePictureInput(composition, (entry) => {
      if (entry.input.source !== "composition") return;
      const id = entry.kind === "component"
        ? `${entry.item.id}:picture-input:${entry.port}`
        : entry.kind === "process"
          ? `${entry.item.id}:${entry.process.id}:${entry.slot === "mask" ? "mask" : entry.port}`
          : entry.kind === "adjust"
            ? `${entry.item.id}:mask`
            : entry.kind === "stack"
              ? `${entry.stack.id}:${entry.process === undefined ? "mask" : `${entry.process.id}:${entry.slot === "mask" ? "mask" : entry.port}`}`
              : entry.kind === "space"
                ? `${entry.space.id}:mask`
                : `${entry.transition.id}:picture-input:${entry.port}`;
      const scopeDuration = entry.scopeDuration ?? entry.input.sourceTime.pieces.at(-1)?.target.end;
      if (scopeDuration !== undefined) nestedPictureInputs.push({ id, duration: scopeDuration, input: entry.input });
    });
  }
  for (const id of relationIds) {
    assert(!itemIds.has(id), `NLE relation ${id} duplicates an Item id in the NLE Project.`);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, trail: readonly string[]): void => {
    if (visiting.has(id)) {
      throw new Error(`NLE Composition references contain a cycle: ${trail.join(" ; ")}.`);
    }
    if (visited.has(id)) return;
    visiting.add(id);
    for (const dep of references.get(id) ?? []) visit(dep.target, [...trail, dep.label]);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of compositionIds) visit(id, []);
  const durations = new Map<string, ExactTemporalValue>();
  const sourceEndOf = (id: string): ExactTemporalValue => {
    let duration = durations.get(id);
    if (duration === undefined) {
      duration = resolveNleCompositionSignals(project, compositionsById.get(id)!).sourceEnd;
      durations.set(id, duration);
    }
    return duration;
  };
  for (const item of nestedItems) {
    const duration = sourceEndOf(item.composition);
    nleCompositionSourceMap(item, sealLocalTemporalDomain({ id: `${item.composition}:time`, duration }));
  }
  for (const { id, duration: scopeDuration, input } of nestedPictureInputs) {
    if (input.sourceTime.pieces.length === 0) continue;
    const duration = sourceEndOf(input.composition);
    nlePictureInputSourceMap(input, scopeDuration, sealLocalTemporalDomain({ id: `${input.composition}:time`, duration }), id);
  }
}

export function sealNleProject(value: NleProject): NleProject {
  assertNleProject(value);
  return snapshotNleProject(value);
}

export function createNleProject(value: {
  readonly id: string;
  readonly name: string;
  readonly compositionId?: string;
  readonly editRate?: TemporalRate;
  readonly canvas: NleCanvas;
}): NleProject {
  const compositionId = value.compositionId ?? `${value.id}:composition`;
  return sealNleProject({
    format: nleProjectFormat,
    id: value.id,
    name: value.name,
    rootComposition: compositionId,
    editRate: value.editRate ?? defaultNleEditRate,
    compositions: [{
      id: compositionId,
      name: value.name,
      picture: { canvas: structuredClone(value.canvas), tracks: [], transitions: [] },
      audio: { tracks: [], buses: [], crossfades: [] },
      groups: [],
    }],
  });
}

export function readNleProject(source: string): NleProject {
  try {
    const value = parseSvml(source);
    assertNleProject(value);
    return snapshotNleProject(value);
  } catch (cause) {
    if (cause instanceof HypitError) throw cause;
    if (cause instanceof TypeError || cause instanceof ReferenceError) throw cause;
    throw new NleDocumentError(cause instanceof Error ? cause.message : String(cause), { cause });
  }
}

export function serializeNleProject(value: NleProject): string {
  assertNleProject(value);
  return printSvml(value);
}

export function nleItemEnd(value: NleTimelineItemBase): ExactTemporalValue {
  return addExactTemporalValues(value.start, value.duration);
}

export function isNlePicturePresent(item: NleItem): item is NlePicturePresentItem {
  return item.kind === "present" && "picture" in item;
}

export function isNleAudioPresent(item: NleItem): item is NleAudioItem {
  return item.kind === "present" && !("picture" in item);
}

export function findNleComposition(value: NleProject, id: string): NleComposition {
  const composition = value.compositions.find((candidate) => candidate.id === id);
  assert(composition !== undefined, `Unknown NLE Composition: ${id}.`);
  return composition;
}

export function rootNleComposition(value: NleProject): NleComposition {
  return findNleComposition(value, value.rootComposition);
}

type NleLinkGraph =
  | Pick<NleComposition, "groups" | "picture" | "audio">
  | {
    readonly groups: readonly { readonly items: readonly string[] }[];
    readonly transitions: readonly { readonly outgoing: string; readonly incoming: string }[];
    readonly crossfades?: readonly { readonly outgoing: string; readonly incoming: string }[];
  };

/** Expand an explicit Item selection through its Composition relationships (Groups, Transitions, Crossfades). */
export function nleLinkedItems(composition: NleLinkGraph, ids: Iterable<string>): Set<string> {
  const transitions = "picture" in composition ? composition.picture.transitions : composition.transitions;
  const crossfades = "audio" in composition ? composition.audio.crossfades : (composition.crossfades ?? []);
  const links = [
    ...composition.groups.map(group => group.items),
    ...transitions.map(value => [value.outgoing, value.incoming]),
    ...crossfades.map(value => [value.outgoing, value.incoming]),
  ];
  const moving = new Set(ids);
  let previous: number;
  do {
    previous = moving.size;
    for (const members of links) {
      if (members.some(id => moving.has(id))) for (const id of members) moving.add(id);
    }
  } while (moving.size !== previous);
  return moving;
}

export function nleCompositionDuration(project: NleProject, composition: NleComposition): ExactTemporalValue {
  return resolveNleCompositionSignals(project, composition).programmeEnd;
}

/** The Root Composition's authored programme duration. */
export function nleProjectDuration(value: NleProject): ExactTemporalValue {
  assertNleProject(value);
  return nleCompositionDuration(value, rootNleComposition(value));
}
