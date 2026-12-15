import { Type as T } from "typebox";
import { nleAudioCrossfadeCurves } from "../../types.js";
import { numberTrack } from "./animation.js";
import {
  clear, definition, family, gain, id, input, lengthFields, name, object, offering,
  oneLength, operation, opt, overrides, pan, time,
} from "./fields.js";
import { pictureInputsMap, pictureInputsPatch } from "./picture.js";

const pair = { items: T.Tuple([id, id], { uniqueItems: true }) };
const cut = { track: id, at: time };
const transition = { transition: id };
const transitionResult = object(transition);
const offered = { ...offering, ...lengthFields, pictureInputs: opt(pictureInputsMap) };
const addTransition = { ...offered, id: opt(id) };
const dissolve = { package: "@hypit/motion-fine", offering: "dissolve" };
const example = { transition: "join" };

export const transitionOperations = family("item-and-effects",
  definition("transition.materialize", T.Union([
    input("transition.materialize", { ...addTransition, ...pair }, oneLength),
    input("transition.materialize", { ...addTransition, ...cut }, oneLength),
  ]), transitionResult, "Place a picture transition at a cut using adjacent items or a track and time.",
  { ...dissolve, id: "join", items: ["shot", "next"], duration: 0.5 }, { ...dissolve, track: "video", at: 3 }),
  operation("transition.replace", { ...offered, ...transition }, transitionResult,
    "Replace a transition with an installed offering.", { ...example, ...dissolve }, oneLength),
  operation("transition.update", { ...transition, ...overrides, ...lengthFields, pictureInputs: opt(pictureInputsPatch), name: clear(T.String()), enabled: opt(T.Boolean()) },
    transitionResult, "Edit transition parameters, duration, name, assets, picture inputs, or activation.", { ...example, duration: 0.75 }, oneLength),
  operation("transition.remove", transition, transitionResult, "Remove a transition.", example),
);

const curve = opt(T.Enum(nleAudioCrossfadeCurves));
const addFade = { id: opt(id), ...lengthFields, curve };
const fade = object({ crossfade: id });
const bus = object({ bus: id });
const track = object({ track: id });
const send = object({ to: id, gain: opt(gain), animations: opt(object({ gain: opt(numberTrack) })) });
const mix = {
  enabled: opt(T.Boolean()), gain: clear(gain), pan: clear(pan), sends: clear(T.Array(send)),
  animations: clear(object({ gain: opt(numberTrack), pan: opt(numberTrack) })),
};

export const mixOperations = family("audio-mixing",
  definition("crossfade.add", T.Union([
    input("crossfade.add", { ...addFade, ...pair }, oneLength),
    input("crossfade.add", { ...addFade, ...cut }, oneLength),
  ]), fade, "Add an audio crossfade using adjacent items or a track and time.",
  { id: "fade", items: ["sound", "next-sound"], duration: 0.4, curve: "equal-power" }, { track: "voice", at: 3 }),
  operation("crossfade.update", { crossfade: id, ...lengthFields, curve, enabled: opt(T.Boolean()) }, fade,
    "Edit crossfade duration, curve or activation.", { crossfade: "fade", curve: "linear" }, oneLength),
  operation("crossfade.remove", { crossfade: id }, fade, "Remove a crossfade.", { crossfade: "fade" }),
  operation("track.update", { track: id, name: clear(T.String()), audioBus: clear(id), ...mix }, track,
    "Rename or enable any track (picture, audio, signal, or rig). Audio tracks also accept gain, pan, routing, sends and animations.",
    { track: "voice", gain: 0.9, audioBus: "dialogue", sends: [{ to: "aux", gain: 0.25 }] }),
  operation("track.remove", { track: id }, track, "Remove an empty picture, audio, unreferenced signal, or unreferenced rig track.", { track: "voice" }),
  operation("audio-bus.create", { id: opt(id), name, output: opt(id) }, bus,
    "Create an audio bus in the composition.", { id: "dialogue", name: "Dialogue" }),
  operation("audio-bus.update", { bus: id, name: opt(name), output: clear(id), ...mix }, bus,
    "Edit an audio bus and its routing, sends or animations.", { bus: "dialogue", gain: 0.8 }),
  operation("audio-bus.remove", { bus: id }, bus, "Remove an audio bus.", { bus: "dialogue" }),
);
