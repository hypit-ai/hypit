import type { NleStudioRenderSegmentsProjection, NleStudioTimelineProjection } from "@hypit/nle/session/protocol";
import {
  clipBadges,
  cutCoverage,
  TIMELINE_LABEL_WIDTH,
  TIMELINE_MIN_CLIP_WIDTH,
  TIMELINE_RULER_HEIGHT,
  TIMELINE_START_PADDING,
  timelineItemLabel,
  timelineRowHeight,
  type TimelineBadge,
  type TimelineEdits,
  type TimelineFloatingClip,
  type TimelineFocus,
  type TimelineLayout,
  type TimelinePendingSlot,
  type TransitionRoom,
} from "@hypit/nle/timeline";
import { measureCapBaselineOffset } from "../shared/canvas-text.js";
import type { PreviewDemandSpec } from "../shared/source-preview.js";
import { timecode } from "./timecode.js";
import { drawCardPreview, drawStampPreview, type WaveformFrame, type WaveformTileCache } from "./timeline-media-paint.js";
import type { TimelineCanvasTheme } from "./timeline-theme.js";

type Row = TimelineLayout[number];

export type MarqueeBox = {
  readonly left: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly hideTop?: boolean;
  readonly hideRight?: boolean;
  readonly hideBottom?: boolean;
  readonly hideLeft?: boolean;
};

export type TimelinePaint = {
  readonly projectId: string;
  readonly layout: TimelineLayout;
  readonly edits: TimelineEdits;
  readonly projection: NleStudioTimelineProjection;
  readonly pictureRoom: ReadonlyMap<string, TransitionRoom> | undefined;
  readonly generation: number;
  readonly moving: ReadonlySet<string>;
  readonly pixels: number;
  readonly fps: number;
  readonly endFrame: number;
  readonly transitionLabel: string;
  readonly crossfadeLabel: string;
  readonly highlightedTrack: string | undefined;
  readonly highlightedRows: ReadonlySet<string>;
  readonly dropItem: string | undefined;
  readonly dropTransition: string | undefined;
  readonly reorder: { readonly trackIds: ReadonlySet<string>; readonly offset: number } | undefined;
  readonly steadyZoom?: boolean | undefined;
  readonly waveformTiles?: WaveformTileCache | undefined;
};

export type TimelineOverlay = {
  readonly focus: TimelineFocus | undefined;
  readonly hoverHandle: string | undefined;
  readonly guide: number | undefined;
  readonly snapped: boolean;
  readonly cutCursor: { readonly track: string; readonly frame: number } | undefined;
  readonly marquee: MarqueeBox | undefined;
  readonly insertionTop: number | undefined;
  readonly floatingClips: readonly TimelineFloatingClip[];
  readonly pendingSlots: readonly TimelinePendingSlot[];
};

export type PaintViewport = {
  readonly origin: number;
  readonly top: number;
  readonly width: number;
  readonly height: number;
  readonly dpr: number;
};

export type VisibleRow = { readonly row: Row; readonly top: number; readonly opacity: number };

const chipHeight = 14;
const chipPadX = 4;
const chipRadius = 3;
const chipGap = 4;
const labelWidthCache = new Map<string, number>();

export function clearTimelineLabelCache(): void {
  labelWidthCache.clear();
}

function measureLabelText(ctx: CanvasRenderingContext2D, font: string, text: string): number {
  const key = `${font}\0${text}`;
  const cached = labelWidthCache.get(key);
  if (cached !== undefined) return cached;
  ctx.font = font;
  const width = ctx.measureText(text).width;
  if (labelWidthCache.size > 2048) labelWidthCache.clear();
  labelWidthCache.set(key, width);
  return width;
}

function traceRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  tl: number,
  tr = tl,
  br = tl,
  bl = tl,
): void {
  ctx.beginPath();
  ctx.roundRect(x, y, w, h, [tl, tr, br, bl]);
}

function drawBadgeIcon(ctx: CanvasRenderingContext2D, badge: TimelineBadge, cx: number, cy: number, color: string): void {
  ctx.save();
  ctx.translate(cx - 6, cy - 6);
  ctx.scale(0.5, 0.5); // 24x24 Lucide viewBox -> 12x12 CSS px
  ctx.strokeStyle = color;
  ctx.lineWidth = 2;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  if (badge === "composition") {
    ctx.beginPath();
    ctx.moveTo(12, 2);
    ctx.lineTo(2, 7);
    ctx.lineTo(12, 12);
    ctx.lineTo(22, 7);
    ctx.closePath();
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(2, 12);
    ctx.lineTo(12, 17);
    ctx.lineTo(22, 12);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(2, 17);
    ctx.lineTo(12, 22);
    ctx.lineTo(22, 17);
    ctx.stroke();
  } else {
    ctx.beginPath();
    ctx.moveTo(3, 7); ctx.lineTo(3, 5); ctx.quadraticCurveTo(3, 3, 5, 3); ctx.lineTo(7, 3);
    ctx.moveTo(17, 3); ctx.lineTo(19, 3); ctx.quadraticCurveTo(21, 3, 21, 5); ctx.lineTo(21, 7);
    ctx.moveTo(21, 17); ctx.lineTo(21, 19); ctx.quadraticCurveTo(21, 21, 19, 21); ctx.lineTo(17, 21);
    ctx.moveTo(7, 21); ctx.lineTo(5, 21); ctx.quadraticCurveTo(3, 21, 3, 19); ctx.lineTo(3, 17);
    ctx.stroke();
    ctx.strokeRect(7, 7, 5, 5);
    ctx.strokeRect(12, 12, 5, 5);
  }
  ctx.restore();
}

function drawTrimPill(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  x: number,
  y: number,
  w: number,
  h: number,
  align: "start" | "end" | "center",
  hovered: boolean,
): void {
  const p = hovered ? 1 : 0;
  const pillW = align === "center"
    ? 4
    : Math.min(4 + 1.5 * p, Math.max(1, w - 1));
  const pillH = Math.min(18 + 4 * p, h * (0.48 + 0.12 * p));
  if (pillW <= 0 || pillH <= 0) return;
  const pillY = y + (h - pillH) / 2;
  const pillX = align === "start"
    ? x
    : align === "end"
      ? x + w - pillW
      : x + (w - pillW) / 2;

  ctx.save();
  ctx.shadowColor = theme.trimShadow;
  ctx.shadowBlur = 3;
  ctx.shadowOffsetY = 1;
  if (align === "start") {
    traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 0, 3, 3, 0);
  } else if (align === "end") {
    traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 3, 0, 0, 3);
  } else {
    traceRoundedRect(ctx, pillX, pillY, pillW, pillH, 2);
  }
  ctx.fillStyle = theme.trimFill;
  ctx.fill();
  ctx.shadowColor = "transparent";
  ctx.strokeStyle = theme.trimRing;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function formatSpeedNumber(value: number): string {
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.01) return `${Number(value.toPrecision(2))}`;
  const rounded2 = Number(value.toFixed(2));
  if (Math.abs(value - 1) >= 1e-6 && rounded2 === 1) {
    const rounded3 = Number(value.toFixed(3));
    return `${rounded3 === 1 ? Number(value.toFixed(4)) : rounded3}`;
  }
  return `${rounded2}`;
}

function speedChipLabel(projection: NleStudioTimelineProjection, itemId: string): string | undefined {
  const rate = projection.retimeRates[itemId];
  if (rate !== undefined) {
    if (rate.numerator === rate.denominator) return undefined;
    return `${formatSpeedNumber(rate.numerator / rate.denominator)}×`;
  }
  const curve = projection.speedCurves[itemId];
  if (curve === undefined || curve.points.length < 2) return undefined;
  let min = Number.POSITIVE_INFINITY;
  let max = Number.NEGATIVE_INFINITY;
  for (const point of curve.points) {
    const value = point.rate.numerator / point.rate.denominator;
    if (value < min) min = value;
    if (value > max) max = value;
  }
  if (!Number.isFinite(min) || !Number.isFinite(max)) return undefined;
  if (Math.abs(min - 1) < 1e-6 && Math.abs(max - 1) < 1e-6) return undefined;
  if (Math.abs(max - min) < 1e-6) return `${formatSpeedNumber(min)}×`;
  const minLabel = formatSpeedNumber(min);
  const maxLabel = formatSpeedNumber(max);
  if (minLabel === maxLabel) {
    return `${Number(min.toFixed(3))}–${Number(max.toFixed(3))}×`;
  }
  return `${minLabel}–${maxLabel}×`;
}

function drawLabels(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  x: number,
  y: number,
  width: number,
  title: string,
  duration: string,
  media: boolean,
  badges: readonly TimelineBadge[] = [],
  speedLabel?: string,
): void {
  if (width <= 2) return;
  const font = `500 10px ${theme.fontFamily}`;
  const speedW = speedLabel !== undefined && speedLabel.length > 0 ? Math.ceil(measureLabelText(ctx, font, speedLabel)) + chipPadX * 2 : 0;
  const titleW = title.length > 0 ? Math.ceil(measureLabelText(ctx, font, title)) + chipPadX * 2 : 0;
  const durationW = duration.length > 0 ? Math.ceil(measureLabelText(ctx, font, duration)) + chipPadX * 2 : 0;
  let totalW = 0;
  if (badges.length > 0) totalW += badges.length * 16 + (badges.length - 1) * chipGap;
  if (speedW > 0) totalW += (totalW > 0 ? chipGap : 0) + speedW;
  if (titleW > 0) totalW += (totalW > 0 ? chipGap : 0) + titleW;
  if (durationW > 0) totalW += (totalW > 0 ? chipGap : 0) + durationW;
  if (totalW <= 0) return;

  const needsClip = totalW > width;
  if (needsClip) {
    ctx.save();
    ctx.beginPath();
    ctx.rect(x, y, width, chipHeight);
    ctx.clip();
  }
  const end = x + width;
  const chipBg = media ? theme.chipMediaBg : theme.chipBarBg;
  const chip = (w: number) => {
    traceRoundedRect(ctx, x, y, w, chipHeight, chipRadius);
    ctx.fillStyle = chipBg;
    ctx.fill();
  };
  for (const badge of badges) {
    chip(16);
    drawBadgeIcon(ctx, badge, x + 8, y + chipHeight / 2, theme.chipInk);
    x += 16 + chipGap;
  }
  let fontReady = false;
  let textY = 0;
  const ensureFont = () => {
    if (fontReady) return;
    ctx.font = font;
    ctx.textBaseline = "alphabetic";
    ctx.textAlign = "left";
    textY = y + chipHeight / 2 + measureCapBaselineOffset(ctx, font, 10);
    fontReady = true;
  };
  if (x < end && speedW > 0 && speedLabel !== undefined) {
    chip(speedW);
    ensureFont();
    ctx.fillStyle = theme.chipInk;
    ctx.fillText(speedLabel, x + chipPadX, textY);
    x += speedW + chipGap;
  }
  if (x < end && titleW > 0) {
    chip(titleW);
    ensureFont();
    ctx.fillStyle = theme.chipInk;
    ctx.fillText(title, x + chipPadX, textY);
    x += titleW + chipGap;
  }
  if (x < end && durationW > 0) {
    chip(durationW);
    ensureFont();
    ctx.fillStyle = theme.chipInk;
    ctx.fillText(duration, x + chipPadX, textY);
  }
  if (needsClip) {
    ctx.restore();
  }
}

function stripes(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  width: number,
  h: number,
  spacing: number,
  color: string,
  viewportWidth: number,
): void {
  if (width <= 0 || x >= viewportWidth || x + width <= 0) return;
  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, width, h);
  ctx.clip();
  ctx.beginPath();
  const start = x + Math.max(0, Math.floor(-x / spacing)) * spacing;
  for (let i = start; i < Math.min(x + width, viewportWidth) + h; i += spacing) {
    ctx.moveTo(i, y);
    ctx.lineTo(i - h, y + h);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();
}

function paintCut(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  paint: TimelinePaint,
  track: Row["track"],
  cut: Row["cuts"][number],
  y: number,
  h: number,
): void {
  const { window, width, selected } = cut;
  const x = view.origin + cut.left;
  if (x >= view.width || x + width <= 0 || width <= 0) return;
  const audio = window.kind === "crossfade";
  const { leftHold, rightHold, outEndRatio, inStartRatio } =
    cutCoverage(window, paint.edits.index, paint.projection.crossfadeAudioRoom, paint.pictureRoom);
  ctx.save();
  if (track.locked) ctx.globalAlpha *= 0.55;
  if (!track.enabled || track.disabledByAncestor === true) ctx.globalAlpha *= 0.52;
  if (!window.enabled) ctx.globalAlpha *= 0.42;
  traceRoundedRect(ctx, x, y, width, h, 3);
  ctx.clip();
  ctx.fillStyle = audio ? theme.cutAudioFill : theme.cutFill;
  ctx.fill();
  if (!audio) {
    stripes(ctx, x, y, leftHold * paint.pixels, h, 6, theme.cutStripe, view.width);
    stripes(ctx, x + width - rightHold * paint.pixels, y, rightHold * paint.pixels, h, 6, theme.cutStripe, view.width);
    if (paint.dropTransition === window.id) {
      ctx.fillStyle = theme.dropFill;
      ctx.fillRect(x, y, width, h);
    }
  } else if (width >= 12) {
    const top = y + 2 + 0.02 * (h - 4);
    const bottom = y + h - (top - y);
    const outEnd = x + width * outEndRatio;
    const inStart = x + width * inStartRatio;
    ctx.beginPath();
    ctx.moveTo(x, top);
    if (window.curve === "linear") ctx.lineTo(outEnd, bottom);
    else ctx.quadraticCurveTo((x + outEnd) / 2, top, outEnd, bottom);
    ctx.moveTo(inStart, bottom);
    if (window.curve === "linear") ctx.lineTo(x + width, top);
    else ctx.quadraticCurveTo((inStart + x + width) / 2, top, x + width, top);
    ctx.strokeStyle = selected ? theme.cutCurveSelected : theme.cutCurve;
    ctx.lineWidth = 1.4;
    ctx.stroke();
  }
  if (width >= 8) {
    ctx.fillStyle = theme.cutCenter;
    ctx.fillRect(x + width / 2 - 0.5, y, 1, h);
  }
  const title = audio ? paint.crossfadeLabel : paint.projection.transitionTitles[window.id] ?? paint.transitionLabel;
  drawLabels(ctx, theme, x + 5, y + 4, width - 6, title, timecode(window.frames, paint.fps), true);
  traceRoundedRect(ctx, x, y, width, h, 3);
  ctx.strokeStyle = selected ? theme.clipSelection : theme.cutBorder;
  ctx.lineWidth = selected ? 3 : 2;
  ctx.stroke();
  ctx.restore();
}

export function paintRow(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  paint: TimelinePaint,
  row: Row,
  top: number,
  opacity: number,
  waveform?: WaveformFrame,
): PreviewDemandSpec[] {
  const demands: PreviewDemandSpec[] = [];
  const { track, stripHeight: h } = row;
  const rowHeight = row.bottom - row.top;
  const y = top + row.contentTop - row.top + 1;
  const reordering = paint.reorder?.trackIds.has(track.id) === true;
  const inHighlightedContainer = paint.highlightedRows.has(track.id);
  ctx.save();
  ctx.globalAlpha = opacity;
  if (inHighlightedContainer) {
    ctx.fillStyle = theme.bracketWash;
    ctx.fillRect(0, top, view.width, rowHeight);
  }
  if (reordering || paint.highlightedTrack === track.id) {
    ctx.fillStyle = theme.trackDropFill;
    ctx.fillRect(Math.max(0, view.origin), y - 1, view.width, h + 2);
  }
  ctx.fillStyle = theme.borderFaint;
  if (row.contentTop - row.top === 4) ctx.fillRect(0, top, view.width, 1);
  ctx.fillRect(0, top + rowHeight - 1, view.width, 1);
  for (const clip of row.clips) {
    const { item, span } = clip;
    const x = view.origin + clip.left + 1;
    const w = clip.width - 2;
    if (x + w < 0 || x > view.width) continue;
    ctx.save();
    if (track.locked) ctx.globalAlpha *= 0.55;
    if (!track.enabled || track.disabledByAncestor === true) ctx.globalAlpha *= 0.52;
    if (paint.moving.has(item.id)) ctx.globalAlpha *= 0.25;
    if (!item.enabled) ctx.globalAlpha *= 0.45;
    const leading = Math.max(0, (clip.leading ?? 0) - 1);
    const trailing = Math.max(0, (clip.trailing ?? 0) - 1);
    const hasInset = leading > 0 || trailing > 0;
    const appearance = item.appearance;
    const fill = item.kind === "camera"
      ? theme.cameraBar
      : item.kind === "rig"
        ? theme.rigBar
        : theme.clipBg[appearance];
    const previewSource = paint.projection.previewSources[item.id];
    const hasPreview = previewSource !== undefined && (appearance === "card" || (appearance === "stamp" && x + 27 > 0));
    if (!hasInset && !hasPreview) {
      // Fast path for solid-color clips (text/adjust/camera/rig/unloaded): fill rounded rect directly with zero ctx.clip().
      traceRoundedRect(ctx, x, y, w, h, 3);
      ctx.fillStyle = fill;
      ctx.fill();
      if (paint.dropItem === item.id) {
        ctx.fillStyle = theme.dropFill;
        ctx.fill();
      }
    } else {
      ctx.save();
      traceRoundedRect(ctx, x, y, w, h, 3);
      ctx.clip();
      if (hasInset) {
        ctx.beginPath();
        ctx.rect(x + leading, y, Math.max(0, w - leading - trailing), h);
        ctx.clip();
      }
      ctx.fillStyle = fill;
      ctx.fillRect(x, y, w, h);
      if (previewSource && appearance === "stamp" && x + 27 > 0) {
        drawStampPreview(ctx, theme, x, y, h, paint.projectId, previewSource, paint.generation, demands);
      } else if (previewSource && appearance === "card") {
        drawCardPreview(ctx, theme, span, x, y, h, {
          projectId: paint.projectId,
          canvas,
          canvasWidthCss: view.width,
          dpr: view.dpr,
          pixelsPerSecond: paint.pixels * paint.fps,
          editRate: paint.projection.scene.editRate,
          previewSource,
          waveform: waveform && { frame: waveform, item: item.id },
          waveformTiles: paint.waveformTiles,
          steadyZoom: paint.steadyZoom,
          edits: paint.edits.trims.get(item.id),
          generation: paint.generation,
          demands,
        });
      }
      if (paint.dropItem === item.id) {
        ctx.fillStyle = theme.dropFill;
        ctx.fillRect(x, y, w, h);
      }
      ctx.restore();
    }
    const header = appearance === "card";
    const start = (clip.titleStart ?? 0) + (appearance === "stamp" ? 32 : 5);
    drawLabels(
      ctx,
      theme,
      x - 1 + start,
      y + (header ? 4 : (h - chipHeight) / 2),
      clip.width - start - (clip.titleEnd ?? 0) - 1,
      timelineItemLabel(item),
      timecode(clip.current.duration, paint.fps),
      header,
      clipBadges(item),
      speedChipLabel(paint.projection, item.id),
    );
    ctx.restore();
  }
  if (track.locked) {
    ctx.save();
    ctx.globalAlpha *= 0.12;
    stripes(ctx, view.origin, y, view.width - view.origin, h, 8, theme.line, view.width);
    ctx.restore();
  }
  for (const cut of row.cuts) paintCut(ctx, theme, view, paint, track, cut, y, h);
  ctx.restore();
  return demands;
}

const frameIntervals = [1, 2, 5, 10, 15];
const secondIntervals = [1, 2, 5, 10, 30, 60, 120, 300, 600];
const segmentBarHeight = 3;
const segmentPulsePeriodMs = 1_100;

export type CoalescedRenderSegmentRun = {
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly color: string;
  readonly pulsing: boolean;
};

type SnappedRenderSegmentBar = CoalescedRenderSegmentRun & {
  readonly left: number;
  readonly right: number;
};

/**
 * Coalesce contiguous segments sharing the same visual fill & pulse behavior (e.g. adjacent
 * `clean` segments or `queued` + `dirty` segments) into single solid runs so subpixel DPR edges
 * and semi-transparent alpha blending can never create hairline seams between segments.
 */
export function coalesceRenderSegmentRuns(
  segments: NleStudioRenderSegmentsProjection["segments"],
  segmentStatus: TimelineCanvasTheme["segmentStatus"],
): CoalescedRenderSegmentRun[] {
  const runs: CoalescedRenderSegmentRun[] = [];
  for (const seg of segments) {
    if (seg.status === "light" || seg.endFrameExclusive <= seg.startFrame) continue;
    const color = segmentStatus[seg.status];
    const pulsing = seg.status === "rendering";
    const prev = runs.at(-1);
    if (
      prev !== undefined
      && prev.color === color
      && prev.pulsing === pulsing
      && seg.startFrame <= prev.endFrameExclusive
    ) {
      runs[runs.length - 1] = {
        startFrame: prev.startFrame,
        endFrameExclusive: Math.max(prev.endFrameExclusive, seg.endFrameExclusive),
        color,
        pulsing,
      };
    } else {
      runs.push({
        startFrame: seg.startFrame,
        endFrameExclusive: seg.endFrameExclusive,
        color,
        pulsing,
      });
    }
  }
  return runs;
}

let lastCoalescedSegments: NleStudioRenderSegmentsProjection["segments"] | undefined;
let lastCoalescedStatus: TimelineCanvasTheme["segmentStatus"] | undefined;
let lastCoalescedRuns: CoalescedRenderSegmentRun[] = [];

function coalesceRenderSegmentRunsMemoized(
  segments: NleStudioRenderSegmentsProjection["segments"],
  segmentStatus: TimelineCanvasTheme["segmentStatus"],
): readonly CoalescedRenderSegmentRun[] {
  if (lastCoalescedSegments === segments && lastCoalescedStatus === segmentStatus) {
    return lastCoalescedRuns;
  }
  lastCoalescedSegments = segments;
  lastCoalescedStatus = segmentStatus;
  lastCoalescedRuns = coalesceRenderSegmentRuns(segments, segmentStatus);
  return lastCoalescedRuns;
}

/**
 * Snap coalesced prerender runs onto exact physical device pixels so fractional HiDPI scaling
 * (e.g. 1.25x / 1.5x) produces seamless edge-to-edge bars across both the cached ruler backing
 * buffer (`paintRuler`) and the foreground pulsing pass (`paintRenderingSegments`).
 */
function snapRenderSegmentBars(
  segments: NleStudioRenderSegmentsProjection["segments"],
  segmentStatus: TimelineCanvasTheme["segmentStatus"],
  view: PaintViewport,
  pixels: number,
): SnappedRenderSegmentBar[] {
  const safeDpr = Math.max(1, view.dpr);
  const minPixelStep = 1 / safeDpr;
  const snapPhysical = (cssX: number) => Math.round(cssX * safeDpr) / safeDpr;
  const runs = coalesceRenderSegmentRunsMemoized(segments, segmentStatus);
  const bars: SnappedRenderSegmentBar[] = [];
  let prevRight = -Infinity;
  let prevEndFrame = -1;
  for (const run of runs) {
    const rawLeft = snapPhysical(view.origin + run.startFrame * pixels);
    const left = run.startFrame === prevEndFrame && Number.isFinite(prevRight)
      ? prevRight
      : Math.max(rawLeft, prevRight);
    const rawRight = snapPhysical(view.origin + run.endFrameExclusive * pixels);
    const right = Math.max(left + minPixelStep, rawRight);
    prevRight = right;
    prevEndFrame = run.endFrameExclusive;
    bars.push({ ...run, left, right });
  }
  return bars;
}

export function hasVisibleRenderingSegments(
  renderSegments: NleStudioRenderSegmentsProjection | undefined,
  view: PaintViewport,
  pixels: number,
): boolean {
  if (!renderSegments || renderSegments.segments.length === 0) return false;
  const safeDpr = Math.max(1, view.dpr);
  const minPixelStep = 1 / safeDpr;
  const snapPhysical = (cssX: number) => Math.round(cssX * safeDpr) / safeDpr;
  for (const seg of renderSegments.segments) {
    if (seg.status !== "rendering" || seg.endFrameExclusive <= seg.startFrame) continue;
    const left = snapPhysical(view.origin + seg.startFrame * pixels);
    const right = Math.max(left + minPixelStep, snapPhysical(view.origin + seg.endFrameExclusive * pixels));
    if (right > 0 && left < view.width) return true;
  }
  return false;
}

export function paintRenderingSegments(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  pixels: number,
  renderSegments: NleStudioRenderSegmentsProjection | undefined,
  nowMs: number,
): void {
  if (!renderSegments || renderSegments.segments.length === 0) return;
  const bars = snapRenderSegmentBars(renderSegments.segments, theme.segmentStatus, view, pixels);
  const phase = ((nowMs % segmentPulsePeriodMs) / segmentPulsePeriodMs) * Math.PI * 2;
  const alpha = 0.45 + 0.55 * (0.5 - 0.5 * Math.cos(phase));
  ctx.save();
  ctx.fillStyle = theme.segmentStatus.rendering;
  ctx.globalAlpha *= alpha;
  for (const bar of bars) {
    if (!bar.pulsing) continue;
    const drawLeft = Math.max(0, bar.left);
    const drawRight = Math.min(view.width, bar.right);
    if (drawRight <= drawLeft) continue;
    ctx.fillRect(drawLeft, 0, drawRight - drawLeft, segmentBarHeight);
  }
  ctx.restore();
}

export function paintRuler(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  paint: TimelinePaint,
  renderSegments?: NleStudioRenderSegmentsProjection,
  reduced = false,
): void {
  const { pixels, fps, endFrame } = paint;
  const rate = Math.max(1, Math.round(fps));
  const stepFrame = frameIntervals.find(step => step < rate && step * pixels >= 64);
  const tickSeconds = 78 / (pixels * rate);
  const seconds = secondIntervals.find(step => step >= tickSeconds) ?? Math.ceil(tickSeconds / 600) * 600;
  const step = stepFrame ?? Math.max(1, Math.round(seconds * rate));
  const first = Math.max(0, Math.floor(-view.origin / (step * pixels)) - 1);
  const last = Math.min(Math.floor(endFrame / step), Math.ceil((view.width - view.origin) / (step * pixels)));
  const midpoint = stepFrame === undefined ? step / 2 : Math.floor(step / 2);
  ctx.fillStyle = theme.surface;
  ctx.fillRect(0, 0, view.width, TIMELINE_RULER_HEIGHT);
  ctx.fillStyle = theme.border;
  ctx.fillRect(0, TIMELINE_RULER_HEIGHT - 1, view.width, 1);
  if (renderSegments !== undefined && renderSegments.segments.length > 0) {
    const bars = snapRenderSegmentBars(renderSegments.segments, theme.segmentStatus, view, pixels);
    for (const bar of bars) {
      if (bar.pulsing && !reduced) continue;
      const drawLeft = Math.max(0, bar.left);
      const drawRight = Math.min(view.width, bar.right);
      if (drawRight <= drawLeft) continue;
      ctx.fillStyle = bar.color;
      ctx.fillRect(drawLeft, 0, drawRight - drawLeft, segmentBarHeight);
    }
  }
  const rulerFont = `10px ${theme.fontFamily}`;
  ctx.font = rulerFont;
  ctx.textBaseline = "alphabetic";
  const rulerTextY = 13 + measureCapBaselineOffset(ctx, rulerFont, 10);
  for (let i = first; i <= last; i++) {
    const value = i * step;
    const x = view.origin + value * pixels;
    const label = stepFrame === undefined
      ? timecode(value, fps)
      : value % rate === 0
        ? timecode(value, fps).split(":").slice(0, -1).join(":")
        : `${value % rate}f`;
    ctx.fillStyle = theme.muted;
    ctx.fillText(label, x + 4, rulerTextY);
    ctx.fillStyle = theme.tick;
    ctx.fillRect(Math.round(x), 8, 1, 10);
    if (step !== 1) {
      ctx.fillStyle = theme.tickMinor;
      ctx.fillRect(Math.round(x + midpoint * pixels), 13, 1, 5);
    }
  }
}

export function collectControls(rows: readonly VisibleRow[], focus: TimelineFocus | undefined, view: PaintViewport) {
  return rows.map(({ row, top, opacity }) => ({
    y: top + row.contentTop - row.top,
    h: row.stripHeight + 2,
    opacity,
    clips: row.clips.filter(c =>
      c.left + c.width + view.origin > 0
      && c.left + view.origin < view.width
      && (c.selected || (focus?.kind === "clip" && focus.id === c.item.id)),
    ),
    cuts: row.cuts.filter(c =>
      c.handleLeft + c.handleSpan + view.origin > 0
      && c.handleLeft + view.origin < view.width
      && (c.roll || c.resize || (focus?.kind === c.window.kind && focus.id === c.window.id)),
    ),
  }));
}

export function paintControls(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  controls: ReturnType<typeof collectControls>,
  focus: TimelineFocus | undefined,
  hoverHandle: string | undefined,
): void {
  const outline = (x: number, y: number, w: number, h: number, keyboard: boolean) => {
    ctx.save();
    if (keyboard) ctx.setLineDash([3, 2]);
    traceRoundedRect(ctx, x + 1, y + 1, Math.max(0, w - 2), h - 2, 3);
    ctx.strokeStyle = keyboard ? theme.pink : theme.clipSelection;
    ctx.lineWidth = 1.5;
    ctx.stroke();
    ctx.restore();
  };
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, TIMELINE_RULER_HEIGHT, view.width, view.height);
  ctx.clip();
  for (const { y, h, clips, cuts, opacity } of controls) {
    ctx.globalAlpha = opacity;
    for (const clip of clips) {
      const x = view.origin + clip.left;
      if (x >= view.width || x + clip.width < 0) continue;
      const id = clip.item.id;
      if (clip.selected) outline(x, y, clip.width, h, false);
      if (focus?.kind === "clip" && focus.id === id) outline(x, y, clip.width, h, true);
      if (!clip.trim) continue;
      for (const edge of ["start", "end"] as const) {
        if (!clip.trim[edge]) continue;
        const key = `trim/${edge}/${id}`;
        const left = edge === "start" ? x : x + clip.span - clip.trimWidth;
        drawTrimPill(ctx, theme, left, y, clip.trimWidth, h, edge, key === hoverHandle);
      }
    }
    for (const cut of cuts) {
      const { window, roll, resize } = cut;
      const focused = focus?.kind === window.kind && focus.id === window.id ? focus : undefined;
      if (focused && !focused.handle) outline(view.origin + cut.left, y, cut.width, h, true);
      if (roll) {
        const key = `roll/${window.id}`;
        drawTrimPill(ctx, theme, view.origin + roll.left, y, roll.width, h, "center", !roll.blocked && key === hoverHandle);
        if (focused?.handle === "roll") outline(view.origin + roll.left, y, roll.width, h, true);
      }
      if (!resize) continue;
      for (const edge of ["start", "end"] as const) {
        const key = `resize/${edge}/${window.id}`;
        const left = view.origin + cut.handleLeft + (edge === "start" ? 0 : cut.handleSpan - resize.width);
        drawTrimPill(ctx, theme, left, y + 1, resize.width, h - 2, edge, !resize.blocked && key === hoverHandle);
        if (focused?.handle === edge) outline(left, y, resize.width, h, true);
      }
    }
  }
  ctx.restore();
}

/** Paint dragged clip ghosts and pending-move clips directly onto the main Canvas (zero DOM/second canvas). */
export function paintFloatingClips(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  paint: TimelinePaint,
  floating: readonly TimelineFloatingClip[],
): PreviewDemandSpec[] {
  if (floating.length === 0) return [];
  const demands: PreviewDemandSpec[] = [];
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, TIMELINE_RULER_HEIGHT, view.width, Math.max(0, view.height - TIMELINE_RULER_HEIGHT));
  ctx.clip();
  for (const item of floating) {
    const span = item.durationFrames * paint.pixels;
    const width = Math.max(TIMELINE_MIN_CLIP_WIDTH, span);
    const x = view.origin + item.startFrame * paint.pixels;
    const y = item.contentY - view.top;
    const h = item.height;
    if (x + width < 0 || x > view.width || y + h < TIMELINE_RULER_HEIGHT || y > view.height) continue;
    const appearance = item.appearance;
    const innerX = x + 1;
    const innerY = y + 1;
    const innerW = Math.max(0, width - 2);
    const innerH = Math.max(0, h - 2);

    ctx.save();
    ctx.globalAlpha = item.invalid ? 0.45 : item.pending ? 0.92 : 0.85;
    traceRoundedRect(ctx, innerX, innerY, innerW, innerH, 3);
    ctx.clip();
    const sceneItem = paint.edits.index.items.get(item.id);
    ctx.fillStyle = sceneItem?.kind === "camera"
      ? theme.cameraBar
      : sceneItem?.kind === "rig"
        ? theme.rigBar
        : theme.clipBg[appearance];
    ctx.fillRect(innerX, innerY, innerW, innerH);
    if (item.preview && appearance === "stamp" && innerX + 27 > 0) {
      drawStampPreview(ctx, theme, innerX, innerY, innerH, paint.projectId, item.preview, paint.generation, demands);
    } else if (item.preview && appearance === "card") {
      drawCardPreview(ctx, theme, span, innerX, innerY, innerH, {
        projectId: paint.projectId,
        canvas,
        canvasWidthCss: view.width,
        dpr: view.dpr,
        pixelsPerSecond: paint.pixels * paint.fps,
        editRate: paint.projection.scene.editRate,
        previewSource: item.preview,
        edits: undefined,
        generation: paint.generation,
        demands,
      });
    }
    const header = appearance === "card";
    const start = appearance === "stamp" ? 32 : 5;
    drawLabels(
      ctx,
      theme,
      innerX - 1 + start,
      innerY + (header ? 4 : (innerH - chipHeight) / 2),
      width - start - 1,
      item.title,
      timecode(item.durationFrames, paint.fps),
      header,
      item.badges ?? [],
      speedChipLabel(paint.projection, item.id),
    );
    ctx.restore();

    ctx.save();
    ctx.globalAlpha = item.invalid ? 0.45 : 0.9;
    traceRoundedRect(ctx, x + 0.5, y + 0.5, Math.max(0, width - 1), Math.max(0, h - 1), 3.5);
    ctx.strokeStyle = theme.line;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
  return demands;
}

/** Paint unified placement previews, pending media drops, and async acquiring slots directly onto the main Canvas. */
export function paintPendingSlots(
  ctx: CanvasRenderingContext2D,
  canvas: HTMLCanvasElement,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  paint: TimelinePaint,
  slots: readonly TimelinePendingSlot[],
): PreviewDemandSpec[] {
  if (slots.length === 0) return [];
  const demands: PreviewDemandSpec[] = [];
  ctx.save();
  ctx.beginPath();
  ctx.rect(0, TIMELINE_RULER_HEIGHT, view.width, Math.max(0, view.height - TIMELINE_RULER_HEIGHT));
  ctx.clip();
  for (const slot of slots) {
    const span = slot.durationFrames * paint.pixels;
    const width = Math.max(TIMELINE_MIN_CLIP_WIDTH, span);
    const height = timelineRowHeight({ appearance: slot.appearance }) - 6;
    const x = view.origin + slot.frame * paint.pixels;
    const y = slot.contentTop - view.top;
    if (x + width < 0 || x > view.width || y + height < TIMELINE_RULER_HEIGHT || y > view.height) continue;
    const appearance = slot.appearance;
    const innerX = x + 1;
    const innerY = y + 1;
    const innerW = Math.max(0, width - 2);
    const innerH = Math.max(0, height - 2);

    ctx.save();
    ctx.globalAlpha = slot.blocked ? 0.45 : slot.status === "acquiring" ? 0.78 : 0.88;
    traceRoundedRect(ctx, innerX, innerY, innerW, innerH, 3);
    ctx.clip();
    ctx.fillStyle = theme.clipBg[appearance];
    ctx.fillRect(innerX, innerY, innerW, innerH);
    if (slot.preview && appearance === "stamp" && innerX + 27 > 0) {
      drawStampPreview(ctx, theme, innerX, innerY, innerH, paint.projectId, slot.preview, paint.generation, demands);
    } else if (slot.preview && appearance === "card") {
      drawCardPreview(ctx, theme, span, innerX, innerY, innerH, {
        projectId: paint.projectId,
        canvas,
        canvasWidthCss: view.width,
        dpr: view.dpr,
        pixelsPerSecond: paint.pixels * paint.fps,
        editRate: paint.projection.scene.editRate,
        previewSource: slot.preview,
        edits: undefined,
        generation: paint.generation,
        demands,
      });
    }
    const header = appearance === "card";
    const start = appearance === "stamp" ? 32 : 5;
    drawLabels(
      ctx,
      theme,
      innerX - 1 + start,
      innerY + (header ? 4 : (innerH - chipHeight) / 2),
      width - start - 1,
      slot.label,
      timecode(slot.durationFrames, paint.fps),
      header,
    );
    if (slot.status === "acquiring") {
      const barH = 2;
      const pct = Math.max(0.08, Math.min(1, slot.progress ?? 0.35));
      ctx.fillStyle = theme.pink;
      ctx.fillRect(innerX, innerY + innerH - barH, innerW * pct, barH);
    }
    ctx.restore();

    ctx.save();
    ctx.globalAlpha = slot.blocked ? 0.55 : 0.92;
    if (slot.status === "acquiring") ctx.setLineDash([4, 3]);
    traceRoundedRect(ctx, x + 0.5, y + 0.5, Math.max(0, width - 1), Math.max(0, height - 1), 3.5);
    ctx.strokeStyle = slot.blocked ? theme.muted : theme.pink;
    ctx.lineWidth = 1;
    ctx.stroke();
    ctx.restore();
  }
  ctx.restore();
  return demands;
}

export function paintGuides(
  ctx: CanvasRenderingContext2D,
  theme: TimelineCanvasTheme,
  view: PaintViewport,
  paint: TimelinePaint,
  overlay: TimelineOverlay,
  frame: number,
): void {
  const { origin, width, height, dpr } = view;
  const { pixels } = paint;
  const { marquee, cutCursor, guide, snapped, focus, insertionTop } = overlay;

  if (insertionTop !== undefined) {
    const y = insertionTop - view.top;
    if (y >= TIMELINE_RULER_HEIGHT - 2 && y <= height + 2) {
      ctx.fillStyle = theme.pink;
      ctx.fillRect(0, Math.round(y) - 1, width, 2);
    }
  }

  if (marquee) {
    const x = marquee.left + origin - TIMELINE_LABEL_WIDTH - TIMELINE_START_PADDING;
    const y = marquee.top - view.top;
    const w = marquee.width;
    const h = marquee.height;
    ctx.fillStyle = theme.lineWash;
    ctx.fillRect(x, y, w, h);
    ctx.fillStyle = theme.line;
    if (!marquee.hideTop) ctx.fillRect(x, y, w, 1);
    if (!marquee.hideBottom) ctx.fillRect(x, y + h - 1, w, 1);
    if (!marquee.hideLeft) ctx.fillRect(x, y, 1, h);
    if (!marquee.hideRight) ctx.fillRect(x + w - 1, y, 1, h);
  }

  if (cutCursor) {
    const row = paint.layout.find(r => r.track.id === cutCursor.track);
    if (row) {
      const y = Math.max(TIMELINE_RULER_HEIGHT, row.contentTop - view.top);
      ctx.fillStyle = theme.line;
      ctx.fillRect(origin + cutCursor.frame * pixels, y, 1, Math.max(0, row.contentBottom - view.top - y));
    }
  }

  if (guide !== undefined && guide !== frame) {
    ctx.fillStyle = theme.pink;
    ctx.fillRect(Math.round(origin + guide * pixels) - 1, 0, 2, height);
  }

  const x = Math.round((origin + frame * pixels) * dpr) / dpr;
  if (x < -Math.max(8, pixels) || x > width + 8) return;
  if (pixels >= 8) {
    ctx.fillStyle = theme.frameWash;
    ctx.fillRect(x, 0, pixels, TIMELINE_RULER_HEIGHT - 1);
  }
  const color = snapped || guide === frame ? theme.pink : theme.line;
  ctx.fillStyle = color;
  ctx.fillRect(x, 0, 1, height);
  traceRoundedRect(ctx, x - 3.5, 1, 8, 12, 1, 1, 4, 4);
  ctx.fillStyle = theme.surface;
  ctx.fill();
  ctx.strokeStyle = focus?.kind === "playhead" ? theme.pink : color;
  ctx.lineWidth = 1.5;
  ctx.stroke();
}
