export type CaptionStylePresetName = "cleanOutline" | "pillBar" | "wordPop" | "karaokeWipe";

const baseFonts = ["system-ui", "sans-serif"] as const;
const defaultMotionRate = { numerator: 30, denominator: 1 } as const;

/**
 * Production-ready baseline caption styles shared by TSX/Agent authoring and the Studio catalog.
 */
export const captionStylePresets: Readonly<Record<CaptionStylePresetName, Readonly<Record<string, unknown>>>> = {
  /** Crisp white bold subtitles with clean dark stroke and subtle drop shadow. */
  cleanOutline: {
    motionRate: defaultMotionRate,
    typography: { fonts: [...baseFonts], fontSizePx: 58, fontWeight: 800, lineHeight: 1.15, letterSpacingPx: 0 },
    textAlign: "center",
    color: "#ffffff",
    outlineColor: "#0a0d14",
    outlineWidth: 3.2,
    shadowColor: "#000000b8",
    shadowBlur: 8,
    shadowOffsetX: 0,
    shadowOffsetY: 3,
  },
  /** Dark semi-transparent rounded pill bar behind each line for busy footage and podcasts. */
  pillBar: {
    motionRate: defaultMotionRate,
    typography: { fonts: [...baseFonts], fontSizePx: 54, fontWeight: 700, lineHeight: 1.25, letterSpacingPx: 0 },
    textAlign: "center",
    color: "#ffffff",
    cueBox: {
      continuity: "joined",
      background: "#0f172ad9",
      borderColor: "#ffffff1f",
      borderWidth: 1,
      borderRadius: 12,
      paddingX: 18,
      paddingY: 7,
    },
  },
  /** Short-form talking-head active word pill with crisp pop emphasis. */
  wordPop: {
    motionRate: defaultMotionRate,
    typography: { fonts: [...baseFonts], fontSizePx: 58, fontWeight: 900, lineHeight: 1.2, letterSpacingPx: 0 },
    textAlign: "center",
    color: "#ffffff",
    outlineColor: "#090a0f",
    outlineWidth: 3,
    shadowColor: "#000000b8",
    shadowBlur: 7,
    shadowOffsetX: 0,
    shadowOffsetY: 3,
    karaoke: { mode: "current", transition: "step", activeColor: "#0b0f19" },
    activePaint: {
      color: "#0b0f19",
      outlineColor: "#00000000",
      outlineWidth: 0,
    },
    activeBox: {
      mode: "current",
      continuity: "isolated",
      background: "#ffd54a",
      borderRadius: 10,
      paddingX: 10,
      paddingY: 4,
      transitionFrames: 2,
    },
    activeResponse: { kind: "pop", frames: 4, scale: 1.06 },
  },
  /** Smooth left-to-right karaoke color wipe trail for narration and lyric emphasis. */
  karaokeWipe: {
    motionRate: defaultMotionRate,
    typography: { fonts: [...baseFonts], fontSizePx: 56, fontWeight: 800, lineHeight: 1.18, letterSpacingPx: 0 },
    textAlign: "center",
    color: "#e2e8f0",
    outlineColor: "#090d16",
    outlineWidth: 2.8,
    shadowColor: "#000000a8",
    shadowBlur: 6,
    shadowOffsetX: 0,
    shadowOffsetY: 2,
    karaoke: { mode: "trail", transition: "wipe", activeColor: "#38bdf8" },
    activePaint: {
      color: "#38bdf8",
      outlineColor: "#090d16",
      outlineWidth: 2.8,
    },
  },
};
