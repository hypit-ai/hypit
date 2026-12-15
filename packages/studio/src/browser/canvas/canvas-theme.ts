/**
 * Resolved CSS design tokens for the Single-Canvas 2D renderer.
 * Symmetric with `nle/timeline-theme.ts` and invalidated via `usePreviewThemeRevision()`.
 */
export type CanvasTheme = {
  readonly bg: string;
  readonly cardBg: string;
  readonly surface: string;
  readonly hover: string;
  readonly borderFaint: string;
  readonly borderStrong: string;
  readonly text: string;
  readonly textSecondary: string;
  readonly muted: string;
  readonly accent: string;
  readonly accentHigh: string;
  readonly accentLow: string;
  readonly accentSoft: string;
  readonly accentGlow: string;
  readonly dot: string;
  readonly nodeFrameHover: string;
  readonly nodeFrameSelected: string;
  readonly danger: string;
  readonly fontSans: string;
};

export function readCanvasTheme(host: Element): CanvasTheme {
  const s = getComputedStyle(host);
  const v = (name: string, fallback: string) => s.getPropertyValue(name).trim() || fallback;
  return {
    bg: v("--bg", "#edeceb"),
    cardBg: v("--card-bg", "#e4e3e1"),
    surface: v("--surface", "#f8f8f7"),
    hover: v("--hover", "rgba(0,0,0,0.06)"),
    borderFaint: v("--border-faint", "rgba(0,0,0,0.08)"),
    borderStrong: v("--border-strong", "rgba(0,0,0,0.18)"),
    text: v("--text", "#18181b"),
    textSecondary: v("--text-secondary", "#52525b"),
    muted: v("--muted", "#71717a"),
    accent: v("--accent", "#e83f5f"),
    accentHigh: v("--accent-high", "#e83f5f"),
    accentLow: v("--accent-low", "rgba(232,63,95,0.45)"),
    accentSoft: v("--accent-soft", "rgba(232,63,95,0.16)"),
    accentGlow: v("--accent-glow", "rgba(232,63,95,0.45)"),
    dot: v("--canvas-dot", "rgba(0,0,0,0.22)"),
    nodeFrameHover: v("--node-frame-hover", "rgba(0,0,0,0.34)"),
    nodeFrameSelected: v("--node-frame-selected", "#18181b"),
    danger: v("--error", v("--danger", "#dc2626")),
    fontSans: v("--font-sans", '"Hanken Grotesk Variable", system-ui, -apple-system, sans-serif'),
  };
}
