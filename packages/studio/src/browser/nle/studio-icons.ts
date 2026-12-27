import {
  AudioLines,
  Blend,
  Blocks,
  Clapperboard,
  createLucideIcon,
  Film,
  Palette,
  SlidersHorizontal,
  Spline,
  Type,
  Video,
  type LucideIcon,
} from "lucide-react";

export const studioIcons = {
  assets: Clapperboard,
  component: Blocks,
  picture: Film,
  audio: AudioLines,
  audioEffect: SlidersHorizontal,
  text: Type,
  sticker: createLucideIcon("StickerStack", [
    ["path", { d: "M3.5 15.1v-9a2.6 2.6 0 0 1 2.6-2.6h9.1", key: "back" }],
    ["path", { d: "M8.5 7h9.9a2.2 2.2 0 0 1 2.3 2.3v5.5l-6.1 6.1H8.5a2.2 2.2 0 0 1-2.3-2.3V9.3A2.2 2.2 0 0 1 8.5 7Z", key: "front" }],
    ["path", { d: "M14.6 20.9v-3.6a2.4 2.4 0 0 1 2.5-2.5h3.6", key: "peel" }],
  ]),
  animation: Spline,
  transition: Blend,
  filter: Palette,
  effect: createLucideIcon("VisualEffect", [
    ["path", { d: "M4 20c2 0 2.6-1.3 3-3.5L9 7c.4-2 1.6-3 3.5-3H14M5.5 10.5h7", key: "f" }],
    ["path", { d: "m14 12 6 8m0-8-6 8", key: "x" }],
  ]),
  stackOpen: createLucideIcon("StackOpen", [
    ["path", { d: "M6 20V8.5A3.5 3.5 0 0 1 9.5 5H19", key: "bracket" }],
    ["path", { d: "M10.5 11.5h6", key: "bar" }],
  ]),
  stackClose: createLucideIcon("StackClose", [
    ["path", { d: "M6 4v11.5A3.5 3.5 0 0 0 9.5 19H19", key: "bracket" }],
    ["path", { d: "M10.5 12.5h6", key: "bar" }],
  ]),
  spaceOpen: createLucideIcon("SpaceOpen", [
    ["path", { d: "M6 20V8.5A3.5 3.5 0 0 1 9.5 5H19", key: "bracket" }],
    ["path", { d: "m14.5 9.2 3.8 2.1v4.4l-3.8 2.1-3.8-2.1v-4.4l3.8-2.1Z", key: "cube" }],
  ]),
  spaceClose: createLucideIcon("SpaceClose", [
    ["path", { d: "M6 4v11.5A3.5 3.5 0 0 0 9.5 19H19", key: "bracket" }],
    ["path", { d: "m14.5 6.2 3.8 2.1v4.4l-3.8 2.1-3.8-2.1V8.3l3.8-2.1Z", key: "cube" }],
  ]),
  camera: Video,
  signal: createLucideIcon("SignalFrame", [
    ["path", { d: "M3.5 8.5v-2a2 2 0 0 1 2-2h2", key: "tl" }],
    ["path", { d: "M16.5 4.5h2a2 2 0 0 1 2 2v2", key: "tr" }],
    ["path", { d: "M20.5 15.5v2a2 2 0 0 1-2 2h-2", key: "br" }],
    ["path", { d: "M7.5 19.5h-2a2 2 0 0 1-2-2v-2", key: "bl" }],
    ["rect", { x: "8.25", y: "9", width: "7.5", height: "6", rx: "1.2", key: "frame" }],
  ]),
  rig: createLucideIcon("NullRig", [
    ["circle", { cx: "12", cy: "12", r: "3.2", key: "anchor" }],
    ["path", { d: "M12 4v4.8M12 15.2V20M4 12h4.8M15.2 12H20", key: "axes" }],
  ]),
} as const satisfies Record<string, LucideIcon>;

export const trackSettingsIcon = createLucideIcon("TrackKnob", [
  ["circle", { cx: "12", cy: "12", r: "7.5", key: "dial" }],
  ["path", { d: "M12 12l3.8-3.8", key: "pointer" }],
  ["circle", { cx: "12", cy: "12", r: "1", fill: "currentColor", stroke: "none", key: "center" }],
]);

export const timelineToolbarIcons = {
  frameSnap: createLucideIcon("FrameSnap", [
    ["rect", { x: "3", y: "4.5", width: "18", height: "15", rx: "2.2", key: "frame" }],
    ["path", { d: "M3 8.5h18M3 15.5h18", key: "rails" }],
    ["path", { d: "M7.5 4.5v4M12 4.5v4M16.5 4.5v4", key: "top-perfs" }],
    ["path", { d: "M7.5 15.5v4M12 15.5v4M16.5 15.5v4", key: "bottom-perfs" }],
  ]),
} as const;
