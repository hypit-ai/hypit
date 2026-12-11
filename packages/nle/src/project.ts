import { assertNleAnimatedTrack, assertNleAnimationMap, assertNlePath } from "./animated.js";
import { snapshotNleProject } from "./project-changes.js";
import { resolveNleCompositionSignals } from "./composition-signals.js";
import { assertProjectRelativePath } from "@hypit/project";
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
import { normalizeNlePictureLayout } from "./picture.js";
import { assertNleTimeMapping, nleCompositionSourceMap, nleTimeMappingRequiredDuration } from "./source-time.js";
import { parseSvml, printSvml } from "./svml.js";
import { nleTransitionWindow } from "./transition-cut.js";
import { assertNleParameterReferences } from "./managed-parameters.js";
import {
  acceptsNleMediaTrackRole,
  defaultNleAudioBusId,
  defaultNleEditRate,
  isNleComponentTrackRole,
  nleAudioAnimatedProperties,
  nleAudioCrossfadeCurves,
  nleAudioSendAnimatedProperties,
  nleEffectMaskChannels,
  nleEffectMaskTimingModes,
  nlePathEffectMaskModes,
  nlePictureAnimatedProperties,
  nlePictureBlendModes,
  nleProjectFormat,
  type NleAdjustTrackRole,
  type NleAudioAnimatedProperty,
  type NleAudioBus,
  type NleAudioCrossfade,
  type NleAudioCrossfadeCurve,
  type NleAudioItem,
  type NleAudioSendAnimatedProperty,
  type NleAudioTrack,
  type NleCanvas,
  type NleComponentItem,
  type NleComposition,
  type NleCompositionItem,
  type NleCompositionSourceWindow,
  type NleEffectMaskChannel,
  type NleEffectMaskTimingMode,
  type NleItem,
  type NleOperatorCallBase,
  type NlePathEffectMaskMode,
  type NlePictureAnimatedProperty,
  type NlePictureBlendMode,
  type NlePictureCrop,
  type NlePictureItem,
  type NlePictureLayout,
  type NlePicturePresentItem,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProject,
  type NleTimeMapping,
} from "./types.js";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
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
    ? ["target", "sourceAtStart", "rate", "wrap"]
    : ["target", "sourceAtStart", "sourceControl1", "sourceControl2", "sourceAtEnd"], label);
  assertRangeShape(value.target, `${label}.target`);
  assertTimeShape(value.sourceAtStart, `${label}.sourceAtStart`);
  if (affine) {
    assertRateShape(value.rate, `${label}.rate`);
    if (value.wrap !== undefined) assertRangeShape(value.wrap, `${label}.wrap`);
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

export function assertNlePictureLayout(value: unknown, label = "NLE Picture layout"): asserts value is NlePictureLayout {
  record(value, label);
  onlyKeys(value, [
    "x", "y", "width", "height", "fit", "scaleX", "scaleY",
    "contentX", "contentY", "anchorX", "anchorY",
    "rotationX", "rotationY", "rotationZ", "perspective", "backfaceVisible", "mirrored",
  ], label);
  for (const name of ["x", "y", "width", "height"] as const) {
    assert(typeof value[name] === "number" && Number.isFinite(value[name]), `${label}.${name} must be finite.`);
  }
  assert((value.width as number) > 0 && (value.height as number) > 0, `${label} must have positive extent.`);
  assert(value.fit === "fill" || value.fit === "contain" || value.fit === "cover", `${label}.fit is invalid.`);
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
  for (const name of ["contentX", "contentY"] as const) {
    const coordinate = value[name];
    assert(coordinate === undefined || typeof coordinate === "number" && Number.isFinite(coordinate)
      && coordinate >= 0 && coordinate <= 1, `${label}.${name} must lie between zero and one.`);
  }
  for (const name of ["anchorX", "anchorY"] as const) {
    const coordinate = value[name];
    assert(coordinate === undefined || typeof coordinate === "number" && Number.isFinite(coordinate),
      `${label}.${name} must be finite.`);
  }
}

export function assertNlePictureCrop(value: unknown, label = "NLE Picture crop"): asserts value is NlePictureCrop {
  record(value, label);
  const keys = ["left", "top", "right", "bottom"] as const;
  onlyKeys(value, keys, label);
  const inset = (key: typeof keys[number]): number => {
    const coordinate = value[key];
    if (coordinate === undefined) return 0;
    assert(typeof coordinate === "number" && Number.isFinite(coordinate) && coordinate >= 0 && coordinate < 1,
      `${label}.${key} must be at least zero and below one.`);
    return coordinate;
  };
  const horizontal = inset("left") + inset("right");
  const vertical = inset("top") + inset("bottom");
  assert(horizontal < 1 && vertical < 1, `${label} must leave a positive source area.`);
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
  assert(path.endsWith(".media.json"), `${label}.path must name a Media Asset manifest.`);
}

function assertTimeMapping(value: unknown, duration: ExactTemporalValue | undefined, label: string): void {
  record(value, label);
  onlyKeys(value, ["pieces"], label);
  assert(Array.isArray(value.pieces), `${label}.pieces must be an array.`);
  for (const [index, piece] of value.pieces.entries()) assertPieceShape(piece, `${label}.pieces[${index}]`);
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
    assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: "number", allowEndEdge, bounds });
  }
}

function assertAudioSendAnimations(value: unknown, label: string): void {
  record(value, label);
  onlyKeys(value, nleAudioSendAnimatedProperties, label);
  for (const [prop, track] of Object.entries(value)) {
    if (track === undefined) continue;
    const property = prop as NleAudioSendAnimatedProperty;
    assertNleAnimatedTrack(track, `${label}.${property}`, { expectedType: "number", allowEndEdge: false, bounds: { min: 0 } });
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
    onlyKeys(value, ["edge", "duration", "controlDuration"], label);
    assert(value.edge === "start" || value.edge === "end", `${label}.edge must be start or end.`);
    assertPositiveTime(value.duration, `${label}.duration`);
    assertPositiveTime(value.controlDuration, `${label}.controlDuration`);
    resolveNleProcessTime({ edge: value.edge, duration: value.duration, controlDuration: value.controlDuration }, duration);
    return;
  }
  onlyKeys(value, ["pieces", "controlDuration"], label);
  const mapping = { pieces: value.pieces };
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

function assertEffectMask(value: unknown, label: string): void {
  record(value, label);
  assert(value.kind === "path" || value.kind === "media", `${label}.kind must be path or media.`);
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
          assertNleAnimatedTrack(track, `${label}.animations.feather`, { expectedType: "number", allowEndEdge: true, bounds: { min: 0 } });
        } else if (property === "expansion") {
          assertNleAnimatedTrack(track, `${label}.animations.expansion`, { expectedType: "number", allowEndEdge: true });
        } else if (property === "opacity") {
          assertNleAnimatedTrack(track, `${label}.animations.opacity`, { expectedType: "number", allowEndEdge: true, bounds: { min: 0, max: 1 } });
        } else {
          const segments = property.split(".");
          assert(segments.length === 3 && segments[0] === "paths" && pathIds.has(segments[1]!)
            && (segments[2] === "path" || segments[2] === "opacity"),
          `${label}.animations.${property} is not a valid path mask property.`);
          if (segments[2] === "path") {
            assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "path", allowEndEdge: true });
          } else {
            assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "number", allowEndEdge: true, bounds: { min: 0, max: 1 } });
          }
        }
      }
    }
    return;
  }
  onlyKeys(value, ["kind", "asset", "channel", "feather", "opacity", "invert", "fit", "timing", "animations"], label);
  assertMediaReference(value.asset, `${label}.asset`);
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
  if (value.fit !== undefined) {
    assert(value.fit === "fill" || value.fit === "contain" || value.fit === "cover", `${label}.fit is invalid.`);
  }
  if (value.timing !== undefined) {
    record(value.timing, `${label}.timing`);
    onlyKeys(value.timing, ["mode", "speed"], `${label}.timing`);
    if (value.timing.mode !== undefined) {
      assert(typeof value.timing.mode === "string" && nleEffectMaskTimingModes.includes(value.timing.mode as NleEffectMaskTimingMode),
        `${label}.timing.mode must be sync, loop or hold.`);
    }
    if (value.timing.speed !== undefined) {
      assert(typeof value.timing.speed === "number" && Number.isFinite(value.timing.speed) && value.timing.speed > 0,
        `${label}.timing.speed must be finite and positive.`);
    }
  }
  if (value.animations !== undefined) {
    record(value.animations, `${label}.animations`);
    onlyKeys(value.animations, ["feather", "opacity"], `${label}.animations`);
    for (const [property, track] of Object.entries(value.animations)) {
      if (track === undefined) continue;
      const bounds = property === "feather" ? { min: 0 } : { min: 0, max: 1 };
      assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "number", allowEndEdge: true, bounds });
    }
  }
}

function assertPictureProcesses(value: unknown, duration: ExactTemporalValue, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const ids = new Set<string>();
  for (const process of value) {
    record(process, `${label} Process`);
    onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "animations", "mask", "activeRange", "controlTime"], `${label} Process`);
    identity(process.id, `${label} Process.id`);
    assert(!ids.has(process.id), `${label} repeats Process ${process.id}.`);
    ids.add(process.id);
    const procLabel = `${label} Process ${process.id}`;
    assertOperatorCallBase(process, procLabel);
    assertItemProcessClock(process, duration, procLabel);
    if (process.mask !== undefined) assertEffectMask(process.mask, `${procLabel}.mask`);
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
  onlyKeys(value, ["crop", "layout", "opacity", "blendMode", "animations", "processes"], label);
  if (value.crop !== undefined) assertNlePictureCrop(value.crop, `${label}.crop`);
  assertNlePictureLayout(value.layout, `${label}.layout`);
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
    if (animRecord.scale !== undefined && (animRecord.scaleX !== undefined || animRecord.scaleY !== undefined)) {
      throw new Error(`${label}.animations cannot combine "scale" with separate "scaleX" or "scaleY" tracks.`);
    }
    for (const [prop, track] of Object.entries(value.animations)) {
      if (track === undefined) continue;
      const property = prop as NlePictureAnimatedProperty;
      if (property === "position") {
        assertNleAnimatedTrack(track, `${label}.animations.position`, { expectedType: "vec2", allowEndEdge: true, allowAutoOrient: true });
        continue;
      }
      if (property === "scale") {
        assertNleAnimatedTrack(track, `${label}.animations.scale`, { expectedType: "vec2", allowEndEdge: true, bounds: { min: 0 } });
        continue;
      }
      const bounds = property === "opacity"
        ? { min: 0, max: 1 }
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

function assertPictureItem(value: unknown, track: NlePictureTrack, ids: Set<string>): asserts value is NlePictureItem {
  record(value, `NLE Picture Item on Track ${track.id}`);
  const label = `NLE Item ${String(value.id)}`;
  const common = ["id", "name", "kind", "start", "duration", "enabled"];
  assert(value.kind === "present" || value.kind === "adjust", `${label}.kind is invalid.`);
  if (value.kind === "adjust") {
    onlyKeys(value, [...common, "operator", "parameters", "parameterRefs", "assets", "animations", "mask", "controlTime"], label);
  } else {
    assert(value.source === "media" || value.source === "media-frame" || value.source === "component" || value.source === "composition",
      `${label}.source is invalid.`);
    const present = [...common, "source", "sourceTime", "picture"];
    onlyKeys(value, value.source === "media" || value.source === "media-frame"
      ? [...present, "asset", "reconstruction"]
      : value.source === "component"
        ? [...present, "component", "parameters", "parameterRefs", "assets", "animations", "sourceSize", "sourceDuration"]
        : [...present, "composition", "sourceWindow"], label);
  }
  if (isNleComponentTrackRole(track.role)) {
    assert(value.kind === "present" && value.source === "component",
      `${label} must be a Component Present on Track ${track.id}.`);
  }
  const adjustTrack = acceptsNleAdjustTrackRole(track.role);
  assert(!adjustTrack || value.kind === "adjust",
    `${label} must be an Adjust on a ${track.role} Track.`);
  identity(value.id, `${label}.id`);
  assert(!ids.has(value.id), `NLE Project repeats Item ${value.id}.`);
  ids.add(value.id);
  if (value.name !== undefined) text(value.name, `${label}.name`);
  assertNonNegativeTime(value.start, `${label}.start`);
  assertPositiveTime(value.duration, `${label}.duration`);
  assert(typeof value.enabled === "boolean", `${label}.enabled must be boolean.`);
  if (value.kind === "adjust") {
    assert(adjustTrack, `${label} requires a filter or effect Track.`);
    assertOperatorCallBase(value, label);
    if (value.animations !== undefined) assertNleAnimationMap(value.animations, `${label}.animations`, { allowEndEdge: true });
    if (value.mask !== undefined) assertEffectMask(value.mask, `${label}.mask`);
    if (value.controlTime !== undefined) assertProcessTime(value.controlTime, value.duration as ExactTemporalValue, `${label}.controlTime`);
    return;
  }
  assertPictureAppearance(value.picture, value.duration as ExactTemporalValue, `${label}.picture`);
  if (value.source === "media") {
    assert(acceptsNleMediaTrackRole(track.role), `${label} requires a picture Track.`);
    assertTimeMapping(value.sourceTime, value.duration as ExactTemporalValue, `${label}.sourceTime`);
    assertMediaReference(value.asset, `${label}.asset`);
    if (value.reconstruction !== undefined) assertReconstruction(value.reconstruction, `${label}.reconstruction`);
  } else if (value.source === "media-frame") {
    assert(acceptsNleMediaTrackRole(track.role), `${label} requires a picture Track.`);
    assertTimeMapping(value.sourceTime, value.duration as ExactTemporalValue, `${label}.sourceTime`);
    assertMediaReference(value.asset, `${label}.asset`);
    if (value.reconstruction !== undefined) assertReconstruction(value.reconstruction, `${label}.reconstruction`);
    const { pieces } = value.sourceTime as NleTimeMapping;
    const piece = pieces[0];
    assert(pieces.length === 1 && piece !== undefined && isAffineTemporalMapPiece(piece)
      && piece.rate.numerator === 0 && piece.wrap === undefined && piece.holdSide === undefined
      && compareExactTemporalValues(piece.target.start, exactTemporalZero()) === 0
      && compareExactTemporalValues(piece.target.end, value.duration as ExactTemporalValue) === 0,
    `${label} requires one fixed source sample covering its duration.`);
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
    assert(acceptsNleMediaTrackRole(track.role), `${label} requires a picture Track.`);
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

function assertDisjointTrackItems(items: readonly NleItem[], trackId: string): void {
  const ordered = items.toSorted((left, right) => compareExactTemporalValues(left.start, right.start));
  for (let index = 1; index < ordered.length; index++) {
    const before = ordered[index - 1]!;
    const after = ordered[index]!;
    assert(compareExactTemporalValues(nleItemEnd(before), after.start) <= 0,
      `NLE Track ${trackId} has intersecting Items ${before.id} and ${after.id}.`);
  }
}

function assertPictureTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NlePictureTrack {
  record(value, "NLE Picture Track");
  onlyKeys(value, ["id", "name", "role", "enabled", "items"], "NLE Picture Track");
  identity(value.id, "NLE Picture Track.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track ${value.id}.`);
  trackIds.add(value.id);
  if (value.name !== undefined) text(value.name, `NLE Picture Track ${value.id}.name`);
  assert(acceptsNleAdjustTrackRole(value.role) || value.role === "picture" || isNleComponentTrackRole(value.role),
    `NLE Picture Track ${value.id}.role is invalid.`);
  assert(typeof value.enabled === "boolean", `NLE Picture Track ${value.id}.enabled must be boolean.`);
  assert(Array.isArray(value.items), `NLE Picture Track ${value.id}.items must be an array.`);
  for (const item of value.items) assertPictureItem(item, value as unknown as NlePictureTrack, itemIds);
  assertDisjointTrackItems(value.items as NlePictureItem[], value.id);
}

function assertAudioTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NleAudioTrack {
  record(value, "NLE Audio Track");
  onlyKeys(value, ["id", "name", "enabled", "audioBus", "gain", "pan", "animations", "sends", "processes", "items"], "NLE Audio Track");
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
  for (const track of composition.picture.tracks) {
    for (const item of track.items) pictureLocated.set(item.id, { trackId: track.id, item });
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

  assertCutWindowList<NlePictureTransition>(
    composition.picture.transitions,
    pictureLocated,
    "NLE Transition",
    addIdentity,
    (value, left, right) => {
      onlyKeys(value, ["id", "name", "enabled", "outgoing", "incoming", "duration", "operator", "parameters", "parameterRefs", "assets", "animations"], "NLE Transition");
      if (value.name !== undefined) text(value.name, `NLE Transition ${value.id}.name`);
      if (value.enabled !== undefined) assert(typeof value.enabled === "boolean", `NLE Transition ${value.id}.enabled must be boolean.`);
      assert(left.kind === "present" && right.kind === "present", `NLE Transition ${value.id} requires Picture Present Items.`);
      assertRelationBinding(value.operator, value.parameters, `NLE Transition ${value.id}`);
      if (value.parameterRefs !== undefined) assertParameterRefs(value.parameterRefs, `NLE Transition ${value.id}.parameterRefs`);
      if (value.assets !== undefined) assertAssetInputs(value.assets, `NLE Transition ${value.id}.assets`);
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
    onlyKeys(candidate, ["id", "name", "picture", "audio", "groups"], "NLE Composition");
    identity(candidate.id, "NLE Composition.id");
    assert(!compositionIds.has(candidate.id), `NLE Project repeats Composition ${candidate.id}.`);
    compositionIds.add(candidate.id);
    text(candidate.name, `NLE Composition ${candidate.id}.name`);

    record(candidate.picture, `NLE Composition ${candidate.id}.picture`);
    onlyKeys(candidate.picture, ["canvas", "tracks", "transitions"], `NLE Composition ${candidate.id}.picture`);
    assertCanvas(candidate.picture.canvas);
    assert(Array.isArray(candidate.picture.tracks), `NLE Composition ${candidate.id}.picture.tracks must be an array.`);
    assert(Array.isArray(candidate.picture.transitions), `NLE Composition ${candidate.id}.picture.transitions must be an array.`);

    record(candidate.audio, `NLE Composition ${candidate.id}.audio`);
    onlyKeys(candidate.audio, ["tracks", "buses", "crossfades"], `NLE Composition ${candidate.id}.audio`);
    assert(Array.isArray(candidate.audio.tracks), `NLE Composition ${candidate.id}.audio.tracks must be an array.`);
    assert(Array.isArray(candidate.audio.buses), `NLE Composition ${candidate.id}.audio.buses must be an array.`);
    assert(Array.isArray(candidate.audio.crossfades), `NLE Composition ${candidate.id}.audio.crossfades must be an array.`);

    assert(Array.isArray(candidate.groups), `NLE Composition ${candidate.id}.groups must be an array.`);

    const beforeItems = new Set(itemIds);
    for (const track of candidate.picture.tracks) assertPictureTrack(track, trackIds, itemIds);
    for (const track of candidate.audio.tracks) assertAudioTrack(track, trackIds, itemIds);
    const localItemIds = new Set([...itemIds].filter((id) => !beforeItems.has(id)));
    const composition = candidate as unknown as NleComposition;
    assertAudioBuses(composition);
    assertRelations(composition, localItemIds);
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
  const references = new Map<string, readonly string[]>();
  for (const composition of project.compositions) {
    const targets: string[] = [];
    for (const track of composition.picture.tracks) {
      for (const item of track.items) {
        if (item.kind !== "present" || item.source !== "composition") continue;
        assert(compositionIds.has(item.composition),
          `NLE Item ${item.id} references missing Composition ${item.composition}.`);
        nestedItems.push(item);
        targets.push(item.composition);
      }
    }
    for (const track of composition.audio.tracks) {
      for (const item of track.items) {
        if (item.source !== "composition") continue;
        assert(compositionIds.has(item.composition),
          `NLE Audio Item ${item.id} references missing Composition ${item.composition}.`);
        nestedItems.push(item);
        targets.push(item.composition);
      }
    }
    references.set(composition.id, targets);
  }
  for (const id of relationIds) {
    assert(!itemIds.has(id), `NLE relation ${id} duplicates an Item id in the NLE Project.`);
  }
  const visiting = new Set<string>();
  const visited = new Set<string>();
  const visit = (id: string, path: readonly string[]): void => {
    if (visiting.has(id)) throw new Error(`NLE Composition references contain a cycle: ${[...path, id].join(" -> ")}.`);
    if (visited.has(id)) return;
    visiting.add(id);
    for (const target of references.get(id) ?? []) visit(target, [...path, id]);
    visiting.delete(id);
    visited.add(id);
  };
  for (const id of compositionIds) visit(id, []);
  const durations = new Map<string, ExactTemporalValue>();
  for (const item of nestedItems) {
    const source = compositionsById.get(item.composition)!;
    const duration = durations.get(source.id) ?? resolveNleCompositionSignals(project, source).sourceEnd;
    durations.set(source.id, duration);
    nleCompositionSourceMap(item, sealLocalTemporalDomain({ id: `${source.id}:time`, duration }));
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
  const value = parseSvml(source);
  assertNleProject(value);
  return snapshotNleProject(value);
}

export function serializeNleProject(value: NleProject): string {
  assertNleProject(value);
  return printSvml(value);
}

export function nleItemEnd(value: NleItem): ExactTemporalValue {
  return addExactTemporalValues(value.start, value.duration);
}

export function acceptsNleAdjustTrackRole(role: unknown): role is NleAdjustTrackRole {
  return role === "filter" || role === "effect";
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

export function resolveNlePictureLayout(layout: NlePictureLayout): NlePictureLayout {
  return normalizeNlePictureLayout(layout);
}

export function nleCompositionDuration(project: NleProject, composition: NleComposition): ExactTemporalValue {
  return resolveNleCompositionSignals(project, composition).programmeEnd;
}

/** The Root Composition's authored programme duration. */
export function nleProjectDuration(value: NleProject): ExactTemporalValue {
  assertNleProject(value);
  return nleCompositionDuration(value, rootNleComposition(value));
}
