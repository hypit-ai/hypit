import { Type as T } from "typebox";
import {
  bindingPatch, bindings, clear, controlTime, count, definition, edge, family, id, input, integer, medium,
  object, offering, operation, opt, overrides, range,
} from "./fields.js";
import { mask, pictureInputsMap, pictureInputsPatch } from "./picture.js";

const create = { ...offering, id: opt(id), before: opt(id), activeRange: opt(range), controlTime: opt(controlTime) };
const patch = { ...overrides, enabled: opt(T.Boolean()), activeRange: clear(range), controlTime: clear(controlTime) };

export const processMaterializeTarget = T.Union([
  object({ kind: T.Literal("items"), items: T.Array(id, { minItems: 1, uniqueItems: true }) }),
  object({ kind: T.Literal("stack"), stack: id }),
  object({ kind: T.Literal("audio-track"), track: id }),
  object({ kind: T.Literal("audio-bus"), bus: id }),
], { "x-nle-name": "NleStudioProcessMaterializeTarget" });

export const processTarget = T.Union([
  object({ kind: T.Literal("item"), item: id, medium }),
  object({ kind: T.Literal("stack"), stack: id }),
  object({ kind: T.Literal("audio-track"), track: id }),
  object({ kind: T.Literal("audio-bus"), bus: id }),
], { "x-nle-name": "NleStudioProcessTarget" });

const itemTarget = { item: id, medium, process: id };
const processResult = object({
  item: opt(id),
  stack: opt(id),
  track: opt(id),
  bus: opt(id),
  process: id,
});
const materializeResult = object({
  count: opt(count),
  item: opt(id),
  stack: opt(id),
  track: opt(id),
  bus: opt(id),
  process: opt(id),
});

const gradeTarget = { target: { kind: "item", item: "shot", medium: "picture" }, process: "grade" };
const itemGrade = { item: "shot", medium: "picture", process: "grade" };

export const processOperations = family("item-and-effects",
  operation("process.materialize", {
    ...create,
    target: processMaterializeTarget,
    pictureInputs: opt(pictureInputsMap),
    mask: opt(mask),
    busInputs: opt(bindings),
  }, materializeResult,
  "Attach an installed process to timeline items, an isolated picture stack, an audio track, or an audio bus.",
  { id: "grade", package: "@hypit/color-fine", offering: "grade", target: { kind: "items", items: ["shot"] }, parameters: { exposure: 0.3 } }),
  operation("process.update", {
    target: processTarget,
    process: id,
    ...patch,
    pictureInputs: opt(pictureInputsPatch),
    mask: clear(mask),
    busInputs: opt(bindingPatch),
  }, processResult,
  "Edit a process on an item, isolated stack, audio track, or audio bus (parameters, enabled state, timing, mask, assets, picture inputs, or bus inputs). Use null to clear nullable fields.",
  { ...gradeTarget, parameters: { saturation: 0.2 }, activeRange: { start: 1, end: 4 } }),
  operation("process.move", { target: processTarget, process: id, before: opt(id) }, processResult,
    "Move a process before another process on the same host or to the end.", gradeTarget),
  operation("process.remove", { target: processTarget, process: id }, processResult,
    "Remove a process from an item, isolated stack, audio track, or audio bus.", gradeTarget),
  definition("process.timing", T.Union([
    input("process.timing", { ...itemTarget, edge, durationFrames: opt(integer(1)) }),
    input("process.timing", { ...itemTarget, edge: T.Literal("mapping") }),
  ]), object({ item: id, process: id }), "Anchor an item process to an item edge or restore mapped control time.",
  { ...itemGrade, edge: "start", durationFrames: 12 }, { ...itemGrade, edge: "mapping" }),
);
