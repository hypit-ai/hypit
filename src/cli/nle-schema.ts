export type NleApplyOpSchema = {
  readonly kind: string;
  readonly family: "timeline" | "replace-and-paste" | "materialize" | "item-and-effects" | "audio-mixing" | "structure";
  readonly summary: string;
  readonly fields: Readonly<Record<string, string>>;
  readonly example: Readonly<Record<string, unknown>>;
};

export const nleApplyTimeSyntax = {
  time: 'Accepts seconds (number, e.g. 1.5 or -0.5), frame string ("f:45" or "f:-10"), or exact { ticks, timeBase }.',
  rate: "Accepts numeric speed multiplier (e.g. 1.5, 0.5) or exact { numerator, denominator }.",
  inputShapes: [
    "Single operation object: { kind: ..., ... }",
    "Array of operations: [ { kind: ..., ... }, ... ]",
    "Envelope object: { composition?: string, operations: [ ... ] }",
  ],
} as const;

export const nleApplyOperationSchemas: readonly NleApplyOpSchema[] = [
  // 1. Timeline editing
  {
    kind: "timeline.trim",
    family: "timeline",
    summary: "Trim the start or end edge of one or more items to a timeline position.",
    fields: { items: "string[]", edge: '"start" | "end"', at: "Time" },
    example: { kind: "timeline.trim", items: ["clip-1"], edge: "end", at: 4.5 },
  },
  {
    kind: "timeline.ripple-trim",
    family: "timeline",
    summary: "Ripple-trim an item's end edge and shift downstream items on scoped tracks.",
    fields: { item: "string", tracks: "string[]", at: "Time" },
    example: { kind: "timeline.ripple-trim", item: "clip-1", tracks: ["v1", "a1"], at: 3.0 },
  },
  {
    kind: "timeline.slip",
    family: "timeline",
    summary: "Shift an item's internal source window by delta while keeping timeline start/duration fixed.",
    fields: { item: "string", delta: "SignedTime" },
    example: { kind: "timeline.slip", item: "clip-1", delta: 0.5 },
  },
  {
    kind: "timeline.roll",
    family: "timeline",
    summary: "Move the direct cut boundary between two adjacent items on the same track.",
    fields: { left: "string", right: "string", at: "Time" },
    example: { kind: "timeline.roll", left: "clip-1", right: "clip-2", at: 5.25 },
  },
  {
    kind: "timeline.slide",
    family: "timeline",
    summary: "Slide an item by delta while trimming its directly adjacent left/right neighbors to keep total duration constant.",
    fields: { item: "string", delta: "SignedTime" },
    example: { kind: "timeline.slide", item: "clip-2", delta: -0.4 },
  },
  {
    kind: "timeline.rate-stretch",
    family: "timeline",
    summary: "Drag an item's start or end edge to a target time and recompute exact rational playback speed to fit the same source span.",
    fields: { item: "string", edge: '"start" | "end"', at: "Time", includeGroup: "boolean? (default true)" },
    example: { kind: "timeline.rate-stretch", item: "broll-1", edge: "end", at: 7.5, includeGroup: true },
  },
  {
    kind: "timeline.retime",
    family: "timeline",
    summary: "Set uniform playback speed rate on a media or composition item (recomputing duration).",
    fields: { item: "string", rate: "Rate" },
    example: { kind: "timeline.retime", item: "broll-1", rate: 1.5 },
  },
  {
    kind: "timeline.speed-curve",
    family: "timeline",
    summary: "Apply a piecewise speed ramp preserving both source boundaries.",
    fields: { item: "string", points: "{ source: Time, rate: Rate }[]" },
    example: { kind: "timeline.speed-curve", item: "broll-1", points: [{ source: 0, rate: 1 }, { source: 2, rate: 2 }] },
  },
  {
    kind: "timeline.split",
    family: "timeline",
    summary: "Split one or more items at a timeline position.",
    fields: { items: "string[]", at: "Time" },
    example: { kind: "timeline.split", items: ["clip-1", "audio-1"], at: 2.5 },
  },
  {
    kind: "timeline.remove",
    family: "timeline",
    summary: "Remove items (leaving any timeline gap).",
    fields: { items: "string[]" },
    example: { kind: "timeline.remove", items: ["clip-2"] },
  },
  {
    kind: "timeline.ripple-remove",
    family: "timeline",
    summary: "Remove items and close the resulting gap on scoped tracks.",
    fields: { items: "string[]", tracks: "string[]" },
    example: { kind: "timeline.ripple-remove", items: ["clip-2"], tracks: ["v1", "a1"] },
  },
  {
    kind: "timeline.close-gap",
    family: "timeline",
    summary: "Close an empty timeline gap covering position `at` across scoped tracks.",
    fields: { tracks: "string[]", at: "Time" },
    example: { kind: "timeline.close-gap", tracks: ["v1", "a1"], at: 4.0 },
  },
  {
    kind: "timeline.drop",
    family: "timeline",
    summary: "Move items by delta and optionally onto another track or track gap.",
    fields: { anchor: "string", items: "string[]", delta: "SignedTime", target: '{ kind: "track", track: string } | { kind: "gap", before?: string }' },
    example: { kind: "timeline.drop", anchor: "clip-1", items: ["clip-1"], delta: 1.0, target: { kind: "track", track: "v1" } },
  },
  {
    kind: "media.freeze",
    family: "timeline",
    summary: "Insert a freeze frame sampled from a video item at `at`.",
    fields: { item: "string", at: "Time", durationFrames: "number?" },
    example: { kind: "media.freeze", item: "clip-1", at: 3.0, durationFrames: 45 },
  },

  // 2. Replace & Paste Attributes
  {
    kind: "media.replace",
    family: "replace-and-paste",
    summary: "Swap the underlying media asset of a clip while preserving placement, layout, crop, processes, and transitions.",
    fields: {
      item: "string",
      media: "string (project asset path, e.g. assets/shot-v2.media.json)",
      fit: '"trim" | "stretch" | "error"? (default "trim")',
      sourceStart: '"zero" | "preserve"? (default "zero")',
      includeGroup: "boolean? (default true; also swaps paired AV group mate)",
    },
    example: { kind: "media.replace", item: "shot-1", media: "assets/shot-1-v2.media.json", fit: "stretch", includeGroup: true },
  },
  {
    kind: "attributes.paste",
    family: "replace-and-paste",
    summary: "Copy selected visual, audio, or speed attributes from one source item onto target items.",
    fields: {
      source: "string",
      targets: "string[]",
      fields: '("layout" | "crop" | "opacity" | "blendMode" | "pictureProcesses" | "audioProcesses" | "retime")[]',
      processMode: '"replace" | "append"? (default "replace")',
    },
    example: {
      kind: "attributes.paste",
      source: "shot-1",
      targets: ["shot-2", "shot-3"],
      fields: ["layout", "pictureProcesses"],
      processMode: "replace",
    },
  },

  // 3. Materialization
  {
    kind: "media.materialize",
    family: "materialize",
    summary: "Place a project Media asset onto the timeline (auto-splitting AV onto paired picture+audio tracks unless track is explicit).",
    fields: { id: "string?", media: "string", at: "Time", track: "string?", durationFrames: "number?", layout: "NlePictureLayout?" },
    example: { kind: "media.materialize", id: "shot-new", media: "assets/clip.media.json", at: 0 },
  },
  {
    kind: "component.materialize",
    family: "materialize",
    summary: "Place an installed visual component offering onto the timeline (optionally linking shared parameterRecords; set replaceParameters=true when supplying a complete local parameter payload such as caption content).",
    fields: { id: "string?", package: "string", offering: "string", at: "Time", duration: "Time?", durationFrames: "number?", target: "DropDestination?", name: "string?", layout: "NlePictureLayout?", parameters: "object?", parameterRefs: "string[]?", replaceParameters: "boolean?", assets: "Record<slot, path>?" },
    example: { kind: "component.materialize", id: "sub-1", package: "@hypit/text-fine", offering: "caption-outline", at: 0, duration: 2.5, parameterRefs: ["caption-style"], replaceParameters: true, parameters: { caption: { cueId: "c1", documentId: "doc", role: "caption", parts: [{ text: "你好", segment: "u1" }], timings: { u1: { start: { ticks: "0", timeBase: { numerator: 1, denominator: 1 } }, end: { ticks: "25", timeBase: { numerator: 1, denominator: 10 } } } } } } },
  },
  {
    kind: "adjust.materialize",
    family: "materialize",
    summary: "Place an adjust filter/effect item across a timeline range (optionally scoped by a self-contained path/media mask).",
    fields: { id: "string?", package: "string", offering: "string", at: "Time", duration: "Time?", target: "DropDestination?", parameters: "object?", assets: "Record<slot, path>?", mask: "NleEffectMask?" },
    example: { kind: "adjust.materialize", package: "@hypit/color-fine", offering: "grade", at: 0, duration: 5, parameters: { contrast: 0.2 } },
  },
  {
    kind: "composition.materialize",
    family: "materialize",
    summary: "Place a nested Composition onto the active timeline (auto-splitting picture+audio when both exist).",
    fields: { source: "string", at: "Time", track: "string?" },
    example: { kind: "composition.materialize", source: "intro-comp", at: 0 },
  },
  {
    kind: "component-media.bind",
    family: "materialize",
    summary: "Bind a project media asset to a component's declared media slot.",
    fields: { item: "string", slot: "string", media: "string" },
    example: { kind: "component-media.bind", item: "card-1", slot: "video", media: "assets/demo.media.json" },
  },

  // 4. Item, Process & Transition editing
  {
    kind: "item.patch",
    family: "item-and-effects",
    summary: "Patch item name, enabled, picture layout/crop/opacity/blendMode, audio gain/pan, deep-merged parameters, asset slots, or adjust effect mask.",
    fields: { item: "string", name: "string|null?", enabled: "boolean?", layout: "NlePictureLayout?", crop: "NlePictureCrop|null?", opacity: "number|null?", blendMode: "string|null?", gain: "number|null?", pan: "number|null?", parameters: "object?", assets: "Record<slot, path|null>?", mask: "NleEffectMask|null?" },
    example: { kind: "item.patch", item: "title-1", opacity: 0.9, parameters: { text: "Updated Title" } },
  },
  {
    kind: "item.setEnabled",
    family: "item-and-effects",
    summary: "Enable or disable a timeline item.",
    fields: { item: "string", enabled: "boolean" },
    example: { kind: "item.setEnabled", item: "shot-1", enabled: false },
  },
  {
    kind: "process.materialize",
    family: "item-and-effects",
    summary: "Attach an installed picture or audio process offering onto one or more items (picture processes accept an optional self-contained mask).",
    fields: { id: "string?", package: "string", offering: "string", items: "string[]", before: "string?", parameters: "object?", assets: "Record<slot, path>?", mask: "NleEffectMask?", activeRange: "{ start: Time, end: Time }?" },
    example: { kind: "process.materialize", id: "grade-1", package: "@hypit/color-fine", offering: "grade", items: ["shot-1"], parameters: { exposure: 0.3 } },
  },
  {
    kind: "process.update",
    family: "item-and-effects",
    summary: "Patch parameters, enabled state, assets, or picture effect mask on an item process.",
    fields: { item: "string", medium: '"picture" | "audio"', process: "string", enabled: "boolean?", parameters: "object?", assets: "Record<slot, path|null>?", mask: "NleEffectMask|null?" },
    example: { kind: "process.update", item: "shot-1", medium: "picture", process: "grade-1", parameters: { saturation: 0.2 } },
  },
  {
    kind: "process.enable | process.move | process.remove | process.timing",
    family: "item-and-effects",
    summary: "Toggle, reorder, remove, or retime an item process.",
    fields: { item: "string", medium: '"picture" | "audio"', process: "string", "...": "enabled / before / edge+durationFrames" },
    example: { kind: "process.remove", item: "shot-1", medium: "picture", process: "grade-1" },
  },
  {
    kind: "transition.materialize | transition.replace | transition.resize | transition.enable | transition.remove",
    family: "item-and-effects",
    summary: "Create, replace, resize, toggle, or remove a Picture Transition at a direct cut (optionally pairing an Audio Crossfade on linked group clips via audioCrossfade).",
    fields: { package: "string?", offering: "string?", items: "[outgoing, incoming]?", transition: "string?", duration: "Time?", parameters: "object?", audioCrossfade: '{ duration?: Time, curve?: "equal-power" | "linear" }?' },
    example: { kind: "transition.materialize", package: "@hypit/motion-fine", offering: "dissolve", items: ["v1-c1", "v1-c2"], duration: 0.5, audioCrossfade: { curve: "equal-power" } },
  },

  // 5. Audio Track, Crossfade & Bus Mixing
  {
    kind: "crossfade.add | crossfade.update | crossfade.remove",
    family: "audio-mixing",
    summary: "Add, update (duration/curve/enabled), or remove a first-class Audio Crossfade at an adjacent Audio cut.",
    fields: { id: "string?", crossfade: "string?", items: "[outgoing, incoming]?", duration: "Time?", curve: '"equal-power" | "linear"?', enabled: "boolean?" },
    example: { kind: "crossfade.add", id: "xf-1", items: ["a1-c1", "a1-c2"], duration: 0.4, curve: "equal-power" },
  },
  {
    kind: "track.create | track.update | track.remove",
    family: "audio-mixing",
    summary: "Create, update (name/enabled, plus gain/pan/animations/audioBus/sends on audio tracks), or remove a Picture Track or Audio Track.",
    fields: { id: "string?", track: "string?", trackKind: '"picture"|"audio"?', role: "NlePictureTrackRole? (picture tracks only)", name: "string|null?", enabled: "boolean?", gain: "number|null?", pan: "number|null?", animations: "NleAudioAnimations|null?", audioBus: "string|null?", sends: "{ to: string, gain?: number }[]|null?" },
    example: { kind: "track.update", track: "voice", gain: 0.9, audioBus: "dialogue", sends: [{ to: "reverb-aux", gain: 0.25 }] },
  },
  {
    kind: "track-process.materialize | track-process.update | track-process.enable | track-process.move | track-process.remove",
    family: "audio-mixing",
    summary: "Attach, patch parameters, toggle, reorder, or remove an audio process on an Audio Track.",
    fields: { id: "string?", track: "string", process: "string?", package: "string?", offering: "string?", parameters: "object?", enabled: "boolean?", before: "string?" },
    example: { kind: "track-process.materialize", id: "v-eq", track: "voice", package: "@hypit/audio-fine", offering: "audio-eq-vocal" },
  },
  {
    kind: "audio-bus.create | audio-bus.update | audio-bus.remove",
    family: "audio-mixing",
    summary: "Create, update (name/enabled/gain/output/sends), or remove a Composition-local Audio Bus.",
    fields: { id: "string?", bus: "string?", name: "string?", enabled: "boolean?", gain: "number|null?", output: "string|null?", sends: "{ to: string, gain?: number }[]|null?" },
    example: { kind: "audio-bus.create", id: "reverb-aux", name: "Reverb Aux" },
  },
  {
    kind: "bus-process.materialize | bus-process.update | bus-process.enable | bus-process.move | bus-process.remove | bus-process.input",
    family: "audio-mixing",
    summary: "Attach, patch parameters/busInputs, toggle, reorder, bind sidechain, or remove a process on an Audio Bus.",
    fields: { id: "string?", bus: "string", process: "string?", package: "string?", offering: "string?", parameters: "object?", busInputs: "Record<port, busId|null>?", port: "string?", source: "string|null?" },
    example: { kind: "bus-process.update", bus: "music", process: "duck-1", parameters: { thresholdDb: -28 }, busInputs: { sidechain: "dialogue" } },
  },

  // 6. Structure & Escape Hatch
  {
    kind: "composition.create | composition.select | composition.compound | composition.duplicate | composition.make-unique | composition.explode",
    family: "structure",
    summary: "Create, target inside batch, compound, duplicate, make unique, or explode Compositions.",
    fields: { id: "string?", name: "string?", width: "number?", height: "number?", target: "string?", items: "string[]?", item: "string?", source: "string?" },
    example: { kind: "composition.create", id: "broll-sub", name: "B-Roll Sub", width: 1920, height: 1080 },
  },
  {
    kind: "composition.update | composition.move | composition.remove",
    family: "structure",
    summary: "Rename or resize a Composition, reorder it, or remove a non-root Composition.",
    fields: { target: "string? (optional for composition.update, defaults to active)", name: "string?", canvas: "{ width: number, height: number }?", before: "string?" },
    example: { kind: "composition.update", target: "main", name: "Main Cut", canvas: { width: 1920, height: 1080 } },
  },
  {
    kind: "project.update",
    family: "structure",
    summary: "Update top-level project metadata (name, rootComposition, or editRate).",
    fields: { name: "string?", rootComposition: "string?", editRate: "{ numerator: number, denominator: number }?" },
    example: { kind: "project.update", name: "Final Cut", editRate: { numerator: 30, denominator: 1 } },
  },
  {
    kind: "group.link | group.unlink",
    family: "structure",
    summary: "Link two or more items into an edit group (backend generates id when omitted), or unlink specific items / remove the whole edit group.",
    fields: { id: "string? (group.link)", items: "string[]? (required >= 2 for group.link; optional subset for group.unlink)", group: "string (group.unlink)" },
    example: { kind: "group.link", items: ["v-clip-1", "a-clip-1"] },
  },
  {
    kind: "parameter-record.create | parameter-record.update | parameter-record.rename | parameter-record.remove",
    family: "structure",
    summary: "Create, deep-patch (merge=true default), rename, or remove project-level shared parameter records (e.g. shared caption track style).",
    fields: { id: "string?", record: "string?", name: "string?", target: '"component" | "operator"?', component: "{ package, symbol }?", group: "string?", parameters: "object?", merge: "boolean?" },
    example: { kind: "parameter-record.create", id: "caption-style", name: "Main Subtitles", component: { package: "@hypit/text-fine", symbol: "caption" }, group: "style", parameters: { style: { color: "#ffffff", outlineWidth: 3 } } },
  },
  {
    kind: "project.transact",
    family: "structure",
    summary: "Advanced low-level escape hatch executing raw @hypit/nle NleCommand[] directly inside the same atomic batch. Prefer top-level semantic operations whenever available.",
    fields: { commands: "NleCommand[]" },
    example: { kind: "project.transact", commands: [{ kind: "picture-track.move", composition: "main", id: "v2", before: "v1" }] },
  },
];

export function formatNleApplySchema(filter?: string): { readonly value: unknown; readonly text: string } {
  const needle = filter?.trim().toLowerCase();
  const entries = needle === undefined || needle.length === 0
    ? nleApplyOperationSchemas
    : nleApplyOperationSchemas.filter(entry =>
        entry.kind.toLowerCase().includes(needle)
        || entry.family.toLowerCase().includes(needle)
        || entry.summary.toLowerCase().includes(needle));
  const lines: string[] = [
    `NLE Apply Operations (${entries.length}${needle ? ` matching "${filter}"` : ""})`,
    `Time syntax: ${nleApplyTimeSyntax.time}`,
    `Rate syntax: ${nleApplyTimeSyntax.rate}`,
    "",
  ];
  for (const entry of entries) {
    lines.push(`[${entry.family}] ${entry.kind}`);
    lines.push(`  ${entry.summary}`);
    lines.push(`  fields:  ${JSON.stringify(entry.fields)}`);
    lines.push(`  example: ${JSON.stringify(entry.example)}`);
  }
  return {
    value: { syntax: nleApplyTimeSyntax, operations: entries },
    text: lines.join("\n"),
  };
}
