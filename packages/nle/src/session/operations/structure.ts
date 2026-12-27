import { Type as T } from "typebox";
import type { NleCommand } from "../../transaction.js";
import { nlePictureBlendModes } from "../../types.js";
import { bindingPatch, bindings, clear, count, definition, duration, family, gain, id, ids, input, integer, name, object, operation, opt, pan, positive, positiveRate, time, unit } from "./fields.js";
import { mask, motionBlur } from "./picture.js";

const fov = T.Number({ exclusiveMinimum: 0, exclusiveMaximum: 180 });
const colorSpace = T.Enum(["srgb", "linear-srgb"] as const);
const displayTransform = T.Enum(["standard", "filmic", "agx"] as const);
const trackFields = { id: opt(id), before: opt(id), name: opt(name) };
const size = { width: opt(integer(2)), height: opt(integer(2)) };
const composition = object({ composition: id });
const container = object({ container: id });
export const stackTransform = object({
  x: opt(T.Number()), y: opt(T.Number()), z: opt(T.Number()),
  scaleX: opt(positive), scaleY: opt(positive), scaleZ: opt(positive),
  rotationX: opt(T.Number()), rotationY: opt(T.Number()), rotationZ: opt(T.Number()),
  anchorX: opt(T.Number()), anchorY: opt(T.Number()), perspective: opt(positive), parent: opt(id),
});
export const stackTransformPatch = object({
  x: clear(T.Number()), y: clear(T.Number()), z: clear(T.Number()),
  scaleX: clear(positive), scaleY: clear(positive), scaleZ: clear(positive),
  rotationX: clear(T.Number()), rotationY: clear(T.Number()), rotationZ: clear(T.Number()),
  anchorX: clear(T.Number()), anchorY: clear(T.Number()), perspective: clear(positive), parent: clear(id),
});
const clipRect = object({ x: T.Number(), y: T.Number(), width: positive, height: positive });
const group = object({ group: id });
const record = object({ record: id });
const values = T.Record(T.String(), T.Unknown());
const grade = { record: "shared-grade" };

export const structureOperations = family("structure",
  operation("project.update", { name: opt(name), rootComposition: opt(id), editRate: opt(positiveRate) }, object({ project: id }),
    "Edit project settings. Later frame literals in this batch use the updated edit rate.", { name: "Launch Cut", editRate: 24 }),
  definition("project.transact", object({
    kind: T.Literal("project.transact"),
    commands: T.Array(T.Unsafe<NleCommand>(T.Object({ kind: id }, {
      description: "Raw @hypit/nle NleCommand. Command fields are interpreted by the transaction owner. Use exact values.",
    }))),
  }), null, "Run raw NLE commands in this batch. The receipt reports a command count without a result object.",
  { commands: [{ kind: "project.update", name: "Final Cut" }] }),
  definition("track.create", T.Union([
    input("track.create", { ...trackFields, trackKind: T.Literal("picture"), parentStack: opt(id), parentSpace: opt(id) }),
    input("track.create", { ...trackFields, trackKind: T.Literal("audio"), audioBus: opt(id), gain: opt(gain), pan: opt(pan) }),
    input("track.create", { ...trackFields, trackKind: T.Literal("signal"), enabled: opt(T.Boolean()) }),
    input("track.create", { ...trackFields, trackKind: T.Literal("rig"), enabled: opt(T.Boolean()) }),
  ]), object({ track: id }), "Create a picture, audio, offscreen picture signal, or Null transform rig track. Supply id to reference it later in the batch.",
  { trackKind: "picture", id: "titles" }, { trackKind: "audio", id: "voice", pan: 0 }, { trackKind: "signal", id: "matte-sig", name: "Matte Signal" }, { trackKind: "rig", id: "rig-root", name: "Master Rig" }),
  definition("picture-container.create", T.Union([
    input("picture-container.create", {
      containerKind: T.Literal("stack"),
      id: opt(id), name: opt(name), enabled: opt(T.Boolean()), isolate: T.Boolean(),
      parentStack: opt(id), before: opt(id),
      transform: opt(stackTransform), clip: opt(clipRect), motionBlur: opt(motionBlur),
      opacity: opt(unit), blendMode: opt(T.Enum(nlePictureBlendModes)), mask: opt(mask),
    }),
    input("picture-container.create", {
      containerKind: T.Literal("space"),
      id: opt(id), name: opt(name), enabled: opt(T.Boolean()),
      parentStack: opt(id), before: opt(id),
      opacity: opt(unit), blendMode: opt(T.Enum(nlePictureBlendModes)), motionBlur: opt(motionBlur), mask: opt(mask),
    }),
  ]), container, "Create a coaxial picture track stack (isolate=false|true) or shared 3D projection space container.",
  { containerKind: "stack", id: "card-stack", name: "Card Stack", isolate: true, opacity: 0.8 },
  { containerKind: "space", id: "stage-3d", name: "3D Stage" }),
  operation("picture-container.update", {
    container: id, name: clear(T.String()), enabled: opt(T.Boolean()),
    transform: clear(stackTransformPatch), clip: clear(clipRect), motionBlur: clear(motionBlur),
    opacity: clear(unit), blendMode: clear(T.Enum(nlePictureBlendModes)), mask: clear(mask),
  }, container, "Update a picture stack or 3D space container's metadata, compositing properties, or stack transform/clip.",
  { container: "card-stack", opacity: 0.5 }),
  operation("picture-container.remove", { container: id }, container,
    "Remove an empty picture stack or 3D space container.", { container: "card-stack" }),
  operation("camera-shot.create", {
    id: opt(id), space: id, cameraTrackId: opt(id), name: opt(name), start: time, duration, enabled: opt(T.Boolean()),
    x: T.Number(), y: T.Number(), z: T.Number(),
    targetX: opt(T.Number()), targetY: opt(T.Number()), targetZ: opt(T.Number()),
    fov: opt(fov), near: opt(positive), far: opt(positive), roll: opt(T.Number()),
    rotationX: opt(T.Number()), rotationY: opt(T.Number()), rotationZ: opt(T.Number()),
    parent: opt(id), before: opt(id),
  }, object({ item: id, space: id }),
  "Add a timed camera shot segment to a 3D picture space's camera track.",
  { id: "cam-1", space: "stage-3d", start: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } }, duration: { ticks: "60", timeBase: { numerator: 1, denominator: 30 } }, x: 320, y: 180, z: 1200 }),
  operation("camera-shot.update", {
    item: id, name: clear(T.String()), enabled: opt(T.Boolean()),
    x: opt(T.Number()), y: opt(T.Number()), z: opt(T.Number()),
    targetX: clear(T.Number()), targetY: clear(T.Number()), targetZ: clear(T.Number()),
    fov: clear(fov), near: clear(positive), far: clear(positive), roll: clear(T.Number()),
    rotationX: clear(T.Number()), rotationY: clear(T.Number()), rotationZ: clear(T.Number()),
    parent: clear(id),
  }, object({ item: id }),
  "Update a timed camera shot segment on a 3D picture space's camera track.",
  { item: "cam-1", fov: 45 }),
  operation("rig-item.create", {
    id: opt(id), rig: id, name: opt(name), start: time, duration, enabled: opt(T.Boolean()),
    x: opt(T.Number()), y: opt(T.Number()), z: opt(T.Number()),
    scaleX: opt(positive), scaleY: opt(positive), scaleZ: opt(positive),
    rotationX: opt(T.Number()), rotationY: opt(T.Number()), rotationZ: opt(T.Number()),
    anchorX: opt(T.Number()), anchorY: opt(T.Number()), parent: opt(id), before: opt(id),
  }, object({ item: id, rig: id }),
  "Add a timed Null transform segment to a picture rig track.",
  { id: "xf-1", rig: "rig-root", start: { ticks: "0", timeBase: { numerator: 1, denominator: 30 } }, duration: { ticks: "60", timeBase: { numerator: 1, denominator: 30 } }, x: 100, y: 50 }),
  operation("rig-item.update", {
    item: id, name: clear(T.String()), enabled: opt(T.Boolean()),
    x: opt(T.Number()), y: opt(T.Number()), z: clear(T.Number()),
    scaleX: clear(positive), scaleY: clear(positive), scaleZ: clear(positive),
    rotationX: clear(T.Number()), rotationY: clear(T.Number()), rotationZ: clear(T.Number()),
    anchorX: clear(T.Number()), anchorY: clear(T.Number()), parent: clear(id),
  }, object({ item: id }),
  "Update a Null transform segment on a picture rig track.",
  { item: "xf-1", rotationZ: 15, parent: null }),
  operation("composition.select", { target: id }, composition,
    "Set the target for subsequent batch steps. The document and Studio navigation stay unchanged.", { target: "main" }),
  operation("composition.create", { id: opt(id), name, ...size, colorSpace: opt(colorSpace), displayTransform: opt(displayTransform), before: opt(id) }, composition,
    "Create a composition, optionally before a sibling.", { id: "intro", name: "Intro", width: 1920, height: 1080 }),
  operation("composition.update", { target: opt(id), name: opt(name), ...size, colorSpace: opt(colorSpace), displayTransform: opt(displayTransform) }, composition,
    "Rename, resize, or change the working color space / display transform of the target composition. Omit target to edit the active composition.", { target: "main", width: 1080, height: 1920 },
    { anyOf: ["name", "width", "height", "colorSpace", "displayTransform"].map(field => ({ required: [field] })) }),
  operation("composition.move", { target: id, before: opt(id) }, composition,
    "Move a composition before a sibling or to the end.", { target: "intro", before: "main" }),
  operation("composition.remove", { target: id }, composition,
    "Remove an unreferenced composition.", { target: "intro" }),
  operation("composition.compound", {
    id: opt(id), itemId: opt(id), audioItemId: opt(id), groupId: opt(id), items: ids, name,
  }, object({ item: id, composition: id, audioItem: opt(id) }),
  "Move selected items into a new composition and place the nested result.",
  { id: "intro", itemId: "intro-clip", name: "Intro", items: ["shot", "title"] }),
  operation("composition.duplicate", { id: opt(id), source: id }, composition,
    "Copy a composition and assign fresh identities to its contents.", { source: "intro", id: "intro-copy" }),
  operation("composition.make-unique", { item: id }, object({ item: id, composition: id }),
    "Give a nested item its own copy of the source composition.", { item: "intro-clip" }),
  operation("composition.explode", { item: id }, object({ item: id, count }),
    "Expand a nested composition into the parent timeline.", { item: "intro-clip" }),
  operation("group.link", { id: opt(id), items: T.Array(id, { minItems: 2 }) }, group,
    "Link at least two items for editing.", { id: "pair", items: ["shot", "sound"] }),
  operation("group.unlink", { group: id, items: opt(ids) }, group,
    "Unlink selected group members. Omit items to dissolve the group.", { group: "pair" }),
  operation("parameter-record.create", {
    id: opt(id), name, target: opt(T.Enum(["component", "operator"] as const)), component: object({ package: id, symbol: id }),
    group: id, parameters: opt(values), assets: opt(bindings),
  }, record, "Create a shared parameter record for a component or operator group.",
  { id: grade.record, name: "Warm Film", target: "operator", component: { package: "example/color", symbol: "grade" },
    group: "grade", parameters: { exposure: 0.25 } }),
  operation("parameter-record.update", {
    record: id, name: opt(name), parameters: opt(values), assets: opt(bindingPatch), merge: opt(T.Boolean()),
  }, record,
    "Rename and/or update a shared parameter record. Set merge to false to replace parameters and assets.",
    { ...grade, parameters: { exposure: 0.5 } },
    { anyOf: [{ required: ["name"] }, { required: ["parameters"] }, { required: ["assets"] }] }),
  operation("parameter-record.remove", { record: id }, record, "Remove a shared parameter record.", grade),
);
