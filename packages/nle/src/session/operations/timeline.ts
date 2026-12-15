import { Type as T } from "typebox";
import { count, edge, family, id, ids, integer, object, offset, operation, opt, positiveRate, speed, time } from "./fields.js";

const edited = object({ count });
const moved = object({ track: id });
const item = { item: id };
const example = { item: "shot" };
const selection = { items: ["shot"] };
const scoped = { tracks: ["video", "voice"] };
const trackTarget = object({ kind: T.Literal("track"), track: id });

export const timelineOperations = family("timeline",
  operation("timeline.trim", { items: ids, edge, at: time }, edited,
    "Trim the selected edges to a timeline position.", { ...selection, edge: "end", at: 4.5 }),
  operation("timeline.ripple-trim", { ...item, tracks: ids, at: time }, edited,
    "Trim an item's end and shift downstream items on the specified tracks.", { ...example, ...scoped, at: 3 }),
  operation("timeline.slip", { ...item, delta: offset }, edited,
    "Shift the source window while keeping the item's timeline position and duration.", { ...example, delta: "-1/2" }),
  operation("timeline.roll", { left: id, right: id, at: time }, edited,
    "Move the cut between two distinct adjacent items on one track.", { left: "shot", right: "next", at: 5.25 }),
  operation("timeline.slide", { ...item, delta: offset }, edited,
    "Move an item and trim its two neighbors to keep total duration constant.", { ...example, delta: "f:-3" }),
  operation("timeline.retime", { ...item, rate: speed }, edited,
    "Set playback speed. A negative rate reverses playback.", { ...example, rate: "3/2" }),
  operation("timeline.rate-stretch", { ...item, edge, at: time, includeGroup: opt(T.Boolean()) },
    object({ count, rateNumerator: integer(Number.MIN_SAFE_INTEGER), rateDenominator: integer(1) }),
    "Move an edge and adjust playback speed while preserving the source span.", { ...example, edge: "end", at: 5 }),
  operation("timeline.speed-curve", { ...item, points: T.Array(object({ source: time, rate: positiveRate }), { minItems: 2 }) }, edited,
    "Set a speed curve with increasing source positions and positive rates.",
    { ...example, points: [{ source: 0, rate: 1 }, { source: 4, rate: 2 }] }),
  operation("timeline.split", { items: ids, at: time }, edited,
    "Split the selected items at a timeline position.", { ...selection, at: 2.5 }),
  operation("timeline.remove", { items: ids }, edited, "Remove the selected items and leave gaps.", selection),
  operation("timeline.ripple-remove", { items: ids, tracks: ids }, edited,
    "Remove the selection and close the gap on the specified tracks.", { ...selection, ...scoped }),
  operation("timeline.close-gap", { tracks: ids, at: time }, edited,
    "Close the gap at the given position across the specified tracks.", { ...scoped, at: 4 }),
  operation("timeline.drop", {
    anchor: id, items: ids, delta: offset,
    alignment: opt(object({ item: id, edge, neighbor: id })),
    target: T.Union([trackTarget, object({ kind: T.Literal("gap"), before: opt(id) })]),
  }, moved, "Move a selection relative to its anchor item. Alignment requires a track destination.",
  { ...selection, anchor: "shot", delta: 1, target: { kind: "track", track: "video" } },
  { dependentSchemas: { alignment: { properties: { target: trackTarget } } } }),
  operation("timeline.track-reorder", { track: id, before: opt(id) }, moved,
    "Move a track before another track or to the end.", { track: "titles", before: "video" }),
);

export const replacementOperations = family("replace-and-paste",
  operation("media.replace", {
    ...item, media: id, fit: opt(T.Enum(["trim", "stretch", "error"] as const)),
    sourceStart: opt(T.Enum(["zero", "preserve"] as const)), includeGroup: opt(T.Boolean()),
  }, object({ count, item: id }), "Replace a media source while retaining the item's timeline placement.",
  { ...example, media: "assets/plate/plate.media.json", fit: "stretch", includeGroup: true }),
  operation("attributes.paste", {
    source: id, targets: ids, fields: T.Array(T.Enum([
      "frame", "transform", "motionBlur", "opacity", "blendMode", "pictureProcesses", "audioProcesses", "retime",
    ] as const), { minItems: 1 }), processMode: opt(T.Enum(["replace", "append"] as const)),
  }, edited, "Copy selected attributes to one or more items.",
  { source: "shot", targets: ["next"], fields: ["frame", "transform", "opacity"] }),
);
