import type { NleTimelineAppearance } from "@hypit/nle";
import type { NleStudioRenderSegmentStatus } from "@hypit/nle/session/protocol";

export type TimelineCanvasTheme = {
  readonly surface: string;
  readonly band: string;
  readonly border: string;
  readonly borderFaint: string;
  readonly muted: string;
  readonly pink: string;
  readonly lineWash: string;
  readonly line: string;
  readonly frameWash: string;
  readonly tick: string;
  readonly tickMinor: string;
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
  readonly cameraBar: string;
  readonly rigBar: string;
  readonly bracketWash: string;
  readonly cutFill: string;
  readonly cutAudioFill: string;
  readonly cutStripe: string;
  readonly cutCurve: string;
  readonly cutCurveSelected: string;
  readonly cutCenter: string;
  readonly cutBorder: string;
  readonly segmentStatus: Readonly<Record<Exclude<NleStudioRenderSegmentStatus, "light">, string>>;
  readonly clipBg: Readonly<Record<NleTimelineAppearance, string>>;
  readonly fontFamily: string;
};

export function readTimelineCanvasTheme(scroller: HTMLElement): TimelineCanvasTheme {
  const cs = getComputedStyle(scroller);
  const c = (name: string) => cs.getPropertyValue(name).trim();
  const mediaBg = c("--nle-media-bg");
  return {
    surface: c("--surface"),
    band: c("--nle-band"),
    border: c("--border"),
    borderFaint: c("--border-faint"),
    muted: c("--muted"),
    pink: c("--pink"),
    lineWash: c("--nle-line-wash"),
    line: c("--nle-line"),
    frameWash: c("--nle-frame-wash"),
    tick: c("--nle-tick"),
    tickMinor: c("--nle-tick-minor"),
    stampBg: c("--nle-stamp-bg"),
    dropFill: c("--nle-drop-fill"),
    trackDropFill: c("--nle-track-drop-fill"),
    clipSelection: c("--nle-clip-selection"),
    trimFill: c("--nle-trim-fill"),
    trimRing: c("--nle-trim-ring"),
    trimShadow: c("--nle-trim-shadow"),
    chipInk: c("--nle-chip-ink"),
    chipMediaBg: c("--nle-chip-media-bg"),
    chipBarBg: c("--nle-chip-bar-bg"),
    audioWave: c("--nle-audio-wave"),
    cameraBar: c("--nle-camera-bar"),
    rigBar: c("--nle-rig-bar"),
    bracketWash: c("--nle-bracket-wash"),
    cutFill: c("--nle-cut-fill"),
    cutAudioFill: c("--nle-cut-audio-fill"),
    cutStripe: c("--nle-cut-stripe"),
    cutCurve: c("--nle-cut-curve"),
    cutCurveSelected: c("--nle-cut-curve-selected"),
    cutCenter: c("--nle-cut-center"),
    cutBorder: c("--nle-cut-border"),
    segmentStatus: {
      clean: c("--nle-seg-clean"),
      rendering: c("--nle-seg-rendering"),
      queued: c("--nle-seg-queued"),
      dirty: c("--nle-seg-queued"),
      failed: c("--nle-seg-failed"),
    },
    clipBg: {
      card: mediaBg,
      text: c("--nle-text-bar"),
      stamp: c("--nle-stamp-bar"),
      bar: c("--nle-plain-bar"),
    },
    fontFamily: cs.fontFamily || '"Hanken Grotesk Variable", -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif',
  };
}
