import type { NleTrackRole } from "@hypit/nle";
import { AudioLines, Blend, Blocks, Captions, Clapperboard, createLucideIcon, Film, Group, Layers, Link, Paintbrush, Palette, Spline, Type, type LucideIcon } from "lucide-react";

export const studioIcons = {
  assets: Clapperboard,
  component: Blocks,
  picture: Film,
  audio: AudioLines,
  text: Type,
  subtitle: Captions,
  sticker: createLucideIcon("StickerStack", [
    ["path", { d: "M3.5 15.1v-9a2.6 2.6 0 0 1 2.6-2.6h9.1", key: "back" }],
    ["path", { d: "M8.5 7h9.9a2.2 2.2 0 0 1 2.3 2.3v5.5l-6.1 6.1H8.5a2.2 2.2 0 0 1-2.3-2.3V9.3A2.2 2.2 0 0 1 8.5 7Z", key: "front" }],
    ["path", { d: "M14.6 20.9v-3.6a2.4 2.4 0 0 1 2.5-2.5h3.6", key: "peel" }],
  ]),
  shape: createLucideIcon("Geometry", [
    ["path", { d: "m12 3.1 4.6 7.4H7.4Z", key: "triangle" }],
    ["rect", { x: "3.4", y: "14.1", width: "7.1", height: "7.1", key: "square" }],
    ["circle", { cx: "17.2", cy: "17.7", r: "3.8", key: "circle" }],
  ]),
  style: Paintbrush,
  animation: Spline,
  transition: Blend,
  filter: Palette,
  effect: createLucideIcon("VisualEffect", [
    ["path", { d: "M4 20c2 0 2.6-1.3 3-3.5L9 7c.4-2 1.6-3 3.5-3H14M5.5 10.5h7", key: "f" }],
    ["path", { d: "m14 12 6 8m0-8-6 8", key: "x" }],
  ]),
} as const satisfies Record<NleTrackRole, LucideIcon> & Record<string, LucideIcon>;

export const unavailableTrackIcons = {
  picture: createLucideIcon("EyeMinus", [
    ["path", { d: "M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0", key: "eye" }],
    ["path", { d: "M8 12h8", key: "minus" }],
  ]),
  audio: createLucideIcon("VolumeMinus", [
    ["path", { d: "M11 4.702a.705.705 0 0 0-1.203-.498L6.413 7.587A1.4 1.4 0 0 1 5.416 8H3a1 1 0 0 0-1 1v6a1 1 0 0 0 1 1h2.416a1.4 1.4 0 0 1 .997.413l3.383 3.384A.705.705 0 0 0 11 19.298z", key: "speaker" }],
    ["path", { d: "M15 12h7", key: "minus" }],
  ]),
} as const;

// Use the diagonal Link's round end and stop the two arms before the center gap.
const layoutLinkEnd = "M17.82 13.26 20.54 10.54a5 5 0 0 0-7.07-7.07l-2.72 2.72";

export const trackLayoutLinkIcons = {
  available: Link,
  unavailable: createLucideIcon("TrackLayoutLinkSeparated", [
    ["path", { d: layoutLinkEnd, key: "upper" }],
    ["path", { d: layoutLinkEnd, transform: "rotate(180 12 12)", key: "lower" }],
  ]),
} as const;

const matteOutline = { cx: "12", cy: "12", r: "9", key: "edge" };

export const timelineToolbarIcons = {
  frameSnap: createLucideIcon("FrameSnap", [
    ["rect", { x: "3", y: "4.5", width: "18", height: "15", rx: "2.2", key: "frame" }],
    ["path", { d: "M3 8.5h18M3 15.5h18", key: "rails" }],
    ["path", { d: "M7.5 4.5v4M12 4.5v4M16.5 4.5v4", key: "top-perfs" }],
    ["path", { d: "M7.5 15.5v4M12 15.5v4M16.5 15.5v4", key: "bottom-perfs" }],
  ]),
} as const;

export const timelineBadgeIcons = {
  composition: { Icon: Layers, labelKey: "badge.composition" },
  matteContent: { Icon: createLucideIcon("MatteContent", [
    ["circle", matteOutline],
    ["path", { d: "M12 3a9 9 0 0 1 0 18Z", fill: "currentColor", stroke: "none", key: "inside" }],
  ]), labelKey: "badge.matteContent" },
  matteSource: { Icon: createLucideIcon("MatteSource", [
    ["circle", { ...matteOutline, strokeDasharray: "3 4" }],
  ]), labelKey: "badge.matteSource" },
  group: { Icon: Group, labelKey: "badge.group" },
} as const;
