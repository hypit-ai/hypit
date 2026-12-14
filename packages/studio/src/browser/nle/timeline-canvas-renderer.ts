import { mediaPreviewSampleRate, waveformPeaksPerBlock } from "@hypit/media";
import type { NleStudioRenderSegmentsProjection, NleStudioRenderSegmentStatus, NleStudioTimelinePreview } from "@hypit/nle/session/protocol";
import type { NleTimelineSceneTrack } from "@hypit/nle/surface";
import type { TemporalRate } from "@hypit/temporal/algebra";
import {
  previewImageSize,
  readCachedPreviewBlocks,
  sampleTime,
  type PreviewDemandSpec,
  type SourcePreviewBlock,
} from "../shared/source-preview.js";
import {
  availableFilmstripPictures,
  buildWaveformSelection,
  computeWaveformSpans,
  createClipPictureSampler,
  nearestFilmstripPicture,
  previewSourceForAudio,
  previewSourceForPicture,
  sampleFilmstripAt,
  selectFilmstripDensity,
  waveformPreviewResolution,
  type FilmstripSamples,
  type PictureSample,
  type TimedPictureSample,
} from "./timeline-preview-sampling.js";
import { labelWidth, rulerHeight, timelineOrigin } from "./timelineGeometry.js";
import type { TimelineHitTarget } from "./timeline-hit-test.js";
import type {
  PendingTrim,
  TimelineBadge,
  TimelineLayout,
  TimelineLayoutClip,
  TimelineLayoutTrack,
  TimelineLayoutTransition,
  TimelineRect,
} from "./timeline-layout.js";
import { rasterizeWaveform, selectWaveformTier } from "../shared/waveform.js";

export type TimelineCanvasTheme = {
  readonly surface: string;
  readonly band: string;
  readonly border: string;
  readonly borderFaint: string;
  readonly muted: string;
  readonly text: string;
  readonly pink: string;
  readonly line: string;
  readonly lineWash: string;
  readonly frameWash: string;
  readonly tick: string;
  readonly tickMinor: string;
  readonly mediaBg: string;
  readonly alphaChecker: string;
  readonly stampBg: string;
  readonly dropFill: string;
  readonly trackDropFill: string;
  readonly clipSelection: string;
  readonly trimFill: string;
  readonly trimRing: string;
  readonly trimShadow: string;
  readonly chipInk: string;
  readonly chipMediaBg: string;
  readonly chipBarBg: string;
  readonly audioWave: string;
  readonly roleClipBg: Readonly<Record<NleTimelineSceneTrack["role"], string>>;
  readonly fontFamily: string;
};

export type LiveTrackMotion = {
  readonly topOffset: number;
  readonly opacity: number;
};

export type ExitingTrackSnapshot = {
  readonly track: TimelineLayoutTrack;
  readonly liveTop: number;
  readonly opacity: number;
};

export type TimelineCanvasRenderInput = {
  readonly layout: TimelineLayout;
  readonly previewSources: Readonly<Record<string, NleStudioTimelinePreview | undefined>>;
  readonly previewTrims: ReadonlyMap<string, readonly PendingTrim[]>;
  readonly generation: number;
  readonly editRate: TemporalRate;
  readonly hoveredHit: TimelineHitTarget | undefined;
  readonly marqueeBox: { readonly left: number; readonly top: number; readonly width: number; readonly height: number } | undefined;
  readonly insertionTop: number | undefined;
  readonly guideFrame: number | undefined;
  readonly emptyHint: string;
  readonly fileDropHint: { readonly frame: number; readonly text: string } | undefined;
  readonly renderSegments?: NleStudioRenderSegmentsProjection | undefined;
  readonly reducedMotion?: boolean | undefined;
  readonly nowMs?: number | undefined;
  readonly trackMotions?: ReadonlyMap<string, LiveTrackMotion> | undefined;
  readonly exitingTracks?: readonly ExitingTrackSnapshot[] | undefined;
};

export type TimelineCanvasRenderResult = {
  readonly demands: readonly PreviewDemandSpec[];
  readonly animating: boolean;
};

type TweenEntry = {
  value: number;
  from: number;
  target: number;
  startTime: number;
  duration: number;
  lastFrame: number;
};

type ParsedRgba = readonly [number, number, number, number];

function parseCssRgba(color: string): ParsedRgba | undefined {
  const m = color.match(/rgba?\(\s*([\d.]+)[\s,]+([\d.]+)[\s,]+([\d.]+)(?:[\s,/]+([\d.]+))?\s*\)/i);
  if (m === null) return undefined;
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}

function blendColors(a: string, b: string, t: number): string {
  if (t <= 0.001) return a;
  if (t >= 0.999) return b;
  const pa = parseCssRgba(a);
  const pb = parseCssRgba(b);
  if (pa === undefined || pb === undefined) return t < 0.5 ? a : b;
  const r = Math.round(pa[0] + (pb[0] - pa[0]) * t);
  const g = Math.round(pa[1] + (pb[1] - pa[1]) * t);
  const bl = Math.round(pa[2] + (pb[2] - pa[2]) * t);
  const al = pa[3] + (pb[3] - pa[3]) * t;
  return `rgba(${r}, ${g}, ${bl}, ${al.toFixed(3)})`;
}

function easeOutCubic(t: number): number {
  const u = 1 - Math.max(0, Math.min(1, t));
  return 1 - u * u * u;
}

const checkerSize = 6;
const segmentBarHeight = 3;
const segmentPulsePeriodMs = 1_100;
const segmentStatusColor: Readonly<Record<Exclude<NleStudioRenderSegmentStatus, "light">, string>> = {
  clean: "rgba(52, 211, 153, 0.78)",
  rendering: "rgba(56, 189, 248, 0.92)",
  queued: "rgba(251, 191, 36, 0.55)",
  dirty: "rgba(251, 191, 36, 0.55)",
  failed: "rgba(248, 113, 113, 0.72)",
};

export type CoalescedRenderSegmentRun = {
  readonly startFrame: number;
  readonly endFrameExclusive: number;
  readonly color: string;
  readonly pulsing: boolean;
};

/**
 * Coalesce contiguous segments sharing the same visual fill & pulse behavior (e.g. adjacent
 * `clean` segments or `queued` + `dirty` segments) into single solid runs so subpixel DPR edges
 * and semi-transparent alpha blending can never create hairline seams between segments.
 */
export function coalesceRenderSegmentRuns(
  segments: NleStudioRenderSegmentsProjection["segments"],
): CoalescedRenderSegmentRun[] {
  const runs: CoalescedRenderSegmentRun[] = [];
  for (const seg of segments) {
    if (seg.status === "light" || seg.endFrameExclusive <= seg.startFrame) continue;
    const color = segmentStatusColor[seg.status];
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

const chipHeight = 14;
const chipPadX = 4;
const chipRadius = 3;
const chipGap = 4;
const stampSize = 24;
const waveformTileWidthPx = 512;
const maxCachedWaveformTiles = 96;

function resolveCssColor(host: HTMLElement, value: string, fallback: string): string {
  const probe = document.createElement("span");
  probe.style.position = "fixed";
  probe.style.visibility = "hidden";
  probe.style.pointerEvents = "none";
  probe.style.color = value;
  host.appendChild(probe);
  const resolved = getComputedStyle(probe).color;
  probe.remove();
  return resolved || fallback;
}

/** Read all timeline visual tokens from CSS custom properties once per theme revision. */
export function readTimelineCanvasTheme(scroller: HTMLElement): TimelineCanvasTheme {
  const cs = getComputedStyle(scroller);
  const c = (expr: string, fallback: string) => resolveCssColor(scroller, expr, fallback);
  const mediaBg = c("var(--nle-media-bg)", "#141213");
  return {
    surface: c("var(--surface)", "#1a1718"),
    band: c("var(--nle-band)", "#1a1718"),
    border: c("var(--border)", "rgba(255,255,255,0.12)"),
    borderFaint: c("var(--border-faint)", "rgba(255,255,255,0.06)"),
    muted: c("var(--muted)", "#9c9498"),
    text: c("var(--text)", "#f4eff1"),
    pink: c("var(--pink)", "#f24872"),
    line: c("var(--nle-line)", "#f4eff1"),
    lineWash: c("var(--nle-line-wash)", "rgba(255,245,248,0.07)"),
    frameWash: c("var(--nle-frame-wash)", "rgba(255,245,248,0.09)"),
    tick: c("var(--nle-tick)", "rgba(255,245,248,0.28)"),
    tickMinor: c("var(--nle-tick-minor)", "rgba(255,245,248,0.14)"),
    mediaBg,
    alphaChecker: c("var(--nle-alpha-checker)", "#262224"),
    stampBg: c("var(--nle-stamp-bg)", "#110f10"),
    dropFill: c("var(--nle-drop-fill)", "rgba(255,255,255,0.15)"),
    trackDropFill: c("var(--nle-track-drop-fill)", "rgba(255,255,255,0.15)"),
    clipSelection: c("var(--nle-clip-selection)", "#f4eff1"),
    trimFill: c("var(--nle-trim-fill)", "#f4eff1"),
    trimRing: c("var(--nle-trim-ring)", "rgba(0,0,0,0)"),
    trimShadow: c("var(--nle-trim-shadow)", "rgba(0,0,0,0.28)"),
    chipInk: c("var(--nle-chip-ink)", "#f4eff1"),
    chipMediaBg: c("var(--nle-chip-media-bg)", "rgba(14,12,13,0.68)"),
    chipBarBg: c("var(--nle-chip-bar-bg)", "rgba(255,255,255,0.15)"),
    audioWave: c("var(--nle-audio-wave)", "#4fa6b5"),
    roleClipBg: {
      picture: mediaBg,
      audio: mediaBg,
      component: mediaBg,
      text: c("var(--nle-text-clip)", "#5b6d8a"),
      subtitle: c("var(--nle-subtitle-clip)", "#667896"),
      sticker: c("var(--nle-sticker-clip)", "#6e5c8a"),
      shape: c("var(--nle-shape-clip)", "#7c6596"),
      filter: c("var(--nle-filter-clip)", "#5a7c6e"),
      effect: c("var(--nle-effect-clip)", "#658678"),
    },
    fontFamily: cs.fontFamily || '"Hanken Grotesk Variable", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
  };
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
  if (w <= 0 || h <= 0) return;
  ctx.beginPath();
  if (typeof ctx.roundRect === "function") {
    ctx.roundRect(x, y, w, h, [tl, tr, br, bl]);
    return;
  }
  const maxR = Math.min(w / 2, h / 2);
  const rTL = Math.min(tl, maxR);
  const rTR = Math.min(tr, maxR);
  const rBR = Math.min(br, maxR);
  const rBL = Math.min(bl, maxR);
  ctx.moveTo(x + rTL, y);
  ctx.lineTo(x + w - rTR, y);
  if (rTR > 0) ctx.quadraticCurveTo(x + w, y, x + w, y + rTR);
  ctx.lineTo(x + w, y + h - rBR);
  if (rBR > 0) ctx.quadraticCurveTo(x + w, y + h, x + w - rBR, y + h);
  ctx.lineTo(x + rBL, y + h);
  if (rBL > 0) ctx.quadraticCurveTo(x, y + h, x, y + h - rBL);
  ctx.lineTo(x, y + rTL);
  if (rTL > 0) ctx.quadraticCurveTo(x, y, x + rTL, y);
  ctx.closePath();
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
    // Lucide Layers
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
    // Lucide Group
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

/**
 * Stateful single-Canvas 2D renderer for the NLE timeline track & ruler viewport.
 * Holds ONE checker pattern, ONE locked-track hatch pattern, ONE transition hold stripe pattern,
 * and per-target display aspect ratios — strictly zero duplicated preview caches.
 */
export class TimelineCanvasRenderer {
  private checkerPattern: CanvasPattern | null = null;
  private checkerKey = "";
  private hatchPattern: CanvasPattern | null = null;
  private hatchKey = "";
  private holdStripePattern: CanvasPattern | null = null;
  private targetAspects = new Map<string, number>();
  private textWidthCache = new Map<string, number>();
  private lastFont = "";
  private tweens = new Map<string, TweenEntry>();
  private frameSeq = 0;
  private hasActiveTweens = false;
  private lastInsertionTop: number | undefined;
  private lastRenderSegmentsRef: NleStudioRenderSegmentsProjection["segments"] | undefined;
  private lastRenderSegmentRuns: readonly CoalescedRenderSegmentRun[] = [];
  private waveformTiles = new Map<string, HTMLCanvasElement>();
  private waveformTileThemeKey = "";
  private lastRenderPps = Number.NaN;
  private isSteadyZoomFrame = true;

  private tween(key: string, target: number, durationMs: number, now: number, reducedMotion: boolean): number {
    const entry = this.tweens.get(key);
    if (entry === undefined) {
      this.tweens.set(key, {
        value: target,
        from: target,
        target,
        startTime: now,
        duration: 0,
        lastFrame: this.frameSeq,
      });
      return target;
    }
    entry.lastFrame = this.frameSeq;
    if (reducedMotion || durationMs <= 0) {
      entry.value = target;
      entry.from = target;
      entry.target = target;
      entry.duration = 0;
      return target;
    }
    if (Math.abs(entry.target - target) > 1e-4) {
      entry.from = entry.value;
      entry.target = target;
      entry.startTime = now;
      entry.duration = durationMs;
    }
    if (entry.duration > 0) {
      const elapsed = Math.max(0, now - entry.startTime);
      if (elapsed >= entry.duration) {
        entry.value = entry.target;
        entry.duration = 0;
      } else {
        const p = easeOutCubic(elapsed / entry.duration);
        entry.value = entry.from + (entry.target - entry.from) * p;
        this.hasActiveTweens = true;
      }
    }
    return entry.value;
  }

  private pruneTweens(): void {
    for (const [key, entry] of this.tweens) {
      if (entry.lastFrame !== this.frameSeq) this.tweens.delete(key);
    }
  }

  resetTweens(): void {
    this.tweens.clear();
    this.hasActiveTweens = false;
    this.lastInsertionTop = undefined;
    this.waveformTiles.clear();
    this.lastRenderPps = Number.NaN;
  }

  private ensureCheckerPattern(ctx: CanvasRenderingContext2D, theme: TimelineCanvasTheme): CanvasPattern | null {
    const key = `${theme.mediaBg}|${theme.alphaChecker}`;
    if (this.checkerKey === key && this.checkerPattern !== null) return this.checkerPattern;
    const tile = document.createElement("canvas");
    tile.width = tile.height = checkerSize * 2;
    const tctx = tile.getContext("2d");
    if (tctx === null) return null;
    tctx.fillStyle = theme.mediaBg;
    tctx.fillRect(0, 0, tile.width, tile.height);
    tctx.fillStyle = theme.alphaChecker;
    tctx.fillRect(0, 0, checkerSize, checkerSize);
    tctx.fillRect(checkerSize, checkerSize, checkerSize, checkerSize);
    this.checkerPattern = ctx.createPattern(tile, "repeat");
    this.checkerKey = key;
    return this.checkerPattern;
  }

  private ensureHatchPattern(ctx: CanvasRenderingContext2D, theme: TimelineCanvasTheme): CanvasPattern | null {
    if (this.hatchKey === theme.text && this.hatchPattern !== null) return this.hatchPattern;
    const tile = document.createElement("canvas");
    tile.width = tile.height = 8;
    const tctx = tile.getContext("2d");
    if (tctx === null) return null;
    tctx.strokeStyle = theme.text;
    tctx.lineWidth = 1.2;
    tctx.beginPath();
    tctx.moveTo(-2, 2); tctx.lineTo(2, -2);
    tctx.moveTo(0, 8); tctx.lineTo(8, 0);
    tctx.moveTo(6, 10); tctx.lineTo(10, 6);
    tctx.stroke();
    this.hatchPattern = ctx.createPattern(tile, "repeat");
    this.hatchKey = theme.text;
    return this.hatchPattern;
  }

  private ensureHoldStripePattern(ctx: CanvasRenderingContext2D): CanvasPattern | null {
    if (this.holdStripePattern !== null) return this.holdStripePattern;
    const tile = document.createElement("canvas");
    tile.width = tile.height = 6;
    const tctx = tile.getContext("2d");
    if (tctx === null) return null;
    tctx.strokeStyle = "rgba(255, 255, 255, 0.34)";
    tctx.lineWidth = 1;
    tctx.beginPath();
    tctx.moveTo(-2, 4); tctx.lineTo(4, -2);
    tctx.moveTo(0, 8); tctx.lineTo(8, 0);
    tctx.stroke();
    this.holdStripePattern = ctx.createPattern(tile, "repeat");
    return this.holdStripePattern;
  }

  private measureText(ctx: CanvasRenderingContext2D, text: string, font: string): number {
    if (this.lastFont !== font) {
      this.textWidthCache.clear();
      this.lastFont = font;
    }
    const cached = this.textWidthCache.get(text);
    if (cached !== undefined) return cached;
    ctx.font = font;
    const w = ctx.measureText(text).width;
    if (this.textWidthCache.size > 4096) this.textWidthCache.clear();
    this.textWidthCache.set(text, w);
    return w;
  }

  /**
   * Render one frame of the timeline track + ruler viewport and return the list of
   * visible preview demands so `createPreviewDemandSession` keeps `source-preview.ts` fed.
   */
  render(
    ctx: CanvasRenderingContext2D,
    canvasWidthCss: number,
    canvasHeightCss: number,
    dpr: number,
    theme: TimelineCanvasTheme,
    input: TimelineCanvasRenderInput,
  ): TimelineCanvasRenderResult {
    const demands: PreviewDemandSpec[] = [];
    this.frameSeq += 1;
    this.hasActiveTweens = false;
    const {
      layout, previewSources, previewTrims, generation, editRate, hoveredHit,
      marqueeBox, insertionTop, guideFrame, emptyHint, fileDropHint, renderSegments,
      reducedMotion = false, nowMs = performance.now(), trackMotions, exitingTracks,
    } = input;
    const scrollLeft = layout.viewport.left;
    const scrollTop = layout.viewport.top;
    const pixels = layout.pixels;
    const pixelsPerSecond = pixels * editRate.numerator / editRate.denominator;
    this.isSteadyZoomFrame = Math.abs(pixelsPerSecond - this.lastRenderPps) < 1e-6;
    this.lastRenderPps = pixelsPerSecond;

    ctx.save();
    ctx.scale(dpr, dpr);

    // 1. Background
    ctx.fillStyle = theme.band;
    ctx.fillRect(0, 0, canvasWidthCss, canvasHeightCss);

    // 2. Clip track area below sticky ruler (y = rulerHeight..canvasHeightCss)
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, rulerHeight, canvasWidthCss, Math.max(0, canvasHeightCss - rulerHeight));
    ctx.clip();

    const toCanvasX = (contentX: number) => contentX - labelWidth - scrollLeft;
    const toCanvasY = (contentY: number) => contentY - scrollTop;

    const viewLeftContentX = labelWidth + scrollLeft;
    const viewRightContentX = viewLeftContentX + canvasWidthCss;

    const drawTrackRow = (track: TimelineLayoutTrack, yOffset: number, rowOpacity: number, isExiting: boolean) => {
      const toTrackY = (contentY: number) => contentY + yOffset - scrollTop;
      const rowTop = toTrackY(track.top);
      const rowBottom = toTrackY(track.bottom);
      if (rowBottom <= rulerHeight || rowTop >= canvasHeightCss) return;

      ctx.save();
      if (rowOpacity < 0.999) ctx.globalAlpha *= Math.max(0, rowOpacity);

      // Track top/bottom separator borders
      ctx.fillStyle = theme.borderFaint;
      if (track.index === 0) {
        ctx.fillRect(0, rowTop, canvasWidthCss, 1);
      }
      ctx.fillRect(0, rowBottom - 1, canvasWidthCss, 1);

      if (track.reordering) ctx.globalAlpha *= 0.35;

      const contentTopY = toTrackY(track.contentTop);
      const contentH = track.contentHeight;
      const trackContentLeft = toCanvasX(timelineOrigin);
      const trackContentRight = Math.min(canvasWidthCss, toCanvasX(timelineOrigin + layout.contentWidth));

      // Highlighted drop target track background (120ms fade)
      const dropAlpha = isExiting
        ? (track.highlighted ? 1 : 0)
        : this.tween(`drop:${track.track.id}`, track.highlighted ? 1 : 0, 120, nowMs, reducedMotion);
      if (dropAlpha > 0.005 && trackContentRight > trackContentLeft) {
        ctx.save();
        ctx.globalAlpha *= dropAlpha;
        ctx.fillStyle = theme.trackDropFill;
        traceRoundedRect(ctx, Math.max(0, trackContentLeft), contentTopY, Math.max(0, trackContentRight - Math.max(0, trackContentLeft)), contentH, 4);
        ctx.fill();
        ctx.restore();
      }

      // Locked track progress (160ms fade matching .nle-track-lock)
      const lockProgress = isExiting
        ? (track.track.locked ? 1 : 0)
        : this.tween(`lock:${track.track.id}`, track.track.locked ? 1 : 0, 160, nowMs, reducedMotion);

      // Draw visible clips in this track
      for (const clip of track.clips) {
        if (clip.rect.right <= viewLeftContentX - 16 || clip.rect.left >= viewRightContentX + 16) continue;
        this.drawClip(ctx, theme, clip, {
          toCanvasX,
          toCanvasY: toTrackY,
          canvasWidthCss,
          dpr,
          pixels,
          pixelsPerSecond,
          editRate,
          generation,
          previewSource: previewSources[clip.item.id],
          edits: previewTrims.get(clip.item.id),
          hoveredHit: isExiting ? undefined : hoveredHit,
          demands,
          lockProgress,
          nowMs,
          reducedMotion: reducedMotion || isExiting,
        });
      }

      // Locked track diagonal hatch overlay (z-index: 3, opacity 0..0.12 over 160ms)
      if (lockProgress > 0.005 && trackContentRight > trackContentLeft) {
        const hatch = this.ensureHatchPattern(ctx, theme);
        if (hatch !== null) {
          ctx.save();
          ctx.globalAlpha *= 0.12 * lockProgress;
          ctx.fillStyle = hatch;
          const hx = Math.max(0, trackContentLeft);
          ctx.fillRect(hx, contentTopY, Math.max(0, trackContentRight - hx), contentH);
          ctx.restore();
        }
      }

      // Draw transitions & transition handles (z-index: 4..5)
      for (const tr of track.transitions) {
        const spanLeft = tr.trimHandles !== undefined ? Math.min(tr.rect.left, tr.trimHandles.startRect.left) : tr.rect.left;
        const spanRight = tr.trimHandles !== undefined ? Math.max(tr.rect.right, tr.trimHandles.endRect.right) : tr.rect.right;
        if (spanRight <= viewLeftContentX - 16 || spanLeft >= viewRightContentX + 16) continue;
        this.drawTransition(ctx, theme, tr, toCanvasX, toTrackY, isExiting ? undefined : hoveredHit, nowMs, reducedMotion || isExiting);
      }

      ctx.restore();
    };

    // Draw exiting tracks first (popLayout fade-out behind active tracks)
    if (exitingTracks !== undefined) {
      for (const exiting of exitingTracks) {
        drawTrackRow(exiting.track, exiting.liveTop - exiting.track.top, exiting.opacity, true);
      }
    }

    // Draw active tracks (in lockstep with live Framer Motion .nle-track Y/opacity during transitions)
    for (const track of layout.tracks) {
      const motion = trackMotions?.get(track.track.id);
      drawTrackRow(track, motion?.topOffset ?? 0, motion?.opacity ?? 1, false);
    }

    // Empty hint when no tracks (150ms opacity fade, centered in the track viewport below the ruler)
    const emptyVisible = layout.tracks.length === 0 && fileDropHint === undefined && emptyHint.length > 0;
    const emptyAlpha = this.tween("empty:hint", emptyVisible ? 1 : 0, 150, nowMs, reducedMotion);
    if (emptyAlpha > 0.005 && emptyHint.length > 0) {
      ctx.save();
      ctx.globalAlpha *= emptyAlpha;
      ctx.fillStyle = theme.muted;
      ctx.font = `400 12px ${theme.fontFamily}`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      const hintY = layout.ruler.height + (canvasHeightCss - layout.ruler.height) / 2;
      ctx.fillText(emptyHint, canvasWidthCss / 2, hintY);
      ctx.restore();
    }

    // Marquee selection box
    if (marqueeBox !== undefined) {
      const mx = toCanvasX(marqueeBox.left);
      const my = toCanvasY(marqueeBox.top);
      ctx.save();
      ctx.fillStyle = theme.lineWash;
      ctx.fillRect(mx, my, marqueeBox.width, marqueeBox.height);
      ctx.strokeStyle = theme.line;
      ctx.lineWidth = 1;
      ctx.strokeRect(mx + 0.5, my + 0.5, Math.max(0, marqueeBox.width - 1), Math.max(0, marqueeBox.height - 1));
      ctx.restore();
    }

    // Track insertion guide line (2px pink, 150ms fade in/out matching fadeMotion)
    if (insertionTop !== undefined) this.lastInsertionTop = insertionTop;
    const insertionAlpha = this.tween("ins:alpha", insertionTop !== undefined ? 1 : 0, 150, nowMs, reducedMotion);
    if (insertionAlpha > 0.005 && this.lastInsertionTop !== undefined) {
      const iy = toCanvasY(this.lastInsertionTop);
      ctx.save();
      ctx.globalAlpha *= insertionAlpha;
      ctx.fillStyle = theme.pink;
      ctx.fillRect(0, iy - 1, canvasWidthCss, 2);
      ctx.restore();
    } else if (insertionTop === undefined) {
      this.lastInsertionTop = undefined;
    }

    ctx.restore(); // end track area clip

    // 3. Sticky Ruler (y = 0..rulerHeight, drawn ON TOP of scrolled tracks)
    this.drawRuler(ctx, theme, layout, canvasWidthCss, dpr, toCanvasX, nowMs, reducedMotion, renderSegments);

    // 4. Snap guide line (2px pink, full height)
    if (guideFrame !== undefined && guideFrame !== layout.playhead.frame) {
      const gx = Math.round(toCanvasX(timelineOrigin + guideFrame * pixels));
      if (gx >= -2 && gx <= canvasWidthCss + 2) {
        ctx.fillStyle = theme.pink;
        ctx.fillRect(gx - 1, 0, 2, canvasHeightCss);
      }
    }

    // 5. File drop hint badge
    if (fileDropHint !== undefined) {
      const fx = Math.max(8, Math.min(toCanvasX(timelineOrigin + fileDropHint.frame * pixels) + 10, canvasWidthCss - 172));
      const fy = rulerHeight + 8;
      ctx.save();
      ctx.font = `500 11px ${theme.fontFamily}`;
      const tw = ctx.measureText(fileDropHint.text).width;
      const pw = tw + 16;
      const ph = 22;
      ctx.fillStyle = theme.surface;
      traceRoundedRect(ctx, fx, fy, pw, ph, 5);
      ctx.fill();
      ctx.strokeStyle = theme.border;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = theme.text;
      ctx.textBaseline = "middle";
      ctx.fillText(fileDropHint.text, fx + 8, fy + ph / 2);
      ctx.restore();
    }

    // 6. Playhead vertical line + handle cap (topmost)
    this.drawPlayhead(ctx, theme, layout, canvasWidthCss, canvasHeightCss, nowMs, reducedMotion);

    ctx.restore();
    this.pruneTweens();
    return { demands, animating: this.hasActiveTweens };
  }

  private drawRuler(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    layout: TimelineLayout,
    canvasWidthCss: number,
    dpr: number,
    toCanvasX: (contentX: number) => number,
    nowMs: number,
    reducedMotion: boolean,
    renderSegments?: NleStudioRenderSegmentsProjection,
  ): void {
    const { ruler, pixels } = layout;
    // Background & bottom border
    ctx.fillStyle = theme.surface;
    ctx.fillRect(0, 0, canvasWidthCss, ruler.height - 1);
    ctx.fillStyle = theme.border;
    ctx.fillRect(0, ruler.height - 1, canvasWidthCss, 1);

    // Clip ruler content to [scaleLeft, canvasWidthCss]
    ctx.save();
    const scaleStartX = Math.max(0, toCanvasX(ruler.scaleLeft));
    ctx.beginPath();
    ctx.rect(scaleStartX, 0, Math.max(0, canvasWidthCss - scaleStartX), ruler.height - 1);
    ctx.clip();

    // Render cache segment status bar along the top edge (y = 0..3px).
    // Coalesce contiguous same-color runs and snap boundaries to exact physical device pixels so
    // fractional Windows HiDPI scaling (1.25x / 1.5x) never leaves anti-aliased hairline seams.
    if (renderSegments !== undefined && renderSegments.segments.length > 0) {
      const safeDpr = Math.max(1, dpr);
      const minPixelStep = 1 / safeDpr;
      const snapPhysical = (cssX: number) => Math.round(cssX * safeDpr) / safeDpr;
      if (this.lastRenderSegmentsRef !== renderSegments.segments) {
        this.lastRenderSegmentsRef = renderSegments.segments;
        this.lastRenderSegmentRuns = coalesceRenderSegmentRuns(renderSegments.segments);
      }
      const runs = this.lastRenderSegmentRuns;
      let renderingPulseAlpha: number | undefined;
      let prevRight = -Infinity;
      let prevEndFrame = -1;
      for (const run of runs) {
        const rawLeft = snapPhysical(toCanvasX(timelineOrigin + run.startFrame * pixels));
        const left = run.startFrame === prevEndFrame && Number.isFinite(prevRight)
          ? prevRight
          : Math.max(rawLeft, prevRight);
        const rawRight = snapPhysical(toCanvasX(timelineOrigin + run.endFrameExclusive * pixels));
        const right = Math.max(left + minPixelStep, rawRight);
        prevRight = right;
        prevEndFrame = run.endFrameExclusive;
        const barWidth = right - left;
        if (right < scaleStartX || left > canvasWidthCss) continue;
        ctx.fillStyle = run.color;
        if (run.pulsing && !reducedMotion) {
          if (renderingPulseAlpha === undefined) {
            const phase = ((nowMs % segmentPulsePeriodMs) / segmentPulsePeriodMs) * Math.PI * 2;
            renderingPulseAlpha = 0.45 + 0.55 * (0.5 - 0.5 * Math.cos(phase));
            this.hasActiveTweens = true;
          }
          ctx.save();
          ctx.globalAlpha *= renderingPulseAlpha;
          ctx.fillRect(left, 0, barWidth, segmentBarHeight);
          ctx.restore();
        } else {
          ctx.fillRect(left, 0, barWidth, segmentBarHeight);
        }
      }
    }

    // Current frame wash highlight when zoomed in (pixels >= 8, 120ms opacity fade)
    const fhAlpha = this.tween("ruler:fh", ruler.frameHighlight.visible ? 1 : 0, 120, nowMs, reducedMotion);
    if (fhAlpha > 0.005) {
      const fx = toCanvasX(ruler.frameHighlight.left);
      if (fx + ruler.frameHighlight.width > 0 && fx < canvasWidthCss) {
        ctx.save();
        ctx.globalAlpha *= fhAlpha;
        ctx.fillStyle = theme.frameWash;
        ctx.fillRect(fx, 0, ruler.frameHighlight.width, ruler.height - 1);
        ctx.restore();
      }
    }

    const font = `400 10px ${theme.fontFamily}`;
    ctx.font = font;
    ctx.textBaseline = "top";
    ctx.textAlign = "left";

    for (const tick of ruler.ticks) {
      const tx = Math.round(toCanvasX(tick.x));
      if (tx < -80 || tx > canvasWidthCss + 80) continue;

      // Major tick: left 0, top 8, height 10, width 1
      ctx.fillStyle = theme.tick;
      ctx.fillRect(tx, 8, 1, 10);

      // Minor tick: top 13, height 5, width 1
      if (tick.minorX !== undefined) {
        const mx = Math.round(toCanvasX(tick.minorX));
        if (mx >= -2 && mx <= canvasWidthCss + 2) {
          ctx.fillStyle = theme.tickMinor;
          ctx.fillRect(mx, 13, 1, 5);
        }
      }

      // Label: padding 7px 0 0 4px, 10px, line-height 12px
      ctx.fillStyle = theme.muted;
      ctx.fillText(tick.label, tx + 4, 8);
    }

    ctx.restore();
  }

  private drawPlayhead(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    layout: TimelineLayout,
    canvasWidthCss: number,
    canvasHeightCss: number,
    nowMs: number,
    reducedMotion: boolean,
  ): void {
    const { playhead } = layout;
    const px = playhead.viewportX - labelWidth;
    if (px < -10 || px > canvasWidthCss + 10) return;

    const adsorbProgress = this.tween("ph:adsorb", playhead.adsorbed ? 1 : 0, 150, nowMs, reducedMotion);
    const stroke = blendColors(theme.line, theme.pink, adsorbProgress);

    // 1px vertical line
    if (px >= 0 && px < canvasWidthCss) {
      ctx.fillStyle = stroke;
      ctx.fillRect(px, 0, 1, canvasHeightCss);
    }

    // Playhead handle cap: 9x13, border 1.5px, border-radius 2px 2px 5px 5px, centered horizontally at px
    if (playhead.visible) {
      const capW = 9;
      const capH = 13;
      const capX = Math.round(px - 7) + 2.5;
      const capY = 0;
      ctx.save();
      ctx.beginPath();
      ctx.rect(0, 0, canvasWidthCss, rulerHeight);
      ctx.clip();
      traceRoundedRect(ctx, capX + 0.75, capY + 0.75, capW - 1.5, capH - 1.5, 1.5, 1.5, 4.25, 4.25);
      ctx.fillStyle = theme.surface;
      ctx.fill();
      ctx.strokeStyle = stroke;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }
  }

  private drawClip(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    clip: TimelineLayoutClip,
    env: {
      readonly toCanvasX: (x: number) => number;
      readonly toCanvasY: (y: number) => number;
      readonly canvasWidthCss: number;
      readonly dpr: number;
      readonly pixels: number;
      readonly pixelsPerSecond: number;
      readonly editRate: TemporalRate;
      readonly generation: number;
      readonly previewSource: NleStudioTimelinePreview | undefined;
      readonly edits: readonly PendingTrim[] | undefined;
      readonly hoveredHit: TimelineHitTarget | undefined;
      readonly demands: PreviewDemandSpec[];
      readonly lockProgress: number;
      readonly nowMs: number;
      readonly reducedMotion: boolean;
    },
  ): void {
    const x = env.toCanvasX(clip.rect.left);
    const y = env.toCanvasY(clip.rect.top);
    const w = clip.rect.width;
    const h = clip.rect.height;
    const cx = x + 1;
    const cy = y + 1;
    const cw = Math.max(0, w - 2);
    const ch = Math.max(0, h - 2);
    if (cw <= 0 || ch <= 0) return;

    ctx.save();
    let baseAlpha = 1;
    if (clip.moving) baseAlpha *= 0.25;
    if (env.lockProgress > 0.001) baseAlpha *= 1 - 0.45 * env.lockProgress;
    if (baseAlpha < 1) ctx.globalAlpha *= baseAlpha;

    // Content layer (subject to disabled 0.45 opacity and transition endpoint inset clip)
    ctx.save();
    if (!clip.enabled) ctx.globalAlpha *= 0.45;

    const clipLeftInset = clip.hasTransitions ? Math.max(0, clip.transitionLeadingPx - 1) : 0;
    const clipRightInset = clip.hasTransitions ? Math.max(0, clip.transitionTrailingPx - 1) : 0;
    const visibleContentX = cx + clipLeftInset;
    const visibleContentW = Math.max(0, cw - clipLeftInset - clipRightInset);

    if (visibleContentW > 0) {
      const hasInset = clipLeftInset > 0 || clipRightInset > 0;
      const needsContentClip = hasInset || env.previewSource !== undefined;
      if (!needsContentClip) {
        // Fast path for solid-color clips (text/subtitle/sticker/shape/filter/effect/unloaded):
        // fill the analytic rounded rect directly with ZERO ctx.clip() stencil overhead.
        traceRoundedRect(ctx, cx, cy, cw, ch, 3);
        ctx.fillStyle = theme.roleClipBg[clip.role];
        ctx.fill();
        if (clip.dropTarget) {
          ctx.fillStyle = theme.dropFill;
          ctx.fill();
        }
      } else {
        ctx.save();
        // Intersect transition inset rect + rounded clip border radius
        if (hasInset) {
          ctx.beginPath();
          ctx.rect(visibleContentX, cy, visibleContentW, ch);
          ctx.clip();
        }
        traceRoundedRect(ctx, cx, cy, cw, ch, 3);
        ctx.clip();

        // Base background color
        ctx.fillStyle = theme.roleClipBg[clip.role];
        ctx.fillRect(cx, cy, cw, ch);

        // Media preview (filmstrip / waveform / stamp)
        if (env.previewSource !== undefined) {
          if (clip.presentation === "stamp-bar") {
            this.drawStampPreview(ctx, theme, cx, cy, ch, env.previewSource, env.generation, env.demands);
          } else {
            this.drawCardPreview(ctx, theme, clip, cx, cy, cw, ch, env);
          }
        }

        // Drop target overlay
        if (clip.dropTarget) {
          ctx.fillStyle = theme.dropFill;
          ctx.fillRect(cx, cy, cw, ch);
        }

        ctx.restore();
      }
    }

    // Labels & chips (clipped to transition title bounds)
    const labelBoxLeft = x + clip.transitionTitleStartPx;
    const labelBoxRight = x + w - clip.transitionTitleEndPx;
    if (labelBoxRight > labelBoxLeft + 2) {
      const labelStart = clip.presentation === "stamp-bar" ? 32 : 5;
      const titleTop = clip.presentation === "card"
        ? Math.round(cy + 4)
        : Math.floor(cy + (ch - chipHeight) / 2);
      this.drawLabelChips(
        ctx,
        theme,
        Math.round(labelBoxLeft + labelStart),
        titleTop,
        Math.max(0, labelBoxRight - 1 - (labelBoxLeft + labelStart)),
        clip.title,
        clip.durationLabel,
        clip.badges,
        clip.presentation === "card",
      );
    }

    ctx.restore(); // end enabled/content group

    // Selection border (1.5px inside content rect, 120ms opacity fade)
    const selAlpha = this.tween(`sel:${clip.item.id}`, clip.selected ? 1 : 0, 120, env.nowMs, env.reducedMotion);
    if (selAlpha > 0.005) {
      ctx.save();
      ctx.globalAlpha *= selAlpha;
      traceRoundedRect(ctx, cx + 0.75, cy + 0.75, Math.max(0, cw - 1.5), Math.max(0, ch - 1.5), 2.5);
      ctx.strokeStyle = theme.clipSelection;
      ctx.lineWidth = 1.5;
      ctx.stroke();
      ctx.restore();
    }

    // Cut tool vertical preview line (100ms fade)
    const cutAlpha = this.tween(`cut:${clip.item.id}`, clip.cutLineContentX !== undefined ? 1 : 0, 100, env.nowMs, env.reducedMotion);
    if (cutAlpha > 0.005 && clip.cutLineContentX !== undefined) {
      const cutX = env.toCanvasX(clip.cutLineContentX);
      ctx.save();
      ctx.globalAlpha *= cutAlpha;
      ctx.fillStyle = theme.line;
      ctx.fillRect(cutX, y, 1, h);
      ctx.restore();
    }

    // Clip trim handles (120ms hover grow)
    if (clip.trimStartRect !== undefined) {
      const hovered = env.hoveredHit?.kind === "clip-trim" && env.hoveredHit.itemId === clip.item.id && env.hoveredHit.edge === "start" && !clip.locked;
      const hoverProgress = this.tween(`hov:trim:${clip.item.id}:start`, hovered ? 1 : 0, 120, env.nowMs, env.reducedMotion);
      this.drawTrimPill(ctx, theme, env.toCanvasX(clip.trimStartRect.left), env.toCanvasY(clip.trimStartRect.top), clip.trimStartRect.width, clip.trimStartRect.height, "start", hoverProgress);
    }
    if (clip.trimEndRect !== undefined) {
      const hovered = env.hoveredHit?.kind === "clip-trim" && env.hoveredHit.itemId === clip.item.id && env.hoveredHit.edge === "end" && !clip.locked;
      const hoverProgress = this.tween(`hov:trim:${clip.item.id}:end`, hovered ? 1 : 0, 120, env.nowMs, env.reducedMotion);
      this.drawTrimPill(ctx, theme, env.toCanvasX(clip.trimEndRect.left), env.toCanvasY(clip.trimEndRect.top), clip.trimEndRect.width, clip.trimEndRect.height, "end", hoverProgress);
    }

    ctx.restore();
  }

  private drawStampPreview(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    cx: number,
    cy: number,
    ch: number,
    previewSource: NleStudioTimelinePreview,
    generation: number,
    demands: PreviewDemandSpec[],
  ): void {
    const picture = previewSource.picture;
    if (picture === undefined) return;
    const sx = cx + 3;
    const sy = cy + (ch - stampSize) / 2;

    ctx.save();
    traceRoundedRect(ctx, sx, sy, stampSize, stampSize, 2);
    ctx.fillStyle = theme.stampBg;
    ctx.fill();
    ctx.clip();

    const source = previewSourceForPicture(picture, generation);
    const range = "range" in picture ? picture.range : undefined;
    const pos = range?.start ?? { ticks: "0", timeBase: { numerator: 1, denominator: 1_000_000 } };
    const selection = { preset: "filmstrip" as const, positions: [pos] };
    demands.push({ source, selection, priority: "picture" });

    const blocks = readCachedPreviewBlocks(source, selection);
    const sources: FilmstripSamples[] = [{ density: 2, blocks }];
    const sec = range === undefined ? 0 : Number(pos.ticks) * pos.timeBase.numerator / pos.timeBase.denominator;
    const sample = sampleFilmstripAt(sources, sec) ?? nearestFilmstripPicture(availableFilmstripPictures(sources), sec);
    if (sample?.block.image !== undefined && sample.tile !== null) {
      const { image, atlas } = sample.block;
      const columns = atlas?.columns ?? 1;
      const natural = atlas === undefined ? previewImageSize(image) : undefined;
      const srcW = atlas?.tileWidth ?? natural!.width;
      const srcH = atlas?.tileHeight ?? natural!.height;
      const pad = 2;
      const boxW = stampSize - pad * 2;
      const boxH = stampSize - pad * 2;
      const scale = Math.min(boxW / srcW, boxH / srcH);
      const drawW = srcW * scale;
      const drawH = srcH * scale;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(
        image,
        (sample.tile % columns) * srcW,
        Math.floor(sample.tile / columns) * srcH,
        srcW,
        srcH,
        sx + pad + (boxW - drawW) / 2,
        sy + pad + (boxH - drawH) / 2,
        drawW,
        drawH,
      );
    }

    ctx.restore();
  }

  private drawCardPreview(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    clip: TimelineLayoutClip,
    cx: number,
    cy: number,
    cw: number,
    ch: number,
    env: {
      readonly canvasWidthCss: number;
      readonly dpr: number;
      readonly pixels: number;
      readonly pixelsPerSecond: number;
      readonly editRate: TemporalRate;
      readonly generation: number;
      readonly previewSource: NleStudioTimelinePreview | undefined;
      readonly edits: readonly PendingTrim[] | undefined;
      readonly demands: PreviewDemandSpec[];
    },
  ): void {
    const preview = env.previewSource;
    if (preview === undefined) return;
    const { picture, audio } = preview;

    // Visible horizontal range in clip-local coordinates (aligned to tile grid for stable sampling)
    const targetKey = picture !== undefined && "target" in picture ? JSON.stringify(picture.target) : undefined;
    const aspect = picture?.displayAspectRatio ?? (targetKey !== undefined ? this.targetAspects.get(targetKey) : undefined);
    const tileRatio = Math.min(2, Math.max(1 / 2, aspect ?? 1));
    const cellWidth = picture === undefined ? 64 : ch * tileRatio;
    if (cellWidth <= 0) return;

    // Compute visible sub-span inside [0, clip.spanPx]
    const visibleLeftLocal = Math.max(0, -cx);
    const visibleRightLocal = Math.min(clip.spanPx, env.canvasWidthCss - cx);
    const fromPx = Math.max(0, Math.floor(visibleLeftLocal / cellWidth) * cellWidth);
    const untilPx = Math.min(clip.spanPx, Math.ceil(visibleRightLocal / cellWidth) * cellWidth);
    if (untilPx <= fromPx) return;

    const sampler = createClipPictureSampler(preview, env.edits, env.editRate, env.pixelsPerSecond, fromPx);
    const spanWidth = untilPx - fromPx;

    if (picture !== undefined) {
      const source = previewSourceForPicture(picture, env.generation);
      const tileWidth = ch * tileRatio;
      const count = Math.ceil(spanWidth / tileWidth);
      const secs: (number | undefined)[] = new Array(count);
      const exactPositions = [];
      for (let i = 0; i < count; i += 1) {
        const left = i * tileWidth;
        const sec = sampler.sourceSecondsAt((left + Math.min(spanWidth, left + tileWidth)) / 2);
        secs[i] = sec;
        if (sec !== undefined) exactPositions.push(sampleTime(sec));
      }
      const timed = sampler.range !== undefined || sampler.sourceTime !== undefined;
      const density = selectFilmstripDensity(timed, spanWidth, tileWidth, count, sampler.sourceSecondsAt);
      const coarseSelection = { preset: "filmstrip" as const, positions: exactPositions };
      const fineSelection = density === 2 ? undefined : { ...coarseSelection, samplesPerSecond: density };
      env.demands.push({ source, selection: coarseSelection, priority: "picture" });
      if (fineSelection !== undefined) {
        env.demands.push({ source, selection: fineSelection, priority: "detail" });
      }

      const coarseBlocks = readCachedPreviewBlocks(source, coarseSelection);
      const fineBlocks = fineSelection === undefined ? [] : readCachedPreviewBlocks(source, fineSelection);

      if (targetKey !== undefined && picture.displayAspectRatio === undefined) {
        const actualAspect = (fineBlocks.find(b => b.displayAspectRatio !== undefined)
          ?? coarseBlocks.find(b => b.displayAspectRatio !== undefined))?.displayAspectRatio;
        if (actualAspect !== undefined && Number.isFinite(actualAspect) && actualAspect > 0) {
          this.targetAspects.set(targetKey, actualAspect);
        }
      }

      const sources: FilmstripSamples[] = [
        { density, blocks: fineBlocks },
        { density: 2, blocks: coarseBlocks },
      ];
      let pictures: TimedPictureSample[] | undefined;
      const resolved: { readonly index: number; readonly sample: PictureSample }[] = [];
      for (let i = 0; i < secs.length; i += 1) {
        const sec = secs[i];
        if (sec === undefined) continue;
        const sample = sampleFilmstripAt(sources, sec) ?? nearestFilmstripPicture(pictures ??= availableFilmstripPictures(sources), sec);
        if (sample === undefined || sample.block.image === undefined || sample.tile === null) continue;
        resolved.push({ index: i, sample });
      }

      if (resolved.length > 0) {
        const checker = this.ensureCheckerPattern(ctx, theme);
        if (checker !== null) {
          // Paint transparency checkerboard in coalesced runs with a single save/translate/restore
          // instead of repeating save/translate/fillRect/restore for every individual filmstrip tile.
          ctx.save();
          ctx.translate(cx + fromPx, cy);
          ctx.fillStyle = checker;
          let runStart = resolved[0]!.index;
          let runEnd = runStart + 1;
          for (let r = 1; r < resolved.length; r += 1) {
            const idx = resolved[r]!.index;
            if (idx === runEnd) {
              runEnd = idx + 1;
            } else {
              ctx.fillRect(runStart * tileWidth, 0, (runEnd - runStart) * tileWidth, ch);
              runStart = idx;
              runEnd = idx + 1;
            }
          }
          ctx.fillRect(runStart * tileWidth, 0, (runEnd - runStart) * tileWidth, ch);
          ctx.restore();
        }
        ctx.imageSmoothingQuality = this.isSteadyZoomFrame ? "high" : "low";
        const tileAspect = tileWidth / ch;
        for (const { index, sample } of resolved) {
          const { block, tile } = sample;
          const { image, atlas } = block;
          if (image === undefined || tile === null) continue;
          const tileX = cx + fromPx + index * tileWidth;
          const tileRight = cx + fromPx + (index + 1) * tileWidth;
          const drawTileW = tileRight - tileX;
          if (drawTileW <= 0) continue;

          const columns = atlas?.columns ?? 1;
          const natural = atlas === undefined ? previewImageSize(image) : undefined;
          const srcW = atlas?.tileWidth ?? natural!.width;
          const srcH = atlas?.tileHeight ?? natural!.height;
          const cropW = Math.min(srcW, srcH * tileAspect);
          const cropH = Math.min(srcH, srcW / tileAspect);
          // Draw full tile matching SourceFilmstrip.tsx; outer rounded clip trims the trailing edge identically to overflow:hidden.
          ctx.drawImage(
            image,
            (tile % columns) * srcW + (srcW - cropW) / 2,
            Math.floor(tile / columns) * srcH + (srcH - cropH) / 2,
            cropW,
            cropH,
            tileX,
            cy,
            drawTileW,
            ch,
          );
        }
      }
      return;
    }

    // Audio waveform
    if (audio !== undefined && sampler.clock !== undefined) {
      const duration = Number(audio.duration.ticks) * audio.duration.timeBase.numerator / audio.duration.timeBase.denominator;
      const audioSource = previewSourceForAudio(audio, env.generation);
      const waveHeight = ch * 0.82;
      const baseline = cy + ch;

      const useTileCache = this.isSteadyZoomFrame && typeof document !== "undefined";
      const renderSpan = (span: ReturnType<typeof computeWaveformSpans>[number]) => {
        const drawLeft = Math.max(cx + span.leftPx, 0);
        const drawRight = Math.min(cx + span.leftPx + span.widthPx, env.canvasWidthCss);
        if (drawRight <= drawLeft) return;
        const columns = useTileCache
          ? Math.min(4096, Math.max(1, Math.ceil(span.widthPx * env.dpr)))
          : Math.min(512, Math.max(1, Math.ceil(span.widthPx / 2)));
        const secondsPerPixel = Math.abs(span.toSeconds - span.fromSeconds) / Math.max(1, columns);
        if (!(secondsPerPixel > 0)) return;

        const samplesPerPeak = waveformPreviewResolution(secondsPerPixel / 2);
        const fineSel = buildWaveformSelection(duration, span.fromSeconds, span.toSeconds, samplesPerPeak);
        const coarseRes = waveformPreviewResolution(secondsPerPixel * 2);
        const coarseSel = fineSel !== undefined && fineSel.blocks.length > 1 && coarseRes > samplesPerPeak
          ? buildWaveformSelection(duration, span.fromSeconds, span.toSeconds, coarseRes)
          : undefined;

        if (coarseSel !== undefined) env.demands.push({ source: audioSource, selection: coarseSel, priority: "waveform" });
        if (fineSel !== undefined) env.demands.push({ source: audioSource, selection: fineSel, priority: coarseSel === undefined ? "waveform" : "detail" });

        const fineBlocks = readCachedPreviewBlocks(audioSource, fineSel);
        const coarseBlocks = coarseSel === undefined ? [] : readCachedPreviewBlocks(audioSource, coarseSel);
        const blocks: readonly SourcePreviewBlock[] = fineBlocks.length > 0 ? fineBlocks : coarseBlocks;
        const tier = selectWaveformTier(blocks, span.fromSeconds, span.toSeconds);
        if (tier === undefined) return;

        const spanStartX = cx + span.leftPx;
        if (useTileCache) {
          const themeKey = `${theme.audioWave}|${env.dpr}`;
          if (this.waveformTileThemeKey !== themeKey) {
            this.waveformTiles.clear();
            this.waveformTileThemeKey = themeKey;
          }
          const srcKey = audioSource.target !== undefined
            ? `${JSON.stringify(audioSource.target)}:${audioSource.version}`
            : `${audioSource.media}:${audioSource.version ?? audioSource.generation}`;
          const tileW = Math.max(1, Math.ceil(span.widthPx * env.dpr));
          const tileH = Math.max(1, Math.ceil(ch * env.dpr));
          const firstTileIdx = tier.sortedTiles[0]?.[0] ?? -1;
          const lastTileIdx = tier.sortedTiles.at(-1)?.[0] ?? -1;
          const tileKey = `${srcKey}|${tier.resolution}|${tier.sortedTiles.length}|${firstTileIdx}|${lastTileIdx}|${span.fromSeconds.toFixed(5)}|${span.toSeconds.toFixed(5)}|${tileW}x${tileH}|${span.sourceAt !== undefined ? clip.item.id : "l"}`;
          let cached = this.waveformTiles.get(tileKey);
          if (cached !== undefined) {
            this.waveformTiles.delete(tileKey);
            this.waveformTiles.set(tileKey, cached);
          } else {
            const tileCanvas = document.createElement("canvas");
            tileCanvas.width = tileW;
            tileCanvas.height = tileH;
            const tctx = tileCanvas.getContext("2d");
            if (tctx !== null) {
              const amplitudes = rasterizeWaveform(tier, span.fromSeconds, span.toSeconds, columns, span.sourceAt);
              const colToPx = tileW / columns;
              const physWaveH = waveHeight * env.dpr;
              tctx.fillStyle = theme.audioWave;
              tctx.beginPath();
              tctx.moveTo(0, tileH - amplitudes[0]! * physWaveH);
              for (let i = 0; i < columns; i += 1) {
                tctx.lineTo((i + 0.5) * colToPx, tileH - amplitudes[i]! * physWaveH);
              }
              tctx.lineTo(tileW, tileH - amplitudes[columns - 1]! * physWaveH);
              tctx.lineTo(tileW, tileH);
              tctx.lineTo(0, tileH);
              tctx.closePath();
              tctx.fill();
              if (this.waveformTiles.size >= maxCachedWaveformTiles) {
                const oldest = this.waveformTiles.keys().next().value;
                if (oldest !== undefined) this.waveformTiles.delete(oldest);
              }
              this.waveformTiles.set(tileKey, tileCanvas);
              cached = tileCanvas;
            }
          }
          if (cached !== undefined) {
            ctx.drawImage(cached, spanStartX, cy, span.widthPx, ch);
            return;
          }
        }

        const amplitudes = rasterizeWaveform(tier, span.fromSeconds, span.toSeconds, columns, span.sourceAt);
        const colToCss = span.widthPx / columns;
        ctx.save();
        ctx.fillStyle = theme.audioWave;
        ctx.beginPath();
        const firstY = amplitudes[0]! * waveHeight;
        const lastY = amplitudes[columns - 1]! * waveHeight;
        ctx.moveTo(spanStartX, baseline - firstY);
        for (let i = 0; i < columns; i += 1) {
          ctx.lineTo(spanStartX + (i + 0.5) * colToCss, baseline - amplitudes[i]! * waveHeight);
        }
        ctx.lineTo(spanStartX + span.widthPx, baseline - lastY);
        ctx.lineTo(spanStartX + span.widthPx, baseline);
        ctx.lineTo(spanStartX, baseline);
        ctx.closePath();
        ctx.fill();
        ctx.restore();
      };

      if (useTileCache) {
        // Partition visible audio range into fixed 512px clip-local tiles so horizontal/vertical scroll,
        // scrubbing, and playback reuse cached offscreen waveform tiles with 0 lineTo & 0 re-sampling.
        const firstTile = Math.floor(visibleLeftLocal / waveformTileWidthPx);
        const lastTile = Math.ceil(visibleRightLocal / waveformTileWidthPx) - 1;
        for (let t = firstTile; t <= lastTile; t += 1) {
          const tFrom = Math.max(0, t * waveformTileWidthPx);
          const tUntil = Math.min(clip.spanPx, (t + 1) * waveformTileWidthPx);
          if (tUntil <= tFrom) continue;
          const spans = computeWaveformSpans(sampler.clock, duration, env.pixelsPerSecond, tFrom, tUntil);
          for (const span of spans) renderSpan(span);
        }
      } else {
        const spans = computeWaveformSpans(sampler.clock, duration, env.pixelsPerSecond, fromPx, untilPx);
        for (const span of spans) renderSpan(span);
      }
    }
  }

  private drawLabelChips(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    startX: number,
    topY: number,
    maxWidth: number,
    title: string,
    duration: string,
    badges: readonly TimelineBadge[],
    isMediaOverlay: boolean,
  ): void {
    if (maxWidth <= 2) return;
    const bg = isMediaOverlay ? theme.chipMediaBg : theme.chipBarBg;
    const ink = theme.chipInk;
    const font = `500 10px ${theme.fontFamily}`;

    // Pre-compute chip widths from cached text metrics so we ONLY push ctx.clip() when chips actually overflow maxWidth.
    const titleChipW = title.length > 0 ? Math.ceil(this.measureText(ctx, title, font)) + chipPadX * 2 : 0;
    const durChipW = duration.length > 0 ? Math.ceil(this.measureText(ctx, duration, font)) + chipPadX * 2 : 0;
    let totalW = 0;
    if (badges.length > 0) totalW += badges.length * 16 + (badges.length - 1) * chipGap;
    if (titleChipW > 0) totalW += (totalW > 0 ? chipGap : 0) + titleChipW;
    if (durChipW > 0) totalW += (totalW > 0 ? chipGap : 0) + durChipW;
    if (totalW <= 0) return;

    const needsClip = totalW > maxWidth;
    if (needsClip) {
      ctx.save();
      ctx.beginPath();
      ctx.rect(startX, topY - 1, maxWidth, chipHeight + 2);
      ctx.clip();
    }

    let cursorX = startX;
    let fontReady = false;
    const ensureTextState = () => {
      if (fontReady) return;
      ctx.font = font;
      ctx.textBaseline = "middle";
      ctx.textAlign = "left";
      fontReady = true;
    };

    // 1. Badge chips (16x14)
    for (const badge of badges) {
      if (cursorX >= startX + maxWidth) break;
      traceRoundedRect(ctx, cursorX, topY, 16, chipHeight, chipRadius);
      ctx.fillStyle = bg;
      ctx.fill();
      drawBadgeIcon(ctx, badge, cursorX + 8, topY + chipHeight / 2, ink);
      cursorX += 16 + chipGap;
    }

    // 2. Title chip
    if (cursorX < startX + maxWidth && titleChipW > 0) {
      traceRoundedRect(ctx, cursorX, topY, titleChipW, chipHeight, chipRadius);
      ctx.fillStyle = bg;
      ctx.fill();
      ensureTextState();
      ctx.fillStyle = ink;
      ctx.fillText(title, cursorX + chipPadX, topY + chipHeight / 2 + 0.5);
      cursorX += titleChipW + chipGap;
    }

    // 3. Duration chip
    if (cursorX < startX + maxWidth && durChipW > 0) {
      traceRoundedRect(ctx, cursorX, topY, durChipW, chipHeight, chipRadius);
      ctx.fillStyle = bg;
      ctx.fill();
      ensureTextState();
      ctx.fillStyle = ink;
      ctx.fillText(duration, cursorX + chipPadX, topY + chipHeight / 2 + 0.5);
    }

    if (needsClip) {
      ctx.restore();
    }
  }

  private drawTransition(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    tr: TimelineLayoutTransition,
    toCanvasX: (x: number) => number,
    toCanvasY: (y: number) => number,
    hoveredHit: TimelineHitTarget | undefined,
    nowMs: number,
    reducedMotion: boolean,
  ): void {
    const x = toCanvasX(tr.rect.left);
    const y = toCanvasY(tr.rect.top);
    const w = tr.rect.width;
    const h = tr.rect.height;

    if (w > 0 && h > 0) {
      ctx.save();
      traceRoundedRect(ctx, x, y, w, h, 3);
      ctx.fillStyle = "rgba(255, 255, 255, 0.18)";
      ctx.fill();
      ctx.clip();

      // Hold stripes
      const stripes = this.ensureHoldStripePattern(ctx);
      if (stripes !== null) {
        if (tr.leftHoldPx > 0) {
          ctx.fillStyle = stripes;
          ctx.fillRect(x, y, Math.min(w, tr.leftHoldPx), h);
        }
        if (tr.rightHoldPx > 0) {
          ctx.fillStyle = stripes;
          const rw = Math.min(w, tr.rightHoldPx);
          ctx.fillRect(x + w - rw, y, rw, h);
        }
      }

      if (tr.dropTarget) {
        ctx.fillStyle = theme.dropFill;
        ctx.fillRect(x, y, w, h);
      }

      // Center divider when width >= 8
      if (w >= 8) {
        const midX = x + w / 2;
        ctx.fillStyle = "rgba(0, 0, 0, 0.24)";
        ctx.fillRect(midX - 1.5, y, 3, h);
        ctx.fillStyle = "rgba(255, 255, 255, 0.80)";
        ctx.fillRect(midX - 0.5, y, 1, h);
      }

      // Transition label chips (same media chip style, top + 4px, left + 5px)
      this.drawLabelChips(ctx, theme, x + 5, y + 4, Math.max(0, w - 6), tr.title, tr.durationLabel, [], true);

      ctx.restore();

      // Transition border
      ctx.save();
      const borderW = tr.selected ? 1.5 : 1;
      traceRoundedRect(ctx, x + borderW / 2, y + borderW / 2, Math.max(0, w - borderW), Math.max(0, h - borderW), 3 - borderW / 2);
      ctx.strokeStyle = tr.selected ? theme.clipSelection : "rgba(255, 255, 255, 0.50)";
      ctx.lineWidth = borderW;
      ctx.stroke();
      ctx.restore();
    }

    // Roll handle
    if (tr.rollHandle !== undefined) {
      const r = tr.rollHandle.rect;
      const hovered = hoveredHit?.kind === "roll-handle" && hoveredHit.transitionId === tr.id && !tr.rollHandle.blocked;
      const hoverProgress = this.tween(`hov:roll:${tr.id}`, hovered ? 1 : 0, 120, nowMs, reducedMotion);
      this.drawTrimPill(ctx, theme, toCanvasX(r.left), toCanvasY(r.top), r.width, r.height, "center", hoverProgress);
    }

    // Transition trim handles
    if (tr.trimHandles !== undefined) {
      const s = tr.trimHandles.startRect;
      const e = tr.trimHandles.endRect;
      const sHov = hoveredHit?.kind === "transition-trim" && hoveredHit.transitionId === tr.id && hoveredHit.edge === "start" && !tr.trimHandles.blocked;
      const eHov = hoveredHit?.kind === "transition-trim" && hoveredHit.transitionId === tr.id && hoveredHit.edge === "end" && !tr.trimHandles.blocked;
      const sProgress = this.tween(`hov:trtrim:${tr.id}:start`, sHov ? 1 : 0, 120, nowMs, reducedMotion);
      const eProgress = this.tween(`hov:trtrim:${tr.id}:end`, eHov ? 1 : 0, 120, nowMs, reducedMotion);
      this.drawTrimPill(ctx, theme, toCanvasX(s.left), toCanvasY(s.top), s.width, s.height, "start", sProgress);
      this.drawTrimPill(ctx, theme, toCanvasX(e.left), toCanvasY(e.top), e.width, e.height, "end", eProgress);
    }
  }

  private drawTrimPill(
    ctx: CanvasRenderingContext2D,
    theme: TimelineCanvasTheme,
    x: number,
    y: number,
    w: number,
    h: number,
    align: "start" | "end" | "center",
    hoverProgress: number,
  ): void {
    const p = Math.max(0, Math.min(1, hoverProgress));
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
}

export function hitTooltipLabel(layout: TimelineLayout, hit: TimelineHitTarget | undefined, labels: {
  readonly rollEdit: string;
  readonly resizeSymmetrically: string;
}): string | undefined {
  if (hit === undefined) return undefined;
  switch (hit.kind) {
    case "clip": {
      const clip = layout.clipById.get(hit.itemId);
      return clip?.role === "audio" ? clip.title : undefined;
    }
    case "transition":
      return layout.transitionById.get(hit.transitionId)?.label;
    case "roll-handle":
      return labels.rollEdit;
    case "transition-trim":
      return labels.resizeSymmetrically;
    default:
      return undefined;
  }
}

export { mediaPreviewSampleRate, waveformPeaksPerBlock };
