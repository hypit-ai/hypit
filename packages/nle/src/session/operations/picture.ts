import { Type as T, type TProperties } from "typebox";
import { nlePictureBlendModes, nlePictureMotionBlurAnchors, nleEffectMaskChannels, nlePathEffectMaskModes } from "../../types.js";
import { clear, duration, family, gain, id, integer, object, operation, opt, overrides, pan, positive, positiveRate, reconstruction, sourceWindow, timeMapping, unit } from "./fields.js";
import { maskAnimations, path } from "./animation.js";

const fit = T.Enum(["fill", "contain", "cover"] as const);
const inset = T.Number({ minimum: 0, exclusiveMaximum: 1 });
const cropInsetFields = { cropLeft: inset, cropTop: inset, cropRight: inset, cropBottom: inset };
const frameRequired = { width: positive, height: positive, fit };
const frameOptional = { contentX: unit, contentY: unit, ...cropInsetFields };
const transformFields = {
  x: T.Number(), y: T.Number(), z: T.Number(),
  scaleX: positive, scaleY: positive,
  rotationX: T.Number(), rotationY: T.Number(), rotationZ: T.Number(),
  perspective: positive, backfaceVisible: T.Boolean(), mirrored: T.Boolean(),
  anchorX: T.Number(), anchorY: T.Number(), parent: id,
};
function optionalFields<P extends TProperties>(fields: P) {
  return Object.fromEntries(Object.entries(fields).map(([name, schema]) => [name, opt(schema)])) as
    { [K in keyof P]: ReturnType<typeof opt<P[K]>> };
}
function clearableFields<P extends TProperties>(fields: P) {
  return Object.fromEntries(Object.entries(fields).map(([name, schema]) => [name, clear(schema)])) as
    { [K in keyof P]: ReturnType<typeof clear<P[K]>> };
}
export const pictureFrame = object({ ...frameRequired, ...optionalFields(frameOptional) });
export const pictureFramePatch = object({ ...optionalFields(frameRequired), ...clearableFields(frameOptional) });
export const pictureTransform = object(optionalFields(transformFields));
export const pictureTransformPatch = object(clearableFields(transformFields));
export const motionBlur = object({ shutterAngle: opt(T.Number({ exclusiveMinimum: 0, maximum: 360 })), anchor: opt(T.Enum(nlePictureMotionBlurAnchors)) });

const optionalCropInsets = optionalFields(cropInsetFields);
export const pictureInput = T.Union([
  object({ source: T.Literal("signal"), signal: id, ...optionalCropInsets, fit: opt(fit) }),
  object({
    source: T.Literal("media"), asset: object({ path: id }),
    sourceTime: opt(timeMapping), reconstruction: opt(reconstruction), ...optionalCropInsets, fit: opt(fit),
  }),
  object({
    source: T.Literal("composition"), composition: id,
    sourceTime: opt(timeMapping), sourceWindow: opt(sourceWindow), ...optionalCropInsets, fit: opt(fit),
  }),
], { "x-nle-name": "NlePictureInput" });
export const pictureInputsMap = T.Record(T.String(), pictureInput, { propertyNames: { minLength: 1 } });
export const pictureInputsPatch = T.Record(T.String(), T.Union([pictureInput, T.Null()]), { propertyNames: { minLength: 1 } });

const maskFields = { feather: opt(gain), opacity: opt(unit), invert: opt(T.Boolean()), animations: opt(maskAnimations) };
export const mask = T.Union([
  object({ ...maskFields, kind: T.Literal("path"), expansion: opt(T.Number()), paths: T.Array(object({
    id, mode: opt(T.Enum(nlePathEffectMaskModes)), path,
    opacity: opt(unit), invert: opt(T.Boolean()),
  })) }),
  object({ ...maskFields, kind: T.Literal("picture"), input: pictureInput, channel: opt(T.Enum(nleEffectMaskChannels)) }),
], { "x-nle-name": "NleEffectMask" });

export const pictureOperations = family("item-and-effects",
  operation("item.patch", {
    item: id, name: clear(T.String()), enabled: opt(T.Boolean()),
    frame: opt(pictureFramePatch), transform: clear(pictureTransformPatch),
    motionBlur: clear(motionBlur), opacity: clear(unit), blendMode: clear(T.Enum(nlePictureBlendModes)),
    sourceTime: opt(timeMapping), sourceWindow: clear(sourceWindow),
    posterize: clear(positiveRate), reconstruction: clear(reconstruction),
    sourceSize: clear(object({ width: positive, height: positive })),
    sourceDuration: clear(duration),
    gain: clear(gain), pan: clear(pan), audioStream: clear(integer(0)), ...overrides,
    pictureInputs: opt(pictureInputsPatch), mask: clear(mask),
  }, object({ item: id }),
  "Merge Stage-1 frame, Stage-3 transform, timing/sourceTime/sourceWindow/reconstruction/sourceSize/sourceDuration, picture inputs, and parameters. Omitted fields stay unchanged. Use null on nullable fields to reset them. Crop insets must leave positive source area.",
  { item: "shot", frame: { fit: "cover", cropLeft: 0.1 }, transform: { rotationZ: 15, scaleX: null }, opacity: 0.8 }),
);
