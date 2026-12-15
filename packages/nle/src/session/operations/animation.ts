import { Type as T, type TProperties } from "typebox";
import {
  nleAnimatedValueTypes,
  nleAnimationLoops,
  nleEasingNames,
  nleValueComponents,
  type NleAnimationMap,
  type NleKeyframeAnimatedTrack,
} from "../../animated.js";
import { clear, edge, family, id, medium, name, object, offset, operation, opt } from "./fields.js";

const pair = T.Tuple([T.Number(), T.Number()]);
const triple = T.Tuple([T.Number(), T.Number(), T.Number()]);
const vector = T.Union([pair, triple]);
const scaleOrOffset = T.Union([T.Number(), pair, triple]);
const componentField = opt(T.Enum(nleValueComponents));
export const path = object({
  closed: T.Boolean(),
  points: T.Array(object({ p: pair, in: opt(pair), out: opt(pair) }), { minItems: 2 }),
}, { "x-nle-path": true, "x-nle-name": "NleAnimatedPath" });

const easing = T.Union([T.Enum(nleEasingNames), object({
  cubicBezier: T.Tuple([T.Number(), T.Number(), T.Number(), T.Number()]),
})]);
const anchor = { at: offset, edge: opt(edge), easing: opt(easing) };
const spatial = { value: vector, inTangent: opt(vector), outTangent: opt(vector) };
const loop = opt(T.Enum(nleAnimationLoops));
export const numberTrack = T.Union([
  object({
    type: opt(T.Literal("number")), loop,
    keyframes: T.Array(object({ ...anchor, value: T.Number() }), { minItems: 1 }),
  }),
  object({
    ref: id, type: opt(T.Literal("number")), component: componentField,
    scale: opt(T.Number()), offset: opt(T.Number()), min: opt(T.Number()), max: opt(T.Number()),
  }),
  object({
    projectSpace: id, projectTarget: opt(id), projectRig: opt(id), projectPoint: opt(triple),
    type: opt(T.Literal("number")), component: opt(T.Enum(["x", "y"] as const)),
    scale: opt(T.Number()), offset: opt(T.Number()), min: opt(T.Number()), max: opt(T.Number()),
  }),
], { "x-nle-name": "NleNumberAnimatedTrack" });

// The animation reader checks the property's value type, allowed interpolation, clock and anchor ordering.
export const keyframe = T.Unsafe<NleKeyframeAnimatedTrack["keyframes"][number]>(T.Union([
  object({ ...anchor, value: T.Union([T.Number(), T.String(), T.Boolean(), path]) }),
  object({ ...anchor, ...spatial, roving: opt(T.Literal(false)) }),
  object({ ...spatial, roving: T.Literal(true) }),
], { "x-nle-name": "NleKeyframe" }));
const animation = {
  type: opt(T.Enum(nleAnimatedValueTypes)),
  loop,
  keyframes: opt(T.Array(keyframe, { minItems: 1, "x-nle-keyframes": true })),
  ref: opt(id),
  component: componentField,
  scale: opt(scaleOrOffset),
  offset: opt(scaleOrOffset),
  min: opt(T.Number()),
  max: opt(T.Number()),
  projectSpace: opt(id),
  projectTarget: opt(id),
  projectRig: opt(id),
  projectPoint: opt(triple),
};
export const maskAnimations = T.Unsafe<NleAnimationMap>(T.Record(T.String(), object(animation)));

function address<K extends string, P extends TProperties>(kind: K, fields: P) {
  return object({ kind: T.Literal(kind), ...fields });
}
export const animateTarget = T.Union([
  address("item", { item: id }), address("component", { item: id }),
  address("process", { item: id, medium, process: id }), address("mask", { item: id, process: opt(id) }),
  address("stack", { stack: id }),
  address("stack-process", { stack: id, process: id }),
  address("stack-mask", { stack: id, process: opt(id) }),
  address("space", { space: id }),
  address("space-mask", { space: id }),
  address("transition", { transition: id }),
  address("track", { track: id }), address("track-process", { track: id, process: id }), address("track-send", { track: id, to: id }),
  address("bus", { bus: id }), address("bus-process", { bus: id, process: id }), address("bus-send", { bus: id, to: id }),
], { "x-nle-name": "NleStudioAnimateTarget" });
const animated = object({
  target: T.Enum(animateTarget.anyOf.map(entry => entry.properties.kind.const)), property: opt(id),
  item: opt(id), stack: opt(id), space: opt(id), process: opt(id), transition: opt(id), track: opt(id), bus: opt(id), to: opt(id),
});
const valResult = object({ val: id });
const example = { target: { kind: "item", item: "shot" }, property: "opacity" };
export const animationOperations = family("item-and-effects",
  operation("val.create", {
    id: opt(id), name: opt(name), type: opt(T.Enum(nleAnimatedValueTypes)), loop,
    keyframes: T.Array(keyframe, { minItems: 1, "x-nle-keyframes": true }),
    before: opt(id),
  }, valResult,
  "Create a Composition-level shared time-varying <val> channel on the Composition clock.",
  { id: "beat", name: "Beat Pulse", loop: "cycle", keyframes: [{ at: 0, value: 0 }, { at: "1/2", value: 1 }, { at: "1/1", value: 0 }] }),
  operation("val.update", {
    val: id, name: clear(name), type: opt(T.Enum(nleAnimatedValueTypes)), loop: clear(T.Enum(nleAnimationLoops)),
    keyframes: opt(T.Array(keyframe, { minItems: 1, "x-nle-keyframes": true })),
  }, valResult,
  "Update a Composition-level <val> channel's name, type, loop, or keyframes.",
  { val: "beat", name: "Master Beat" }),
  operation("val.remove", { val: id }, valResult,
    "Remove an unused Composition-level <val> channel.",
    { val: "beat" }),
  operation("animate.set", { target: animateTarget, property: id, ...animation, autoOrient: opt(T.Boolean()) }, animated,
    "Set a property track using inline keyframes, a shared <val> ref, or a 3D->2D point projection. End-anchored times are offsets from the end.",
    { ...example, keyframes: [{ at: 0, value: 0 }, { at: "f:12", value: 1 }] }),
  operation("animate.remove", { target: animateTarget, property: opt(id) }, animated,
    "Remove a property track. Omit property to remove all animation on this target.", example),
);
