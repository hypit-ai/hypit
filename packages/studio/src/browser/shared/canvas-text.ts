/**
 * Shared single-line Canvas 2D optical vertical centering.
 *
 * Canvas `textBaseline = "middle"` aligns differently across engines (Blink/WebKit anchor
 * near `x-height / 2` while Gecko anchors near the em-box midpoint), pushing uppercase,
 * tabular digits, and CJK glyphs visually high inside compact chips and pills.
 *
 * Measuring flat-edged `"H"` against the cross-engine `"alphabetic"` baseline gives the
 * Canvas equivalent of CSS `text-box: trim-both cap alphabetic`, keeping sibling chips on
 * one shared baseline while matching DOM `Hanken Grotesk` chips pixel-for-pixel.
 */

const capBaselineOffsetCache = new Map<string, number>();
let fontListenerAttached = false;

function ensureFontLoadListener(): void {
  if (fontListenerAttached) return;
  fontListenerAttached = true;
  if (typeof document !== "undefined" && document.fonts) {
    document.fonts.addEventListener("loadingdone", clearCanvasTextMetricsCache);
  }
}

export function clearCanvasTextMetricsCache(): void {
  capBaselineOffsetCache.clear();
}

/**
 * Returns the vertical offset (in CSS px, downward from `centerY`) to place an
 * `"alphabetic"` baseline so cap-height, tabular digits, and CJK glyphs sit optically
 * centered at `centerY`.
 */
export function measureCapBaselineOffset(
  ctx: CanvasRenderingContext2D,
  font: string,
  fallbackFontPx: number,
): number {
  ensureFontLoadListener();
  const cached = capBaselineOffsetCache.get(font);
  if (cached !== undefined) return cached;

  const prevFont = ctx.font;
  const prevBaseline = ctx.textBaseline;
  if (prevFont !== font) ctx.font = font;
  if (prevBaseline !== "alphabetic") ctx.textBaseline = "alphabetic";

  const metrics = ctx.measureText("H");
  const ascent = metrics.actualBoundingBoxAscent;
  const descent = metrics.actualBoundingBoxDescent;
  const offset = Number.isFinite(ascent) && ascent > 0
    ? (ascent - (Number.isFinite(descent) ? descent : 0)) / 2
    : fallbackFontPx * 0.35;

  if (prevFont !== font) ctx.font = prevFont;
  if (prevBaseline !== "alphabetic") ctx.textBaseline = prevBaseline;

  if (capBaselineOffsetCache.size > 128) capBaselineOffsetCache.clear();
  capBaselineOffsetCache.set(font, offset);
  return offset;
}
