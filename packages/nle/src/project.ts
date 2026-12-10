import { assertNleAnimatedTrack, assertNleAnimationMap } from "./animated.js";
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
  defaultNleAudioBusId,
  nleAudioAnimatedProperties,
  nleAudioSendAnimatedProperties,
  nlePictureAnimatedProperties,
  nlePictureBlendModes,
  nleProjectFormat,
  defaultNleEditRate,
  isNleComponentTrackRole,
  acceptsNleMediaTrackRole,
  type NleAdjustTrackRole,
  type NleAudioAnimatedProperty,
  type NleAudioBus,
  type NleAudioSend,
  type NleAudioSendAnimatedProperty,
  type NleCanvas,
  type NleComponentItem,
  type NleComposition,
  type NleItem,
  type NleProcess,
  type NlePictureAnimatedProperty,
  type NlePictureBlendMode,
  type NlePictureCrop,
  type NlePictureLayout,
  type NlePresentItem,
  type NleProject,
  type NleTimeMapping,
  type NleTrack,
  type NleTransition,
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
  onlyKeys(value, ["x", "y", "width", "height", "fit", "scaleX", "scaleY", "contentX", "contentY", "anchorX", "anchorY", "rotationDegrees", "mirrored"], label);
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
  assert(value.rotationDegrees === undefined || typeof value.rotationDegrees === "number" && Number.isFinite(value.rotationDegrees),
    `${label}.rotationDegrees must be finite.`);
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

function assertTrackAudioProcesses(value: unknown, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const ids = new Set<string>();
  for (const process of value) {
    record(process, `${label} Process`);
    onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "animations", "activeRange", "controlTime"],
      `${label} Process`);
    identity(process.id, `${label} Process.id`);
    assert(!ids.has(process.id), `${label} repeats Process ${process.id}.`);
    ids.add(process.id);
    record(process.operator, `${label} Process ${process.id}.operator`);
    onlyKeys(process.operator, ["package", "symbol"], `${label} Process ${process.id}.operator`);
    assertPackageSymbol(process.operator as NleProcess["operator"], `${label} Process ${process.id}.operator`);
    assert(typeof process.enabled === "boolean", `${label} Process ${process.id}.enabled must be boolean.`);
    assertImplementationBinding({
      implementation: process.operator as NleProcess["operator"],
      parameters: process.parameters as NleProcess["parameters"],
    }, `${label} Process ${process.id}.parameters`);
    if (process.parameterRefs !== undefined) assertParameterRefs(process.parameterRefs, `${label} Process ${process.id}.parameterRefs`);
    if (process.assets !== undefined) assertAssetInputs(process.assets, `${label} Process ${process.id}.assets`);
    let hasActiveRange = false;
    let windowDuration: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: 1 } };
    if (process.activeRange !== undefined) {
      assertRangeShape(process.activeRange, `${label} Process ${process.id}.activeRange`);
      const active = process.activeRange as { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
      assert(compareExactTemporalValues(active.start, exactTemporalZero()) >= 0
        && compareExactTemporalValues(active.start, active.end) < 0,
      `${label} Process ${process.id}.activeRange must be a non-empty non-negative range.`);
      hasActiveRange = true;
      windowDuration = subtractExactTemporalValues(active.end, active.start);
    }
    if (process.animations !== undefined) {
      assertNleAnimationMap(process.animations, `${label} Process ${process.id}.animations`, { allowEndEdge: hasActiveRange });
    }
    if (process.controlTime !== undefined) {
      assertProcessTime(process.controlTime, windowDuration, `${label} Process ${process.id}.controlTime`);
    }
  }
}

function assertProcesses(value: unknown, duration: ExactTemporalValue, label: string): void {
  assert(Array.isArray(value), `${label} must be an array.`);
  const ids = new Set<string>();
  for (const process of value) {
    record(process, `${label} Process`);
    onlyKeys(process, ["id", "operator", "enabled", "parameters", "parameterRefs", "assets", "animations", "activeRange", "controlTime"],
      `${label} Process`);
    identity(process.id, `${label} Process.id`);
    assert(!ids.has(process.id), `${label} repeats Process ${process.id}.`);
    ids.add(process.id);
    record(process.operator, `${label} Process ${process.id}.operator`);
    onlyKeys(process.operator, ["package", "symbol"],
      `${label} Process ${process.id}.operator`);
    assertPackageSymbol(process.operator as NleProcess["operator"],
      `${label} Process ${process.id}.operator`);
    assert(typeof process.enabled === "boolean",
      `${label} Process ${process.id}.enabled must be boolean.`);
    assertImplementationBinding({ implementation: process.operator as NleProcess["operator"], parameters: process.parameters as NleProcess["parameters"] }, `${label} Process ${process.id}.parameters`);
    if (process.parameterRefs !== undefined) assertParameterRefs(process.parameterRefs, `${label} Process ${process.id}.parameterRefs`);
    if (process.assets !== undefined) assertAssetInputs(process.assets, `${label} Process ${process.id}.assets`);
    let windowDuration = duration;
    if (process.activeRange !== undefined) {
      assertRangeShape(process.activeRange, `${label} Process ${process.id}.activeRange`);
      const active = process.activeRange as { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
      assert(compareExactTemporalValues(active.start, exactTemporalZero()) >= 0
        && compareExactTemporalValues(active.start, active.end) < 0
        && compareExactTemporalValues(active.end, duration) <= 0,
      `${label} Process ${process.id}.activeRange must lie inside Item duration.`);
      windowDuration = subtractExactTemporalValues(active.end, active.start);
    }
    if (process.animations !== undefined) {
      assertNleAnimationMap(process.animations, `${label} Process ${process.id}.animations`, { allowEndEdge: true });
    }
    if (process.controlTime !== undefined) {
      assertProcessTime(process.controlTime, windowDuration, `${label} Process ${process.id}.controlTime`);
    }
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

function assertPictureAppearance(
  value: unknown,
  media: boolean,
  duration: ExactTemporalValue,
  label: string,
): void {
  record(value, label);
  onlyKeys(value, media
    ? ["crop", "layout", "opacity", "blendMode", "animations", "reconstruction", "processes"]
    : ["crop", "layout", "opacity", "blendMode", "animations", "processes"], label);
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
          : undefined;
      assertNleAnimatedTrack(track, `${label}.animations.${property}`, { expectedType: "number", allowEndEdge: true, ...(bounds === undefined ? {} : { bounds }) });
    }
  }
  if (value.reconstruction !== undefined) {
    record(value.reconstruction, `${label}.reconstruction`);
    onlyKeys(value.reconstruction, ["using", "parameters"], `${label}.reconstruction`);
    record(value.reconstruction.using, `${label}.reconstruction.using`);
    onlyKeys(value.reconstruction.using, ["package", "symbol"], `${label}.reconstruction.using`);
    assertPackageSymbol(value.reconstruction.using as NleProcess["operator"],
      `${label}.reconstruction.using`);
    record(value.reconstruction.parameters, `${label}.reconstruction.parameters`);
    assertImplementationBinding({
      implementation: value.reconstruction.using as NleProcess["operator"],
      parameters: value.reconstruction.parameters,
    }, `${label}.reconstruction`);
  }
  assertProcesses(value.processes ?? [], duration, `${label}.processes`);
}

function assertItem(value: unknown, track: NleTrack, ids: Set<string>): asserts value is NleItem {
  record(value, `NLE Item on Track ${track.id}`);
  const label = `NLE Item ${String(value.id)}`;
  const common = ["id", "name", "kind", "start", "duration", "enabled"];
  assert(value.kind === "present" || value.kind === "adjust", `${label}.kind is invalid.`);
  if (value.kind === "adjust") {
    onlyKeys(value, [...common, "operator", "parameters", "parameterRefs", "assets", "animations", "controlTime"], label);
  } else {
    assert(value.source === "media" || value.source === "media-frame" || value.source === "component" || value.source === "composition",
      `${label}.source is invalid.`);
    const present = [...common, "source", "sourceTime", "picture"];
    onlyKeys(value, value.source === "media"
      ? [...present, "asset", "audio"]
      : value.source === "media-frame" ? [...present, "asset"]
        : value.source === "component" ? [...present, "component", "parameters", "parameterRefs", "assets", "animations", "sourceSize", "sourceDuration"]
          : [...present, "composition", "audio", "sourceWindow"], label);
  }
  if (isNleComponentTrackRole(track.role)) {
    assert(value.kind === "present" && value.source === "component",
      `${label} must be a Component Present on Track ${track.id}.`);
  }
  const adjustTrack = acceptsNleAdjustTrackRole(track.role, track.kind);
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
    record(value.operator, `${label}.operator`);
    onlyKeys(value.operator, ["package", "symbol"], `${label}.operator`);
    assertPackageSymbol(value.operator as NleProcess["operator"], `${label}.operator`);
    assertImplementationBinding({ implementation: value.operator as NleProcess["operator"], parameters: value.parameters as NleProcess["parameters"] }, `${label}.parameters`);
    if (value.parameterRefs !== undefined) assertParameterRefs(value.parameterRefs, `${label}.parameterRefs`);
    if (value.assets !== undefined) assertAssetInputs(value.assets, `${label}.assets`);
    if (value.animations !== undefined) assertNleAnimationMap(value.animations, `${label}.animations`, { allowEndEdge: true });
    if (value.controlTime !== undefined) assertProcessTime(value.controlTime, value.duration as ExactTemporalValue, `${label}.controlTime`);
    return;
  }
  let sourceClock = value.duration as ExactTemporalValue;
  if (value.kind === "present" && value.source === "composition" && value.sourceWindow !== undefined) {
    const window = value.sourceWindow;
    record(window, `${label}.sourceWindow`);
    onlyKeys(window, ["start", "duration", "boundaries"], `${label}.sourceWindow`);
    assertNonNegativeTime(window.start, `${label}.sourceWindow.start`);
    assertPositiveTime(window.duration, `${label}.sourceWindow.duration`);
    assert(compareExactTemporalValues(addExactTemporalValues(window.start, sourceClock), window.duration) <= 0,
      `${label}.sourceWindow lies outside its source clock.`);
    sourceClock = window.duration;
  }
  assertTimeMapping(value.sourceTime, sourceClock, `${label}.sourceTime`);
  if (value.kind === "present" && value.source === "composition" && value.sourceWindow !== undefined) {
    const window = value.sourceWindow as NonNullable<import("./types.js").NleCompositionItem["sourceWindow"]>;
    const { pieces } = value.sourceTime as NleTimeMapping;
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
  if (value.picture !== undefined) {
    assertPictureAppearance(value.picture, "asset" in value, value.duration as ExactTemporalValue, `${label}.picture`);
  }
  if (value.audio !== undefined) {
    record(value.audio, `${label}.audio`);
    onlyKeys(value.audio, ["gain", "pan", "animations", "processes"], `${label}.audio`);
    if (value.audio.gain !== undefined) assertAudioGain(value.audio.gain, `${label}.audio.gain`);
    if (value.audio.pan !== undefined) assertAudioPan(value.audio.pan, `${label}.audio.pan`);
    if (value.audio.animations !== undefined) assertAudioAnimations(value.audio.animations, `${label}.audio.animations`, true);
    assertProcesses(value.audio.processes ?? [], value.duration as ExactTemporalValue, `${label}.audio.processes`);
  }
  if (track.kind === "picture") {
    assert(value.picture !== undefined, `${label} on Picture Track ${track.id} has no Picture appearance.`);
    assert(value.audio === undefined, `${label} on Picture Track ${track.id} cannot carry an Audio appearance.`);
  } else {
    assert(value.picture === undefined, `${label} on Audio Track ${track.id} cannot carry a Picture appearance.`);
    assert(value.audio !== undefined, `${label} on Audio Track ${track.id} has no Audio appearance.`);
  }
  if (value.source === "media") {
    assertMediaReference(value.asset, `${label}.asset`);
  } else if (value.source === "media-frame") {
    assertMediaReference(value.asset, `${label}.asset`);
    assert(acceptsNleMediaTrackRole(track.role) && value.picture !== undefined,
      `${label} requires a Picture appearance on a picture Track.`);
    const { pieces } = value.sourceTime as NleTimeMapping;
    const piece = pieces[0];
    assert(pieces.length === 1 && piece !== undefined && isAffineTemporalMapPiece(piece)
      && piece.rate.numerator === 0 && piece.wrap === undefined && piece.holdSide === undefined
      && compareExactTemporalValues(piece.target.start, exactTemporalZero()) === 0
      && compareExactTemporalValues(piece.target.end, value.duration as ExactTemporalValue) === 0,
    `${label} requires one fixed source sample covering its duration.`);
  } else if (value.source === "component") {
    assert(value.picture !== undefined, `${label} requires a Picture appearance.`);
    record(value.component, `${label}.component`);
    onlyKeys(value.component, ["package", "symbol"], `${label}.component`);
    assertPackageSymbol(value.component as NleComponentItem["component"], `${label}.component`);
    record(value.parameters, `${label}.parameters`);
    assertImplementationBinding({
      implementation: value.component as NleComponentItem["component"],
      parameters: value.parameters,
    }, label);
    if (value.parameterRefs !== undefined) {
      assert(Array.isArray(value.parameterRefs) && value.parameterRefs.length > 0, `${label}.parameterRefs must be nonempty.`);
      for (const id of value.parameterRefs) identity(id, `${label} parameter record id`);
    }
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
    if (value.sourceDuration !== undefined) {
      assertPositiveTime(value.sourceDuration, `${label}.sourceDuration`);
    }
  } else {
    identity(value.composition, `${label}.composition`);
    assert(acceptsNleMediaTrackRole(track.role) || track.role === "audio",
      `${label} requires a picture or audio Track.`);
  }
}

function assertTrack(value: unknown, trackIds: Set<string>, itemIds: Set<string>): asserts value is NleTrack {
  record(value, "NLE Track");
  identity(value.id, "NLE Track.id");
  assert(!trackIds.has(value.id), `NLE Composition repeats Track ${value.id}.`);
  trackIds.add(value.id);
  if (value.name !== undefined) text(value.name, `NLE Track ${value.id}.name`);
  assert(value.kind === "picture" || value.kind === "audio", `NLE Track ${value.id}.kind is invalid.`);
  onlyKeys(value, value.kind === "audio"
    ? ["id", "name", "kind", "role", "enabled", "audioBus", "gain", "pan", "animations", "sends", "processes", "items"]
    : ["id", "name", "kind", "role", "enabled", "items"], `NLE Track ${value.id}`);
  assert(acceptsNleAdjustTrackRole(value.role, value.kind)
    || (value.kind === "audio" ? value.role === "audio" : value.role === "picture" || isNleComponentTrackRole(value.role)),
    `NLE Track ${value.id}.role is invalid for its Track kind.`);
  assert(typeof value.enabled === "boolean", `NLE Track ${value.id}.enabled must be boolean.`);
  if (value.kind === "audio") {
    if (value.audioBus !== undefined) identity(value.audioBus, `NLE Track ${value.id}.audioBus`);
    if (value.gain !== undefined) assertAudioGain(value.gain, `NLE Track ${value.id}.gain`);
    if (value.pan !== undefined) assertAudioPan(value.pan, `NLE Track ${value.id}.pan`);
    if (value.animations !== undefined) assertAudioAnimations(value.animations, `NLE Track ${value.id}.animations`, false);
    if (value.sends !== undefined) assertAudioSends(value.sends, `NLE Track ${value.id}.sends`);
    if (value.processes !== undefined) assertTrackAudioProcesses(value.processes, `NLE Track ${value.id}.processes`);
  }
  assert(Array.isArray(value.items), `NLE Track ${value.id}.items must be an array.`);
  for (const item of value.items) assertItem(item, value as unknown as NleTrack, itemIds);
  const ordered = (value.items as NleItem[]).toSorted((left, right) => compareExactTemporalValues(left.start, right.start));
  for (let index = 1; index < ordered.length; index++) {
    const before = ordered[index - 1]!;
    const after = ordered[index]!;
    assert(compareExactTemporalValues(nleItemEnd(before), after.start) <= 0,
      `NLE Track ${value.id} has intersecting Items ${before.id} and ${after.id}.`);
  }
}

function assertRelationBinding(
  operator: unknown,
  parameters: unknown,
  label: string,
): void {
  record(operator, `${label}.operator`);
  onlyKeys(operator, ["package", "symbol"], `${label}.operator`);
  assertPackageSymbol(operator as NleProcess["operator"], `${label}.operator`);
  record(parameters, `${label}.parameters`);
  assertImplementationBinding({
    implementation: operator as NleProcess["operator"],
    parameters,
  }, label);
}

function assertRelations(composition: NleComposition, itemIds: Set<string>): void {
  const located = new Map<string, { readonly track: NleTrack; readonly item: NleItem }>();
  for (const track of composition.tracks) {
    for (const item of track.items) located.set(item.id, { track, item });
  }
  const identities = new Set(itemIds);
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
      assert(itemIds.has(item), `NLE Group ${group.id} references missing Item ${item} in Composition ${composition.id}.`);
      assert(!grouped.has(item), `NLE Item ${item} must occur only once across the Groups of Composition ${composition.id}.`);
      grouped.add(item);
    }
  }

  const outgoing = new Map<string, NleTransition>();
  const incoming = new Map<string, NleTransition>();
  for (const value of composition.transitions) {
    record(value, "NLE Transition");
    onlyKeys(value, ["id", "name", "enabled", "outgoing", "incoming", "duration", "operator", "parameters", "parameterRefs", "assets", "animations"], "NLE Transition");
    addIdentity(value.id, "NLE Transition id");
    if (value.name !== undefined) text(value.name, `NLE Transition ${value.id}.name`);
    if (value.enabled !== undefined) assert(typeof value.enabled === "boolean", `NLE Transition ${value.id}.enabled must be boolean.`);
    identity(value.outgoing, `NLE Transition ${value.id}.outgoing`);
    identity(value.incoming, `NLE Transition ${value.id}.incoming`);
    const left = located.get(value.outgoing);
    const right = located.get(value.incoming);
    assert(left !== undefined && right !== undefined, `NLE Transition ${value.id} references a missing Item.`);
    assert(left.track.id === right.track.id, `NLE Transition ${value.id} Items must belong to one Track.`);
    if (left.track.kind === "picture") {
      assert(isNlePicturePresent(left.item) && isNlePicturePresent(right.item),
        `NLE Transition ${value.id} requires Present Items with Picture output.`);
    } else {
      assert(left.item.kind === "present" && left.item.audio !== undefined
        && right.item.kind === "present" && right.item.audio !== undefined,
      `NLE Audio Transition ${value.id} requires Present Items with Audio output.`);
    }
    assert(left.item.enabled && right.item.enabled, `NLE Transition ${value.id} cannot use a disabled Item.`);
    assert(!outgoing.has(left.item.id), `NLE Item ${left.item.id} has multiple outgoing Transitions.`);
    assert(!incoming.has(right.item.id), `NLE Item ${right.item.id} has multiple incoming Transitions.`);
    outgoing.set(left.item.id, value);
    incoming.set(right.item.id, value);
    assert(compareExactTemporalValues(nleItemEnd(left.item), right.item.start) === 0,
      `NLE Transition ${value.id} requires adjacent Items at one cut.`);
    assertTimeShape(value.duration, `NLE Transition ${value.id}.duration`);
    assert(compareExactTemporalValues(value.duration, exactTemporalZero()) > 0, `NLE Transition ${value.id} must have a positive duration.`);
    const window = nleTransitionWindow(right.item.start, value.duration);
    assert(compareExactTemporalValues(window.start, left.item.start) >= 0
      && compareExactTemporalValues(window.end, nleItemEnd(right.item)) <= 0,
    `NLE Transition ${value.id} must fit on both sides of its cut.`);
    assertRelationBinding(value.operator, value.parameters, `NLE Transition ${value.id}`);
    if (value.parameterRefs !== undefined) assertParameterRefs(value.parameterRefs, `NLE Transition ${value.id}.parameterRefs`);
    if (value.assets !== undefined) assertAssetInputs(value.assets, `NLE Transition ${value.id}.assets`);
    if (value.animations !== undefined) assertNleAnimationMap(value.animations, `NLE Transition ${value.id}.animations`, { allowEndEdge: true });
  }
  for (const [id, before] of incoming) {
    const after = outgoing.get(id);
    if (after === undefined) continue;
    const first = nleTransitionWindow(located.get(id)!.item.start, before.duration);
    const second = nleTransitionWindow(located.get(after.incoming)!.item.start, after.duration);
    assert(compareExactTemporalValues(first.end, second.start) <= 0,
      `NLE Transitions ${before.id} and ${after.id} intersect on Item ${id}.`);
  }
  const matteByContent = new Map<string, string>();
  const matteSources = new Set<string>();
  for (const value of composition.mattes) {
    record(value, "NLE Matte");
    onlyKeys(value, ["id", "content", "matte", "mode", "invert", "enabled"], "NLE Matte");
    addIdentity(value.id, "NLE Matte id");
    identity(value.content, `NLE Matte ${value.id}.content`);
    identity(value.matte, `NLE Matte ${value.id}.matte`);
    if (value.mode !== undefined) assert(value.mode === "alpha" || value.mode === "luma", `NLE Matte ${value.id}.mode must be alpha or luma.`);
    if (value.invert !== undefined) assert(typeof value.invert === "boolean", `NLE Matte ${value.id}.invert must be boolean.`);
    if (value.enabled !== undefined) assert(typeof value.enabled === "boolean", `NLE Matte ${value.id}.enabled must be boolean.`);
    const content = located.get(value.content);
    const source = located.get(value.matte);
    assert(content !== undefined && source !== undefined, `NLE Matte ${value.id} references a missing Item.`);
    assert(isNleMatteTarget(content.item, content.track), `NLE Matte ${value.id} target requires a Picture Present or Adjust.`);
    assert(source.track.kind === "picture" && isNlePicturePresent(source.item),
      `NLE Matte ${value.id} source requires a Picture Present.`);
    assert(content.item.enabled && source.item.enabled, `NLE Matte ${value.id} cannot use a disabled Item.`);
    assert(content.item.id !== source.item.id, `NLE Matte ${value.id} cannot sample itself.`);
    assert(!matteByContent.has(content.item.id), `NLE Item ${content.item.id} has multiple Mattes.`);
    assert(nleItemCovers(source.item, content.item), `NLE Matte ${value.id} does not cover content Item ${content.item.id}.`);
    matteByContent.set(content.item.id, source.item.id);
    matteSources.add(source.item.id);
  }
  for (const value of composition.transitions) {
    if (located.get(value.outgoing)!.track.kind !== "picture") continue;
    assert(!matteSources.has(value.outgoing) && !matteSources.has(value.incoming),
      `NLE Transition ${value.id} cannot consume an Item used as a Matte source.`);
  }
  for (const start of matteByContent.keys()) {
    const seen = new Set<string>();
    let current: string | undefined = start;
    while (current !== undefined) {
      assert(!seen.has(current), `NLE Matte dependencies contain a cycle at Item ${current}.`);
      seen.add(current);
      current = matteByContent.get(current);
    }
  }
}

function assertAudioBuses(composition: NleComposition): void {
  const buses = composition.audioBuses ?? [];
  assert(Array.isArray(buses), `NLE Composition ${composition.id}.audioBuses must be an array.`);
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
  for (const track of composition.tracks) {
    if (track.kind !== "audio") continue;
    if (track.audioBus !== undefined) knownBus(track.audioBus, `NLE Track ${track.id}.audioBus`);
    for (const send of track.sends ?? []) knownBus(send.to, `NLE Track ${track.id}.sends`);
  }

  // Every non-master Bus routes to `output` (defaulting to "master"); sends and sidechains stay acyclic inside this Composition.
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
      record(process.operator, `${label} ${process.id}.operator`);
      onlyKeys(process.operator, ["package", "symbol"], `${label} ${process.id}.operator`);
      assertPackageSymbol(process.operator as NleProcess["operator"], `${label} ${process.id}.operator`);
      assert(typeof process.enabled === "boolean", `${label} ${process.id}.enabled must be boolean.`);
      assertImplementationBinding({
        implementation: process.operator as NleProcess["operator"],
        parameters: process.parameters as NleProcess["parameters"],
      }, `${label} ${process.id}.parameters`);
      if (process.parameterRefs !== undefined) assertParameterRefs(process.parameterRefs, `${label} ${process.id}.parameterRefs`);
      if (process.assets !== undefined) assertAssetInputs(process.assets, `${label} ${process.id}.assets`);
      if (process.busInputs !== undefined) {
        record(process.busInputs, `${label} ${process.id}.busInputs`);
        for (const [port, sourceBus] of Object.entries(process.busInputs)) {
          identity(port, `${label} ${process.id}.busInputs port`);
          assert(port !== "signal", `${label} ${process.id}.busInputs cannot rebind primary input signal.`);
          identity(sourceBus, `${label} ${process.id}.busInputs.${port}`);
          knownBus(sourceBus, `${label} ${process.id}.busInputs.${port}`);
          assert(sourceBus !== bus.id, `${label} ${process.id} cannot read its own Audio Bus ${bus.id}.`);
          depend(bus.id, sourceBus);
        }
      }
      let hasActiveRange = false;
      let windowDuration: ExactTemporalValue = { ticks: "1", timeBase: { numerator: 1, denominator: 1 } };
      if (process.activeRange !== undefined) {
        assertRangeShape(process.activeRange, `${label} ${process.id}.activeRange`);
        const active = process.activeRange as { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue };
        assert(compareExactTemporalValues(active.start, exactTemporalZero()) >= 0
          && compareExactTemporalValues(active.start, active.end) < 0,
        `${label} ${process.id}.activeRange must be a non-empty non-negative range.`);
        hasActiveRange = true;
        windowDuration = subtractExactTemporalValues(active.end, active.start);
      }
      if (process.animations !== undefined) {
        assertNleAnimationMap(process.animations, `${label} ${process.id}.animations`, { allowEndEdge: hasActiveRange });
      }
      if (process.controlTime !== undefined) {
        assertProcessTime(process.controlTime, windowDuration, `${label} ${process.id}.controlTime`);
      }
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
    onlyKeys(candidate, ["id", "name", "canvas", "tracks", "audioBuses", "transitions", "mattes", "groups"], "NLE Composition");
    identity(candidate.id, "NLE Composition.id");
    assert(!compositionIds.has(candidate.id), `NLE Project repeats Composition ${candidate.id}.`);
    compositionIds.add(candidate.id);
    text(candidate.name, `NLE Composition ${candidate.id}.name`);
    assertCanvas(candidate.canvas);
    assert(Array.isArray(candidate.tracks), `NLE Composition ${candidate.id}.tracks must be an array.`);
    assert(Array.isArray(candidate.transitions), `NLE Composition ${candidate.id}.transitions must be an array.`);
    assert(Array.isArray(candidate.mattes), `NLE Composition ${candidate.id}.mattes must be an array.`);
    assert(Array.isArray(candidate.groups), `NLE Composition ${candidate.id}.groups must be an array.`);
    const beforeItems = new Set(itemIds);
    for (const track of candidate.tracks) assertTrack(track, trackIds, itemIds);
    const localItemIds = new Set([...itemIds].filter((id) => !beforeItems.has(id)));
    assertAudioBuses(candidate as unknown as NleComposition);
    assertRelations(candidate as unknown as NleComposition, localItemIds);
    for (const relation of [...candidate.transitions, ...candidate.mattes, ...candidate.groups]) {
      assert(!relationIds.has(relation.id), `NLE Project repeats relation ${relation.id}.`);
      relationIds.add(relation.id);
    }
  }
  assert(compositionIds.has(value.rootComposition),
    `NLE Project root Composition ${value.rootComposition} does not exist.`);
  const project = value as unknown as NleProject;
  assertNleParameterReferences(project);
  const compositionsById = new Map(project.compositions.map(composition => [composition.id, composition]));
  const nestedItems: Extract<NlePresentItem, { source: "composition" }>[] = [];
  const references = new Map<string, readonly string[]>();
  for (const composition of value.compositions as unknown as readonly NleComposition[]) {
    const targets: string[] = [];
    for (const track of composition.tracks) {
      for (const item of track.items) {
        if (item.kind !== "present" || item.source !== "composition") continue;
        assert(compositionIds.has(item.composition),
          `NLE Item ${item.id} references missing Composition ${item.composition}.`);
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
    const duration = durations.get(source.id) ?? nleCompositionDuration(project, source);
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
      canvas: structuredClone(value.canvas),
      tracks: [],
      transitions: [],
      mattes: [],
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

export function acceptsNleAdjustTrackRole(role: unknown, medium: NleTrack["kind"]): role is NleAdjustTrackRole {
  return medium === "picture" && (role === "filter" || role === "effect");
}

export function isNlePicturePresent(item: NleItem): item is NlePresentItem & { readonly picture: NonNullable<NlePresentItem["picture"]> } {
  return item.kind === "present" && item.picture !== undefined;
}

export function isNleAudioPresent(item: NleItem): item is NlePresentItem & { readonly audio: NonNullable<NlePresentItem["audio"]> } {
  return item.kind === "present" && item.audio !== undefined;
}

export function isNleMatteTarget(item: NleItem, track: Pick<NleTrack, "kind">): boolean {
  return track.kind === "picture" && (isNlePicturePresent(item) || item.kind === "adjust");
}

export function nleItemCovers(outer: NleItem, inner: NleItem): boolean {
  return compareExactTemporalValues(outer.start, inner.start) <= 0
    && compareExactTemporalValues(nleItemEnd(outer), nleItemEnd(inner)) >= 0;
}

export function findNleComposition(value: NleProject, id: string): NleComposition {
  const composition = value.compositions.find((candidate) => candidate.id === id);
  assert(composition !== undefined, `Unknown NLE Composition: ${id}.`);
  return composition;
}

export function rootNleComposition(value: NleProject): NleComposition {
  return findNleComposition(value, value.rootComposition);
}

/** Expand an explicit Item selection through its Composition relationships. */
export function nleLinkedItems(composition: {
  readonly groups: readonly Pick<NleComposition["groups"][number], "items">[];
  readonly transitions: readonly Pick<NleTransition, "outgoing" | "incoming">[];
  readonly mattes: readonly Pick<NleComposition["mattes"][number], "content" | "matte">[];
}, ids: Iterable<string>): Set<string> {
  const links = [
    ...composition.groups.map(group => group.items),
    ...composition.transitions.map(value => [value.outgoing, value.incoming]),
    ...composition.mattes.map(value => [value.content, value.matte]),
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

export function resolveNlePictureLayout(
  layout: NlePictureLayout,
): NlePictureLayout {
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
