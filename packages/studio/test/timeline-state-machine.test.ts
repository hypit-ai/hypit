import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type { NleTimelineScene, NleTimelineSceneItem, NleTimelineSceneTrack } from "@hypit/nle/surface";
import {
  canSplitAt,
  computeClipBadges,
  computeRulerTicks,
  computeTimelineLayout,
  computeTrackGaps,
  computeTrackPadding,
  heldPictureFrames,
  insertionLineTopInLayout,
  itemWindow,
  locateDropInLayout,
  makeRect,
  pointInRect,
  withLayoutPlayhead,
  type ComputeTimelineLayoutInput,
  type PendingTrim,
  type TimelineLayout,
} from "../src/browser/nle/timeline-layout.js";
import {
  assertNever,
  cursorForTimelineHit,
  hitTestTimeline,
  type TimelineHitTarget,
  type TimelineTool,
} from "../src/browser/nle/timeline-hit-test.js";
import {
  computeSeekStep,
  resolveBlankClickSeek,
  resolveTimelineContextMenu,
  resolveTimelineDoubleClick,
  resolveTimelineKeyDown,
  resolveTimelinePointerDown,
  resolveTimelinePointerHover,
  resolveTimelineToolKey,
  stepBoundaryDrag,
  type TimelineInteractionContext,
} from "../src/browser/nle/timeline-machine.js";
import { labelWidth, rulerHeight, timelineOrigin } from "../src/browser/nle/timelineGeometry.js";

const fps = 24;
const rate = { numerator: 24, denominator: 1 } as const;
const tVal = (frames: number): ExactTemporalValue => ({ ticks: String(Math.round(frames)), timeBase: { numerator: 1, denominator: 24 } });

function makeItem(overrides: Partial<NleTimelineSceneItem> & { id: string; track: string; startFrame: number; durationFrames: number }): NleTimelineSceneItem {
  return {
    id: overrides.id,
    kind: overrides.kind ?? "present",
    track: overrides.track,
    start: tVal(overrides.startFrame),
    end: tVal(overrides.startFrame + overrides.durationFrames),
    startFrame: overrides.startFrame,
    durationFrames: overrides.durationFrames,
    source: overrides.source ?? "media",
    enabled: overrides.enabled ?? true,
    signals: overrides.signals ?? { picture: true, audio: false },
    display: overrides.display ?? { title: overrides.id },
    affordances: overrides.affordances ?? {
      move: true,
      split: true,
      trimStart: true,
      trimEnd: true,
      setEnabled: true,
      remove: true,
    },
    ...(overrides.group !== undefined ? { group: overrides.group } : {}),
    ...(overrides.nestedComposition !== undefined ? { nestedComposition: overrides.nestedComposition } : {}),
  } as NleTimelineSceneItem;
}

function makeTrack(overrides: Partial<NleTimelineSceneTrack> & { id: string; items: NleTimelineSceneItem[] }): NleTimelineSceneTrack {
  return {
    id: overrides.id,
    kind: overrides.kind ?? "picture",
    role: overrides.role ?? "picture",
    enabled: overrides.enabled ?? true,
    locked: overrides.locked ?? false,
    layoutLinked: overrides.layoutLinked ?? false,
    layoutCount: overrides.layoutCount ?? 0,
    items: overrides.items,
  } as NleTimelineSceneTrack;
}

function makeFixture() {
  const c1 = makeItem({ id: "c1", track: "t1", startFrame: 0, durationFrames: 48, nestedComposition: "comp-sub" });
  const c2 = makeItem({ id: "c2", track: "t1", startFrame: 48, durationFrames: 48, group: "g1" });
  const c3 = makeItem({ id: "c3", track: "t1", startFrame: 120, durationFrames: 2 }); // narrow clip at small pixels
  const cLocked = makeItem({ id: "cLocked", track: "tLocked", startFrame: 10, durationFrames: 30, enabled: false });
  const cText = makeItem({ id: "cText", track: "tText", startFrame: 20, durationFrames: 40, display: { title: "Title", text: "Hello" } });
  const t1 = makeTrack({ id: "t1", role: "picture", items: [c1, c2, c3] });
  const tLocked = makeTrack({ id: "tLocked", role: "shape", locked: true, items: [cLocked] });
  const tText = makeTrack({ id: "tText", role: "text", items: [cText] });

  const scene = {
    composition: "root",
    editRate: rate,
    programmeEndFrame: 200,
    editEndFrame: 200,
    tracks: [t1, tLocked, tText],
    transitions: [
      { id: "tr1", outgoing: "c1", incoming: "c2", cutFrame: 48, startFrame: 42, endFrame: 54, durationFrames: 12, enabled: true },
    ],
    groups: [{ id: "g1", items: ["c2"] }],
    transitionCuts: [],
    audioBuses: [],
  } as unknown as NleTimelineScene;

  return { scene, tracks: [t1, tLocked, tText], items: { c1, c2, c3, cLocked, cText } };
}

function makeLayoutInput(overrides: Partial<ComputeTimelineLayoutInput> = {}): ComputeTimelineLayoutInput {
  const { scene, tracks } = makeFixture();
  return {
    scene,
    visibleTracks: tracks,
    viewport: { left: 0, top: 0, width: 1000, height: 400 },
    pixels: 5,
    contentWidth: 2000,
    endFrame: 300,
    playheadFrame: 24,
    tool: "select",
    selectionSet: new Set<string>(),
    selectedTransition: undefined,
    movingIds: new Set<string>(),
    pendingMoveIds: new Set<string>(),
    previewTrims: new Map(),
    durationEdits: new Map(),
    pendingTrims: [],
    pendingChanges: [],
    trimRanges: {
      c1: { start: { minimum: 0, maximum: 47 }, end: { minimum: 1, maximum: 96 } },
      c2: { start: { minimum: 20, maximum: 95 }, end: { minimum: 49, maximum: 140 } },
      c3: { start: { minimum: 100, maximum: 121 }, end: { minimum: 121, maximum: 150 } },
      cLocked: { start: { minimum: 0, maximum: 39 }, end: { minimum: 11, maximum: 80 } },
    },
    rollRanges: { tr1: { minimum: 36, maximum: 60 } },
    transitionDurationRanges: { tr1: { minimum: 4, maximum: 24 } },
    transitionTitles: { tr1: "Crossfade" },
    defaultTransitionTitle: "Transition",
    ...overrides,
  };
}

function makeContext(overrides: Partial<TimelineInteractionContext> = {}, layoutOverrides: Partial<ComputeTimelineLayoutInput> = {}): TimelineInteractionContext {
  const input = makeLayoutInput(layoutOverrides);
  const layout = computeTimelineLayout(input);
  return {
    scene: input.scene,
    layout,
    selection: [...input.selectionSet],
    selectedTransition: input.selectedTransition,
    focusedHandle: undefined,
    focusedClipId: undefined,
    snap: true,
    frameGrid: true,
    snapBoundaries: [48, 96, 120, 122],
    playheadFrame: input.playheadFrame,
    trimRanges: input.trimRanges,
    ...overrides,
  };
}

describe("timeline-layout", () => {
  it("computes geometry, ruler ticks, gaps, badges, trims, transitions, and hold frames", () => {
    assert.equal(pointInRect(5, 5, makeRect(0, 0, 10, 10)), true);
    assert.equal(pointInRect(10, 5, makeRect(0, 0, 10, 10)), false);
    assert.equal(makeRect(0, 0, -5, -5).width, 0);

    // Ruler ticks across second mode, frame mode, single-frame mode, and very zoomed-out (>600s)
    const secTicks = computeRulerTicks(0, 800, 1000, 1, 24);
    assert.equal(secTicks.frameStep, undefined);
    assert.ok(secTicks.ticks.length > 0 && secTicks.ticks[0]!.minorX !== undefined);

    const farTicks = computeRulerTicks(0, 800, 1000000, 0.001, 24);
    assert.equal(farTicks.frameStep, undefined);
    assert.ok(farTicks.ticks.length > 0);

    const frameTicks = computeRulerTicks(0, 800, 200, 40, 24);
    assert.equal(frameTicks.frameStep, 2);
    assert.ok(frameTicks.ticks.some(t => t.label.endsWith("f")));

    const singleFrameTicks = computeRulerTicks(0, 800, 100, 80, 24);
    assert.equal(singleFrameTicks.frameStep, 1);
    assert.equal(singleFrameTicks.ticks[0]!.minorX, undefined);

    // itemWindow & canSplitAt & heldPictureFrames
    const trims: PendingTrim[] = [
      { item: "c1", edge: "start", position: 10, at: tVal(10) },
      { item: "c1", edge: "end", position: 40, at: tVal(40) },
      { item: "other", edge: "start", position: 5, at: tVal(5) },
    ];
    assert.deepEqual(itemWindow({ id: "c1", startFrame: 0, durationFrames: 48 }, trims), { start: 10, duration: 30 });
    assert.equal(canSplitAt({ startFrame: 0, durationFrames: 48, affordances: { split: false } as NleTimelineSceneItem["affordances"] }, 20, undefined), false);
    assert.equal(canSplitAt({ startFrame: 0, durationFrames: 48, affordances: { split: true } as NleTimelineSceneItem["affordances"] }, 45, {
      outgoing: { id: "tr1", start: 42, end: 54, middle: 48, cut: 48, outgoing: "c1", incoming: "c2" },
    }), false);
    assert.equal(canSplitAt({ startFrame: 48, durationFrames: 48, affordances: { split: true } as NleTimelineSceneItem["affordances"] }, 50, {
      incoming: { id: "tr1", start: 42, end: 54, middle: 48, cut: 48, outgoing: "c1", incoming: "c2" },
    }), false);
    assert.equal(canSplitAt({ startFrame: 0, durationFrames: 48, affordances: { split: true } as NleTimelineSceneItem["affordances"] }, 24, undefined), true);

    assert.equal(heldPictureFrames(6, undefined, 0, 1), 0);
    assert.equal(heldPictureFrames(6, { movingFrames: 2 }, 3, 1), 4);
    assert.equal(heldPictureFrames(6, { movingFrames: 2, roll: { minimumDeltaFrames: -2, maximumDeltaFrames: 2 } }, 5, 1), 2);

    // Track gaps & badges & padding
    assert.deepEqual(computeTrackGaps([{ startFrame: 10, durationFrames: 20 }, { startFrame: 50, durationFrames: 10 }]), [
      { start: 0, end: 10 },
      { start: 30, end: 50 },
    ]);
    assert.deepEqual(computeClipBadges({ nestedComposition: "sub", group: "g1" }), ["composition", "group"]);
    assert.equal(computeTrackPadding([], 400), 185);
  });

  it("computes layout, updates playhead in O(1), and locates drops & insertion lines", () => {
    const pictureRoom = new Map([
      ["tr1", { incoming: "c2", outgoing: "c1", cut: 48, outgoingStart: 0, incomingEnd: 96, room: { incoming: { movingFrames: 2 }, outgoing: { movingFrames: 4 } } }],
    ]);
    const layout = computeTimelineLayout(makeLayoutInput({
      selectionSet: new Set(["c1"]),
      pictureRoom,
      shiftedByMedia: new Set(["c2"]),
      shiftFrames: 4,
      previewTrims: new Map([["c1", [{ item: "c1", edge: "end", position: 46, at: tVal(46) }]]]),
      durationEdits: new Map([["tr1", 10]]),
      cutCursor: { track: "t1", frame: 20 },
      tool: "cut",
    }));

    assert.equal(layout.tracks.length, 3);
    assert.equal(layout.tracks[0]!.contentTop, layout.tracks[0]!.top + 4);
    assert.equal(layout.tracks[1]!.contentTop, layout.tracks[1]!.top + 3);
    assert.ok(layout.clipById.get("c1")!.cutLineContentX !== undefined);

    // O(1) playhead update (same frame returns identical reference; new frame updates)
    assert.equal(withLayoutPlayhead(layout, 24, undefined, false), layout);
    const updated = withLayoutPlayhead(layout, 60, 60, true);
    assert.equal(updated.playhead.frame, 60);
    assert.equal(updated.playhead.adsorbed, true);
    assert.equal(updated.playhead.contentX, timelineOrigin + 60 * 5);

    // Drop location: outside, ruler (still inside for upward drag), empty tracks, top/bottom edges, gap, interior
    assert.equal(locateDropInLayout(layout, 50, 100).inside, false);
    assert.equal(locateDropInLayout(layout, 200, -1).inside, false);
    const overRuler = locateDropInLayout(layout, 200, rulerHeight / 2);
    assert.equal(overRuler.inside, true);
    assert.equal(overRuler.edge, "top");
    assert.deepEqual(overRuler.gap, { before: "t1" });
    const scrolledOverRuler = locateDropInLayout(
      { viewport: { ...layout.viewport, top: layout.tracks[1]!.top - rulerHeight + 10 }, tracks: layout.tracks },
      200,
      rulerHeight / 2,
    );
    assert.equal(scrolledOverRuler.inside, true);
    assert.equal(scrolledOverRuler.track, "tLocked");
    const emptyLayout = { viewport: layout.viewport, tracks: [] };
    assert.deepEqual(locateDropInLayout(emptyLayout, 200, 100).gap, { before: undefined });
    const first = layout.tracks[0]!;
    const last = layout.tracks.at(-1)!;
    assert.deepEqual(locateDropInLayout(layout, 200, first.top + 2).edge, "top");
    assert.deepEqual(locateDropInLayout(layout, 200, first.top + 10, { edge: "top" }).edge, "top");
    assert.deepEqual(locateDropInLayout(layout, 200, last.bottom - 2).edge, "bottom");
    assert.deepEqual(locateDropInLayout(layout, 200, last.bottom - 10, { edge: "bottom" }).edge, "bottom");
    assert.deepEqual(locateDropInLayout(layout, 200, layout.tracks[1]!.top).gap, { before: "tLocked" });
    assert.equal(locateDropInLayout(layout, 200, (first.top + first.bottom) / 2).track, "t1");

    // Insertion line Y
    assert.equal(insertionLineTopInLayout(layout, undefined), undefined);
    assert.equal(insertionLineTopInLayout({ tracks: [], trackPadding: 62 }, { before: undefined }), rulerHeight + 62);
    assert.equal(insertionLineTopInLayout(layout, { before: undefined }), last.bottom);
    assert.equal(insertionLineTopInLayout(layout, { before: "tText" }), layout.tracks[2]!.top);
  });
});

describe("timeline-hit-test", () => {
  it("resolves all 12 hit targets with exact z-index priority and exhaustive cursors", () => {
    const baseInput = makeLayoutInput({
      selectionSet: new Set(["c1"]),
      pendingMoveIds: new Set(["cText"]),
      pendingFloatingClips: [{ itemId: "cText", trackId: "tText", viewportRect: makeRect(500, 260, 80, 28) }],
    });
    const layout = computeTimelineLayout(baseInput);
    const t1 = layout.trackById.get("t1")!;
    const c1 = layout.clipById.get("c1")!;
    const tr1 = layout.transitionById.get("tr1")!;

    assert.deepEqual(hitTestTimeline(layout, 50, 10), { kind: "header" });
    assert.deepEqual(hitTestTimeline(layout, 50, t1.top + 10), { kind: "header", trackId: "t1" });
    assert.equal(hitTestTimeline(layout, layout.playhead.viewportX, 10).kind, "playhead-handle");
    assert.equal(hitTestTimeline(layout, 128, 10).kind, "ruler-margin");
    assert.equal(hitTestTimeline(layout, 300, 10).kind, "ruler");
    assert.equal(hitTestTimeline(layout, 520, 270).kind, "pending-clip");
    // Pending clip skipped in track layer because pendingMove === true
    const cText = layout.clipById.get("cText")!;
    assert.equal(hitTestTimeline(layout, cText.rect.left + 5, cText.rect.top + 5).kind, "track-blank");

    // Roll handle on top of transition & clip trim
    assert.ok(tr1.rollHandle !== undefined);
    assert.equal(hitTestTimeline(layout, tr1.rollHandle.rect.left + 2, tr1.rollHandle.rect.top + 5).kind, "roll-handle");
    // Clip trim start handle
    assert.ok(c1.trimStartRect !== undefined);
    assert.equal(hitTestTimeline(layout, c1.trimStartRect.left + 2, c1.trimStartRect.top + 5).kind, "clip-trim");
    // Transition block (right side away from roll handle)
    assert.equal(hitTestTimeline(layout, tr1.rect.right - 2, tr1.rect.top + 5).kind, "transition");
    // Clip body
    assert.equal(hitTestTimeline(layout, c1.rect.left + 50, c1.rect.top + 10).kind, "clip");
    // Track blank (inContent vs margin)
    assert.equal(hitTestTimeline(layout, 900, t1.contentTop + 5).kind, "track-blank");
    assert.equal(hitTestTimeline(layout, 128, t1.top + 1).kind, "track-blank");
    // Empty space
    assert.equal(hitTestTimeline(layout, 300, rulerHeight + 10).kind, "empty-space");

    // Selected transition -> transition-trim handles (start & end)
    const trSelLayout = computeTimelineLayout(makeLayoutInput({ selectedTransition: "tr1" }));
    const trSel = trSelLayout.transitionById.get("tr1")!;
    assert.ok(trSel.trimHandles !== undefined);
    assert.equal(hitTestTimeline(trSelLayout, trSel.trimHandles.startRect.left + 2, trSel.trimHandles.startRect.top + 5).kind, "transition-trim");
    assert.equal(hitTestTimeline(trSelLayout, trSel.trimHandles.endRect.left + 2, trSel.trimHandles.endRect.top + 5).kind, "transition-trim");

    // Clip trim end handle
    const c2SelLayout = computeTimelineLayout(makeLayoutInput({ selectionSet: new Set(["c2"]) }));
    const c2 = c2SelLayout.clipById.get("c2")!;
    assert.ok(c2.trimEndRect !== undefined);
    assert.equal(hitTestTimeline(c2SelLayout, c2.trimEndRect.left + 2, c2.trimEndRect.top + 5).kind, "clip-trim");

    // Exhaustive cursor check across all hit kinds and tools
    const allHits: TimelineHitTarget[] = [
      { kind: "header" },
      { kind: "playhead-handle", frame: 0 },
      { kind: "ruler", frame: 0 },
      { kind: "ruler-margin" },
      { kind: "pending-clip", itemId: "c1", trackId: "t1" },
      { kind: "transition-trim", transitionId: "tr1", trackId: "t1", edge: "start", blocked: false },
      { kind: "transition-trim", transitionId: "tr1", trackId: "t1", edge: "end", blocked: true },
      { kind: "roll-handle", transitionId: "tr1", trackId: "t1", edge: "end", blocked: false },
      { kind: "clip-trim", itemId: "c1", trackId: "t1", edge: "start", locked: false },
      { kind: "clip-trim", itemId: "cLocked", trackId: "tLocked", edge: "start", locked: true },
      { kind: "transition", transitionId: "tr1", trackId: "t1" },
      { kind: "clip", itemId: "c1", trackId: "t1", locked: false },
      { kind: "clip", itemId: "cLocked", trackId: "tLocked", locked: true },
      { kind: "track-blank", trackId: "t1", trackIndex: 0, inContent: true },
      { kind: "empty-space" },
    ];
    const tools: TimelineTool[] = ["select", "cut", "left", "right"];
    for (const tool of tools) {
      for (const hit of allHits) {
        assert.equal(typeof cursorForTimelineHit(hit, tool), "string");
      }
    }
    assert.equal(cursorForTimelineHit({ kind: "clip", itemId: "cLocked", trackId: "tLocked", locked: true }, "select"), "not-allowed");
    assert.equal(cursorForTimelineHit({ kind: "clip", itemId: "c1", trackId: "t1", locked: false }, "cut"), "crosshair");
    assert.equal(cursorForTimelineHit({ kind: "empty-space" }, "left"), "crosshair");
    assert.throws(() => assertNever("unexpected" as never));
  });
});

describe("timeline-machine", () => {
  const ptr = (vx: number, vy: number, extra: Partial<Parameters<typeof resolveTimelinePointerDown>[0]> = {}) => ({
    viewportX: vx, viewportY: vy, button: 0, isPrimary: true, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...extra,
  });

  it("dispatches pointerDown across all 8 interaction categories and respects locks/bounds/modifiers", () => {
    const ctx = makeContext({}, { selectionSet: new Set(["c1"]) });
    const c1 = ctx.layout.clipById.get("c1")!;
    const c2 = ctx.layout.clipById.get("c2")!;
    const cLocked = ctx.layout.clipById.get("cLocked")!;
    const tr1 = ctx.layout.transitionById.get("tr1")!;

    // Non-left / non-primary ignored
    assert.equal(resolveTimelinePointerDown(ptr(300, 10, { button: 2 }), ctx).intent.kind, "noop");
    assert.equal(resolveTimelinePointerDown(ptr(300, 10, { isPrimary: false }), ctx).intent.kind, "noop");

    // Header & ruler margin -> noop
    assert.equal(resolveTimelinePointerDown(ptr(50, 10), ctx).intent.kind, "noop");
    assert.equal(resolveTimelinePointerDown(ptr(128, 10), ctx).intent.kind, "noop");

    // Playhead handle & ruler -> start-seek
    assert.deepEqual(resolveTimelinePointerDown(ptr(ctx.layout.playhead.viewportX, 10), ctx).intent, { kind: "start-seek", anchorFrame: 24 });
    assert.deepEqual(resolveTimelinePointerDown(ptr(300, 10), ctx).intent, { kind: "start-seek" });

    // Clip normal drag, Cmd/Ctrl toggle (add & remove), locked track refusal
    assert.equal(resolveTimelinePointerDown(ptr(c1.rect.left + 50, c1.rect.top + 10), ctx).intent.kind, "start-item-drag");
    assert.deepEqual(resolveTimelinePointerDown(ptr(c1.rect.left + 50, c1.rect.top + 10, { metaKey: true }), ctx).intent, { kind: "select", ids: [] });
    assert.deepEqual(resolveTimelinePointerDown(ptr(c2.rect.left + 50, c2.rect.top + 10, { ctrlKey: true }), ctx).intent, { kind: "select", ids: ["c1", "c2"] });
    assert.equal(resolveTimelinePointerDown(ptr(cLocked.rect.left + 20, cLocked.rect.top + 10), ctx).intent.kind, "noop");

    // Clip trim start & end + single-frame trim floor + Cmd multi-select + locked/missing range refusal
    const trimStart = resolveTimelinePointerDown(ptr(c1.trimStartRect!.left + 2, c1.trimStartRect!.top + 10, { metaKey: true }), ctx);
    assert.equal(trimStart.intent.kind, "start-clip-trim");
    if (trimStart.intent.kind === "start-clip-trim") {
      assert.equal(trimStart.intent.edge, "start");
      assert.ok(trimStart.intent.maximum < 48); // single-frame floor enforced
      assert.deepEqual(trimStart.intent.nextSelection, ["c1"]);
    }
    const ctxNoRange = makeContext({ trimRanges: {} }, { selectionSet: new Set(["c1"]) });
    assert.equal(resolveTimelinePointerDown(ptr(c1.trimStartRect!.left + 2, c1.trimStartRect!.top + 10), ctxNoRange).intent.kind, "noop");
    const ctxEndTrim = makeContext({}, { selectionSet: new Set(["c2"]) });
    const c2Trim = ctxEndTrim.layout.clipById.get("c2")!;
    const trimEnd = resolveTimelinePointerDown(ptr(c2Trim.trimEndRect!.left + 2, c2Trim.trimEndRect!.top + 10), ctxEndTrim);
    assert.equal(trimEnd.intent.kind, "start-clip-trim");
    if (trimEnd.intent.kind === "start-clip-trim") assert.ok(trimEnd.intent.minimum > 48);

    // Roll handle & blocked roll handle
    const rollStart = resolveTimelinePointerDown(ptr(tr1.rollHandle!.rect.left + 2, tr1.rollHandle!.rect.top + 10), ctx);
    assert.equal(rollStart.intent.kind, "start-roll");
    assert.deepEqual(rollStart.nextFocusedHandle, { kind: "roll-handle", transitionId: "tr1" });
    const ctxRollBlocked = makeContext({}, { selectionSet: new Set(["c1"]), pendingChanges: [{ kind: "transition-duration", transition: "tr1", duration: 10 }] });
    assert.equal(resolveTimelinePointerDown(ptr(tr1.rollHandle!.rect.left + 2, tr1.rollHandle!.rect.top + 10), ctxRollBlocked).intent.kind, "noop");

    // Transition click & transition trim handles (unblocked + blocked)
    assert.deepEqual(resolveTimelinePointerDown(ptr(tr1.rect.right - 2, tr1.rect.top + 10), ctx).intent, { kind: "select-transition", transitionId: "tr1" });
    const ctxTrSel = makeContext({}, { selectedTransition: "tr1" });
    const trSel = ctxTrSel.layout.transitionById.get("tr1")!;
    const trResize = resolveTimelinePointerDown(ptr(trSel.trimHandles!.startRect.left + 2, trSel.trimHandles!.startRect.top + 5), ctxTrSel);
    assert.equal(trResize.intent.kind, "start-transition-resize");
    assert.deepEqual(trResize.nextFocusedHandle, { kind: "transition-trim", transitionId: "tr1", edge: "start" });
    const ctxTrBlocked = makeContext({}, { selectedTransition: "tr1", pendingTrims: [{ item: "c1", edge: "end", position: 46, at: tVal(46) }] });
    assert.equal(resolveTimelinePointerDown(ptr(trSel.trimHandles!.endRect.left + 2, trSel.trimHandles!.endRect.top + 5), ctxTrBlocked).intent.kind, "noop");

    // Pending clip drag
    const ctxPending = makeContext({}, { pendingFloatingClips: [{ itemId: "c1", trackId: "t1", viewportRect: makeRect(500, 260, 80, 28) }] });
    assert.deepEqual(resolveTimelinePointerDown(ptr(510, 270), ctxPending).intent, { kind: "start-item-drag", itemId: "c1", trackId: "t1", fromPending: true });

    // Blank area -> marquee (select), directional (left/right), noop (cut)
    assert.equal(resolveTimelinePointerDown(ptr(900, rulerHeight + 10), ctx).intent.kind, "start-marquee");
    const ctxLeft = makeContext({}, { tool: "left" });
    assert.equal(resolveTimelinePointerDown(ptr(900, rulerHeight + 10), ctxLeft).intent.kind, "select");
    assert.equal(resolveTimelinePointerDown(ptr(c1.rect.left + 50, c1.rect.top + 10), ctxLeft).intent.kind, "select");
    const ctxRight = makeContext({}, { tool: "right" });
    assert.equal(resolveTimelinePointerDown(ptr(c1.rect.left + 50, c1.rect.top + 10), ctxRight).intent.kind, "select");
    const ctxCut = makeContext({}, { tool: "cut" });
    assert.equal(resolveTimelinePointerDown(ptr(900, rulerHeight + 10), ctxCut).intent.kind, "noop");
    assert.equal(resolveTimelinePointerDown(ptr(c1.rect.left + 50, c1.rect.top + 10), ctxCut).intent.kind, "split");
    assert.equal(resolveTimelinePointerDown(ptr(cLocked.rect.left + 20, cLocked.rect.top + 10), ctxCut).intent.kind, "noop");
    // Alt key disables snap during frameInClip
    assert.equal(resolveTimelinePointerDown(ptr(c1.rect.left + 50, c1.rect.top + 10, { altKey: true }), ctxCut).intent.kind, "split");

    // Context menu on clip-trim handle directly
    assert.equal(
      resolveTimelineContextMenu({ viewportX: c1.trimStartRect!.left + 2, viewportY: c1.trimStartRect!.top + 5, clientX: 150, clientY: 150 }, ctx.layout).kind,
      "open-clip-menu",
    );

    // Locked clip trim handle refusal & non-frameGrid seek
    const ctxLockedSel = makeContext({}, { selectionSet: new Set(["cLocked"]) });
    const cLockedSel = ctxLockedSel.layout.clipById.get("cLocked")!;
    assert.equal(resolveTimelinePointerDown(ptr(cLockedSel.trimStartRect!.left + 2, cLockedSel.trimStartRect!.top + 5), ctxLockedSel).intent.kind, "noop");
    assert.equal(resolveTimelineContextMenu({ viewportX: cLockedSel.trimStartRect!.left + 2, viewportY: cLockedSel.trimStartRect!.top + 5, clientX: 150, clientY: 150 }, ctxLockedSel.layout).kind, "noop");
    const seekSubframe = computeSeekStep({
      pointerViewportX: 125, scrollLeft: 200, scrollWidth: 2000, clientWidth: 1000, pixels: 5,
      endFrame: 200, grabOffsetPx: 0, altKey: true, snapBoundaries: [48], heldSnap: undefined, scene: ctx.scene, frameGrid: false,
    });
    assert.ok(seekSubframe.frame >= (200 - 8) / 5);
  });

  it("handles hover, double-click, context-menu, keyboard nudges, boundary drag, and seek steps", () => {
    const ctxCut = makeContext({}, { tool: "cut" });
    const c1 = ctxCut.layout.clipById.get("c1")!;
    const c2 = ctxCut.layout.clipById.get("c2")!;
    const cLocked = ctxCut.layout.clipById.get("cLocked")!;

    // Hover cut cursor
    const hoverValid = resolveTimelinePointerHover(c1.rect.left + 50, c1.rect.top + 10, false, ctxCut);
    assert.equal(hoverValid.cursor, "crosshair");
    assert.ok(hoverValid.cutCursor !== undefined && hoverValid.cutCursor.track === "t1");
    const hoverLocked = resolveTimelinePointerHover(cLocked.rect.left + 20, cLocked.rect.top + 10, false, ctxCut);
    assert.equal(hoverLocked.cutCursor, undefined);

    // Double-click nested vs non-nested vs blank
    const ctx = makeContext({}, { selectionSet: new Set(["c1"]) });
    assert.deepEqual(resolveTimelineDoubleClick(c1.rect.left + 50, c1.rect.top + 10, ctx.layout), { kind: "enter-composition", itemId: "c1" });
    assert.deepEqual(resolveTimelineDoubleClick(c2.rect.left + 50, c2.rect.top + 10, ctx.layout), { kind: "noop" });
    assert.deepEqual(resolveTimelineDoubleClick(900, rulerHeight + 10, ctx.layout), { kind: "noop" });

    // Context menu on clip, clip-trim, locked clip, pending clip, track-blank (inContent & margin & locked), empty-space
    assert.equal(resolveTimelineContextMenu({ viewportX: c1.rect.left + 50, viewportY: c1.rect.top + 10, clientX: 200, clientY: 300 }, ctx.layout).kind, "open-clip-menu");
    assert.equal(resolveTimelineContextMenu({ viewportX: cLocked.rect.left + 20, viewportY: cLocked.rect.top + 10, clientX: 200, clientY: 300 }, ctx.layout).kind, "noop");
    const t1 = ctx.layout.trackById.get("t1")!;
    const tLocked = ctx.layout.trackById.get("tLocked")!;
    const tmIn = resolveTimelineContextMenu({ viewportX: 900, viewportY: t1.contentTop + 5, clientX: 900, clientY: 300 }, ctx.layout);
    assert.equal(tmIn.kind, "open-track-menu");
    if (tmIn.kind === "open-track-menu") assert.ok(tmIn.frame > 0);
    const tmMargin = resolveTimelineContextMenu({ viewportX: 128, viewportY: t1.top + 1, clientX: 128, clientY: 300 }, ctx.layout);
    assert.equal(tmMargin.kind, "open-track-menu");
    if (tmMargin.kind === "open-track-menu") assert.equal(tmMargin.frame, 0);
    assert.equal(resolveTimelineContextMenu({ viewportX: 900, viewportY: tLocked.contentTop + 5, clientX: 900, clientY: 300 }, ctx.layout).kind, "noop");
    assert.equal(resolveTimelineContextMenu({ viewportX: 300, viewportY: 10, clientX: 300, clientY: 10 }, ctx.layout).kind, "noop");

    const ctxPending = makeContext({}, { pendingFloatingClips: [
      { itemId: "c1", trackId: "t1", viewportRect: makeRect(500, 260, 80, 28) },
      { itemId: "cLocked", trackId: "tLocked", viewportRect: makeRect(600, 260, 80, 28) },
    ] });
    assert.equal(resolveTimelineContextMenu({ viewportX: 520, viewportY: 270, clientX: 520, clientY: 270 }, ctxPending.layout).kind, "open-clip-menu");
    assert.equal(resolveTimelineContextMenu({ viewportX: 620, viewportY: 270, clientX: 620, clientY: 270 }, ctxPending.layout).kind, "noop");

    // Keyboard: modifiers ignored, Enter on focused clip, ArrowLeft/Right on roll handle & wall clamp, transition trim start/end & selectedTransition
    const key = (k: string, extra: Partial<Parameters<typeof resolveTimelineKeyDown>[0]> = {}) => ({
      key: k, code: k, metaKey: false, ctrlKey: false, altKey: false, shiftKey: false, ...extra,
    });
    assert.equal(resolveTimelineKeyDown(key("ArrowRight", { metaKey: true }), ctx).handled, false);
    assert.equal(resolveTimelineKeyDown(key("Space"), ctx).handled, false);
    const enterHit = resolveTimelineKeyDown(key("Enter"), { ...ctx, focusedClipId: "c1" });
    assert.equal(enterHit.handled, true);
    assert.deepEqual(enterHit.intent, { kind: "select", ids: ["c1"] });

    const rollCtx = { ...ctx, focusedHandle: { kind: "roll-handle" as const, transitionId: "tr1" } };
    assert.deepEqual(resolveTimelineKeyDown(key("ArrowRight"), rollCtx), {
      handled: true,
      intent: { kind: "nudge-roll", transitionId: "tr1", outgoing: "c1", incoming: "c2", position: 49 },
    });
    assert.deepEqual(resolveTimelineKeyDown(key("ArrowLeft"), rollCtx), {
      handled: true,
      intent: { kind: "nudge-roll", transitionId: "tr1", outgoing: "c1", incoming: "c2", position: 47 },
    });
    // Roll clamped at wall -> handled noop
    const rollWallCtx = makeContext({ focusedHandle: { kind: "roll-handle", transitionId: "tr1" } }, {
      selectionSet: new Set(["c1"]),
      rollRanges: { tr1: { minimum: 48, maximum: 48 } },
    });
    assert.deepEqual(resolveTimelineKeyDown(key("ArrowRight"), rollWallCtx), { handled: true, intent: { kind: "noop" } });

    // Transition trim start (inverted) & end (normal) & selectedTransition fallback
    const trCtx = makeContext({ focusedHandle: { kind: "transition-trim", transitionId: "tr1", edge: "start" } }, { selectedTransition: "tr1" });
    assert.deepEqual(resolveTimelineKeyDown(key("ArrowLeft"), trCtx), {
      handled: true,
      intent: { kind: "nudge-transition-duration", transitionId: "tr1", duration: 13 },
    });
    const trSelOnly = makeContext({}, { selectedTransition: "tr1" });
    assert.deepEqual(resolveTimelineKeyDown(key("ArrowRight"), trSelOnly), {
      handled: true,
      intent: { kind: "nudge-transition-duration", transitionId: "tr1", duration: 13 },
    });
    assert.equal(resolveTimelineKeyDown(key("ArrowRight", { shiftKey: true }), trSelOnly).handled, false);
    const trWall = makeContext({}, { selectedTransition: "tr1", transitionDurationRanges: { tr1: { minimum: 12, maximum: 12 } } });
    // Note: min === max === current -> trimHandles undefined -> unhandled
    assert.equal(resolveTimelineKeyDown(key("ArrowRight"), trWall).handled, false);
    const trBlocked = makeContext({}, { selectedTransition: "tr1", pendingTrims: [{ item: "c1", edge: "end", position: 47, at: tVal(47) }] });
    assert.deepEqual(resolveTimelineKeyDown(key("ArrowRight"), trBlocked), { handled: true, intent: { kind: "noop" } });

    // Boundary drag: invalid range, no advance, snap hit, Alt snap override, clamp wall
    const bParams = { origin: 48, minimum: 36, maximum: 60, pixels: 5, snap: true, playheadFrame: 52, boundaries: [55], project: (v: number) => Math.round(v) };
    assert.equal(stepBoundaryDrag({ ...bParams, minimum: 70 }, 10, false, undefined).proposal, undefined);
    assert.equal(stepBoundaryDrag(bParams, 0, false, undefined).proposal, undefined);
    const snappedStep = stepBoundaryDrag(bParams, 19, false, undefined); // 48 + 3.8 = 51.8 -> snaps to playhead 52
    assert.equal(snappedStep.proposal?.position, 52);
    assert.equal(snappedStep.proposal?.snapFrame, 52);
    const altStep = stepBoundaryDrag(bParams, 19, true, snappedStep.heldSnap); // Alt disables snap -> round(51.8) = 52 with no snapFrame
    assert.equal(altStep.proposal?.snapFrame, undefined);
    const wallStep = stepBoundaryDrag(bParams, 500, false, undefined);
    assert.equal(wallStep.proposal?.position, 60);

    // Blank click seek & computeSeekStep
    assert.equal(resolveBlankClickSeek(timelineOrigin + 48 * 5 + 1, 200, ctx), 48);
    assert.equal(resolveBlankClickSeek(timelineOrigin + 10 * 5, 200, { ...ctx, snap: false }), 10);

    const seekZero = computeSeekStep({
      pointerViewportX: 100, scrollLeft: 0, scrollWidth: 2000, clientWidth: 1000, pixels: 5,
      endFrame: 200, grabOffsetPx: 0, altKey: false, snapBoundaries: [48], heldSnap: undefined, scene: ctx.scene, frameGrid: true,
    });
    assert.equal(seekZero.frame, 0);
    const seekEnd = computeSeekStep({
      pointerViewportX: 1500, scrollLeft: 1000, scrollWidth: 2000, clientWidth: 1000, pixels: 5,
      endFrame: 200, grabOffsetPx: 0, altKey: false, snapBoundaries: [48], heldSnap: undefined, scene: ctx.scene, frameGrid: true,
    });
    assert.equal(seekEnd.frame, 200);
    const seekSnap = computeSeekStep({
      pointerViewportX: timelineOrigin + 48 * 5 + 2, scrollLeft: 0, scrollWidth: 2000, clientWidth: 1000, pixels: 5,
      endFrame: 200, grabOffsetPx: 0, altKey: false, snapBoundaries: [48], heldSnap: undefined, scene: ctx.scene, frameGrid: true,
    });
    assert.equal(seekSnap.frame, 48);
    assert.equal(seekSnap.snapped, true);
    const seekScrolled = computeSeekStep({
      pointerViewportX: 125, scrollLeft: 200, scrollWidth: 2000, clientWidth: 1000, pixels: 5,
      endFrame: 200, grabOffsetPx: 0, altKey: true, snapBoundaries: [48], heldSnap: undefined, scene: ctx.scene, frameGrid: true,
    });
    assert.ok(seekScrolled.frame >= Math.ceil((200 - 8) / 5));

    // Tool shortcut keys
    assert.equal(resolveTimelineToolKey(key("a", { code: "KeyA" })), "select");
    assert.equal(resolveTimelineToolKey(key("Escape", { code: "Escape" })), "select");
    assert.equal(resolveTimelineToolKey(key("b", { code: "KeyB" })), "cut");
    assert.equal(resolveTimelineToolKey(key("[", { code: "BracketLeft" })), "left");
    assert.equal(resolveTimelineToolKey(key("]", { code: "BracketRight" })), "right");
    assert.equal(resolveTimelineToolKey(key("b", { code: "KeyB", metaKey: true })), undefined);
    assert.equal(resolveTimelineToolKey(key("x", { code: "KeyX" })), undefined);
  });
});
