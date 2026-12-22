import { Type as T } from "typebox";
import {
  controlTime, count, destination, duration, family, id, ids, integer, lengthFields, object, offering, oneLength, operation, opt,
  paired, placed, positive, positiveRate, reconstruction, time, timeMapping,
} from "./fields.js";
import { mask, pictureFrame, pictureInputsMap, pictureTransform } from "./picture.js";
import { nlePictureBlendModes } from "../../types.js";

const present = { id: opt(id), audioId: opt(id), groupId: opt(id), at: time, track: opt(id), insertTracks: opt(ids) };
const insertion = { dependentRequired: { insertTracks: ["track"] } };
const offered = { ...offering, id: opt(id), at: time, ...lengthFields, track: opt(id), target: opt(destination) };
const location = { ...oneLength, allOf: [{ not: { required: ["track", "target"] } }] };
const media = "assets/plate/plate.media.json";

export const placementOperations = family("materialize",
  operation("media.drop", { media: id, at: time, target: destination }, placed,
    "Drop project media onto a track or into a gap. Use before to choose the gap above a track.",
    { media, at: 0, target: { gap: true } }),
  operation("media.materialize", {
    ...present, media: id, ...lengthFields, sourceStart: opt(time), medium: opt(T.Enum(["both", "audio", "picture"] as const)),
    audioStream: opt(integer(0)), frame: opt(pictureFrame), transform: opt(pictureTransform),
    posterize: opt(positiveRate), reconstruction: opt(reconstruction),
  }, paired, "Place media. Choose duration or durationFrames. insertTracks requires track. Paired audio can yield audioItem, audioTrack and group.",
  { id: "shot", media, at: 0, duration: "f:30" }, { ...oneLength, ...insertion }),
  operation("media.place-on-new-tracks", { media: ids, at: time }, object({ item: id, count }),
    "Place media on new tracks at a common timeline position.", { media: [media], at: 0 }),
  operation("composition.materialize", { ...present, source: id }, paired,
    "Place a nested composition at its own duration. insertTracks requires track.", { source: "intro", id: "intro-clip", at: 0 }, insertion),
  operation("component.materialize", {
    ...offered, insertTracks: opt(ids), frame: opt(pictureFrame), transform: opt(pictureTransform),
    pictureInputs: opt(pictureInputsMap), sourceSize: opt(object({ width: positive, height: positive })),
    sourceDuration: opt(duration), sourceTime: opt(timeMapping),
  }, placed,
    "Place an installed component. Choose track or target. Inserting requires a specific destination track.",
    { id: "title", package: "@hypit/text-fine", offering: "text", at: 0, duration: 3 },
    { ...location, dependentSchemas: { insertTracks: { anyOf: [
      { required: ["track"] }, { required: ["target"], properties: { target: { required: ["track"] } } },
    ] } } }),
  operation("adjust.materialize", {
    ...offered,
    processId: opt(id),
    opacity: opt(T.Number({ minimum: 0, maximum: 1 })),
    blendMode: opt(T.Enum(nlePictureBlendModes)),
    pictureInputs: opt(pictureInputsMap),
    mask: opt(mask),
    controlTime: opt(controlTime),
  }, placed,
    "Place an adjustment stack over the timeline. Choose track or target.",
    { id: "look", package: "@hypit/color-fine", offering: "grade", at: 0, duration: 5 }, location),
);

export const freezeOperation = family("timeline",
  operation("media.freeze", { id: opt(id), item: id, at: time, ...lengthFields }, placed,
    "Freeze a sampled media picture at the given timeline position.", { id: "still", item: "shot", at: 3, duration: 1.5 }, oneLength),
);
