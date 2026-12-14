/**
 * Environment-agnostic contact-sheet layout geometry and deterministic 5x7 crisp monospace
 * bitmap font renderer for timestamp/frame badges across Dedicated Workers and Node hosts.
 */

export type StillFrameMetadataLike = {
  readonly frame: number;
  readonly seconds: number;
};

export type ContactSheetGeometry = {
  readonly columns: number;
  readonly rows: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly labels: boolean;
  readonly outerPad: number;
  readonly gap: number;
  readonly border: number;
  readonly labelBarHeight: number;
  readonly fontScale: number;
  readonly tileWidth: number;
  readonly tileHeight: number;
  readonly sheetWidth: number;
  readonly sheetHeight: number;
};

const GLYPHS_5X7: Readonly<Record<string, readonly string[]>> = {
  " ": ["00000", "00000", "00000", "00000", "00000", "00000", "00000"],
  "0": ["01110", "10001", "10011", "10101", "11001", "10001", "01110"],
  "1": ["00100", "01100", "00100", "00100", "00100", "00100", "01110"],
  "2": ["01110", "10001", "00001", "00110", "01000", "10000", "11111"],
  "3": ["11110", "00001", "00001", "01110", "00001", "00001", "11110"],
  "4": ["00010", "00110", "01010", "10010", "11111", "00010", "00010"],
  "5": ["11111", "10000", "11110", "00001", "00001", "10001", "01110"],
  "6": ["00110", "01000", "10000", "11110", "10001", "10001", "01110"],
  "7": ["11111", "00001", "00010", "00100", "01000", "01000", "01000"],
  "8": ["01110", "10001", "10001", "01110", "10001", "10001", "01110"],
  "9": ["01110", "10001", "10001", "01111", "00001", "00010", "01100"],
  ":": ["00000", "00100", "00100", "00000", "00100", "00100", "00000"],
  ".": ["00000", "00000", "00000", "00000", "00000", "01100", "01100"],
  "-": ["00000", "00000", "00000", "11111", "00000", "00000", "00000"],
  "/": ["00001", "00010", "00010", "00100", "01000", "01000", "10000"],
  "#": ["01010", "01010", "11111", "01010", "11111", "01010", "01010"],
  "(": ["00010", "00100", "01000", "01000", "01000", "00100", "00010"],
  ")": ["01000", "00100", "00010", "00010", "00010", "00100", "01000"],
  "|": ["00100", "00100", "00100", "00100", "00100", "00100", "00100"],
  f: ["00110", "01000", "11100", "01000", "01000", "01000", "01000"],
  s: ["00000", "00000", "01111", "10000", "01110", "00001", "11110"],
  p: ["00000", "00000", "11110", "10001", "11110", "10000", "10000"],
  A: ["01110", "10001", "10001", "11111", "10001", "10001", "10001"],
  B: ["11110", "10001", "10001", "11110", "10001", "10001", "11110"],
  C: ["01110", "10001", "10000", "10000", "10000", "10001", "01110"],
  D: ["11100", "10010", "10001", "10001", "10001", "10010", "11100"],
  E: ["11111", "10000", "10000", "11110", "10000", "10000", "11111"],
  F: ["11111", "10000", "10000", "11110", "10000", "10000", "10000"],
  G: ["01110", "10001", "10000", "10111", "10001", "10001", "01110"],
  H: ["10001", "10001", "10001", "11111", "10001", "10001", "10001"],
  I: ["01110", "00100", "00100", "00100", "00100", "00100", "01110"],
  J: ["00111", "00010", "00010", "00010", "10010", "10010", "01100"],
  K: ["10001", "10010", "10100", "11000", "10100", "10010", "10001"],
  L: ["10000", "10000", "10000", "10000", "10000", "10000", "11111"],
  M: ["10001", "11011", "10101", "10101", "10001", "10001", "10001"],
  N: ["10001", "11001", "10101", "10011", "10001", "10001", "10001"],
  O: ["01110", "10001", "10001", "10001", "10001", "10001", "01110"],
  P: ["11110", "10001", "10001", "11110", "10000", "10000", "10000"],
  Q: ["01110", "10001", "10001", "10001", "10101", "10010", "01101"],
  R: ["11110", "10001", "10001", "11110", "10100", "10010", "10001"],
  S: ["01111", "10000", "10000", "01110", "00001", "00001", "11110"],
  T: ["11111", "00100", "00100", "00100", "00100", "00100", "00100"],
  U: ["10001", "10001", "10001", "10001", "10001", "10001", "01110"],
  V: ["10001", "10001", "10001", "10001", "10001", "01010", "00100"],
  W: ["10001", "10001", "10001", "10101", "10101", "11011", "10001"],
  X: ["10001", "10001", "01010", "00100", "01010", "10001", "10001"],
  Y: ["10001", "10001", "01010", "00100", "00100", "00100", "00100"],
  Z: ["11111", "00001", "00010", "00100", "01000", "10000", "11111"],
};

type RgbaColor = readonly [number, number, number, number];

const SHEET_BG_OPAQUE: RgbaColor = [14, 16, 21, 255];
const SHEET_BG_TRANSPARENT: RgbaColor = [0, 0, 0, 0];
const CELL_BORDER: RgbaColor = [46, 52, 64, 255];
const LABEL_BG: RgbaColor = [24, 27, 34, 255];
const LABEL_FG: RgbaColor = [234, 239, 248, 255];
const LABEL_MUTED: RgbaColor = [150, 161, 180, 255];

export function formatStillTimestamp(seconds: number): string {
  const safe = Math.max(0, Number.isFinite(seconds) ? seconds : 0);
  const totalCentis = Math.round(safe * 100);
  const centis = totalCentis % 100;
  const totalSeconds = Math.floor(totalCentis / 100);
  const secs = totalSeconds % 60;
  const totalMinutes = Math.floor(totalSeconds / 60);
  const mins = totalMinutes % 60;
  const hours = Math.floor(totalMinutes / 60);
  const base = `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}.${String(centis).padStart(2, "0")}`;
  return hours > 0 ? `${hours}:${base}` : base;
}

export function computeContactSheetGeometry(input: {
  readonly columns: number;
  readonly rows: number;
  readonly cellWidth: number;
  readonly cellHeight: number;
  readonly labels: boolean;
}): ContactSheetGeometry {
  const outerPad = 8;
  const gap = 8;
  const border = 1;
  const fontScale = input.cellWidth >= 220 ? 2 : 1;
  const labelBarHeight = input.labels ? (fontScale === 2 ? 24 : 15) : 0;
  const tileWidth = input.cellWidth + border * 2;
  const tileHeight = input.cellHeight + labelBarHeight + border * 2;
  const rawWidth = outerPad * 2 + input.columns * tileWidth + Math.max(0, input.columns - 1) * gap;
  const rawHeight = outerPad * 2 + input.rows * tileHeight + Math.max(0, input.rows - 1) * gap;
  const sheetWidth = rawWidth % 2 === 0 ? rawWidth : rawWidth + 1;
  const sheetHeight = rawHeight % 2 === 0 ? rawHeight : rawHeight + 1;
  return {
    columns: input.columns,
    rows: input.rows,
    cellWidth: input.cellWidth,
    cellHeight: input.cellHeight,
    labels: input.labels,
    outerPad,
    gap,
    border,
    labelBarHeight,
    fontScale,
    tileWidth,
    tileHeight,
    sheetWidth,
    sheetHeight,
  };
}

function fillRect(
  buf: Uint8ClampedArray,
  strideWidth: number,
  strideHeight: number,
  x: number,
  y: number,
  w: number,
  h: number,
  color: RgbaColor,
): void {
  const [r, g, b, a] = color;
  const maxX = Math.min(strideWidth, x + w);
  const startX = Math.max(0, x);
  const maxY = Math.min(strideHeight, y + h);
  const startY = Math.max(0, y);
  if (startX >= maxX || startY >= maxY) return;
  for (let row = startY; row < maxY; row += 1) {
    let off = (row * strideWidth + startX) * 4;
    for (let col = startX; col < maxX; col += 1, off += 4) {
      buf[off] = r;
      buf[off + 1] = g;
      buf[off + 2] = b;
      buf[off + 3] = a;
    }
  }
}

function drawBitmapText(
  buf: Uint8ClampedArray,
  strideWidth: number,
  strideHeight: number,
  x: number,
  y: number,
  text: string,
  scale: number,
  color: RgbaColor,
  maxRightX: number,
): number {
  const [r, g, b, a] = color;
  const charAdvance = 6 * scale;
  let cursorX = x;
  for (const ch of text) {
    if (cursorX + 5 * scale > maxRightX) break;
    const glyph = GLYPHS_5X7[ch] ?? GLYPHS_5X7[ch.toUpperCase()] ?? GLYPHS_5X7[" "]!;
    for (let gy = 0; gy < 7; gy += 1) {
      const rowBits = glyph[gy]!;
      for (let gx = 0; gx < 5; gx += 1) {
        if (rowBits[gx] !== "1") continue;
        for (let sy = 0; sy < scale; sy += 1) {
          const py = y + gy * scale + sy;
          if (py < 0 || py >= strideHeight) continue;
          for (let sx = 0; sx < scale; sx += 1) {
            const px = cursorX + gx * scale + sx;
            if (px < 0 || px >= strideWidth) continue;
            const off = (py * strideWidth + px) * 4;
            buf[off] = r;
            buf[off + 1] = g;
            buf[off + 2] = b;
            buf[off + 3] = a;
          }
        }
      }
    }
    cursorX += charAdvance;
  }
  return cursorX;
}

/**
 * Reusable pure-typed-array RGBA contact-sheet page composer usable inside Dedicated Web Workers
 * without Node Buffer or DOM dependencies.
 */
export class ContactSheetPageBuffer {
  readonly geometry: ContactSheetGeometry;
  readonly pixels: Uint8ClampedArray<ArrayBuffer>;
  readonly #clearRow: Uint8ClampedArray<ArrayBuffer>;

  constructor(geometry: ContactSheetGeometry, alpha: "opaque" | "straight") {
    this.geometry = geometry;
    this.pixels = new Uint8ClampedArray(new ArrayBuffer(geometry.sheetWidth * geometry.sheetHeight * 4));
    const bg = alpha === "straight" ? SHEET_BG_TRANSPARENT : SHEET_BG_OPAQUE;
    this.#clearRow = new Uint8ClampedArray(new ArrayBuffer(geometry.sheetWidth * 4));
    for (let i = 0; i < geometry.sheetWidth; i += 1) {
      const off = i * 4;
      this.#clearRow[off] = bg[0];
      this.#clearRow[off + 1] = bg[1];
      this.#clearRow[off + 2] = bg[2];
      this.#clearRow[off + 3] = bg[3];
    }
    this.reset();
  }

  reset(): void {
    const rowBytes = this.geometry.sheetWidth * 4;
    for (let y = 0; y < this.geometry.sheetHeight; y += 1) {
      this.pixels.set(this.#clearRow, y * rowBytes);
    }
  }

  placeFrame(slotInPage: number, rgbaFrame: Uint8Array, meta?: StillFrameMetadataLike): void {
    const g = this.geometry;
    const col = slotInPage % g.columns;
    const row = Math.floor(slotInPage / g.columns);
    const tileX = g.outerPad + col * (g.tileWidth + g.gap);
    const tileY = g.outerPad + row * (g.tileHeight + g.gap);

    fillRect(this.pixels, g.sheetWidth, g.sheetHeight, tileX, tileY, g.tileWidth, g.border, CELL_BORDER);
    fillRect(this.pixels, g.sheetWidth, g.sheetHeight, tileX, tileY + g.tileHeight - g.border, g.tileWidth, g.border, CELL_BORDER);
    fillRect(this.pixels, g.sheetWidth, g.sheetHeight, tileX, tileY, g.border, g.tileHeight, CELL_BORDER);
    fillRect(this.pixels, g.sheetWidth, g.sheetHeight, tileX + g.tileWidth - g.border, tileY, g.border, g.tileHeight, CELL_BORDER);

    const frameX = tileX + g.border;
    const frameY = tileY + g.border;
    const srcRowBytes = g.cellWidth * 4;
    const dstStrideBytes = g.sheetWidth * 4;
    for (let y = 0; y < g.cellHeight; y += 1) {
      const srcOffset = y * srcRowBytes;
      const dstOffset = (frameY + y) * dstStrideBytes + frameX * 4;
      this.pixels.set(rgbaFrame.subarray(srcOffset, srcOffset + srcRowBytes), dstOffset);
    }

    if (!g.labels) return;

    const barY = frameY + g.cellHeight;
    fillRect(this.pixels, g.sheetWidth, g.sheetHeight, frameX, barY, g.cellWidth, g.labelBarHeight, LABEL_BG);

    if (meta === undefined) return;
    const scale = g.fontScale;
    const textHeight = 7 * scale;
    const textY = barY + Math.max(1, Math.floor((g.labelBarHeight - textHeight) / 2));
    const padX = scale === 2 ? 8 : 4;
    const timeText = formatStillTimestamp(meta.seconds);
    const frameText = `f:${meta.frame}`;
    const frameTextWidth = frameText.length * 6 * scale - scale;
    const timeTextWidth = timeText.length * 6 * scale - scale;
    const availWidth = g.cellWidth - padX * 2;

    if (timeTextWidth + frameTextWidth + 8 * scale <= availWidth) {
      drawBitmapText(this.pixels, g.sheetWidth, g.sheetHeight, frameX + padX, textY, timeText, scale, LABEL_FG, frameX + g.cellWidth - padX);
      drawBitmapText(
        this.pixels,
        g.sheetWidth,
        g.sheetHeight,
        frameX + g.cellWidth - padX - frameTextWidth,
        textY,
        frameText,
        scale,
        LABEL_MUTED,
        frameX + g.cellWidth - padX + scale,
      );
    } else if (timeTextWidth <= availWidth) {
      drawBitmapText(this.pixels, g.sheetWidth, g.sheetHeight, frameX + padX, textY, timeText, scale, LABEL_FG, frameX + g.cellWidth - padX);
    } else {
      const tinyY = barY + Math.max(1, Math.floor((g.labelBarHeight - 7) / 2));
      drawBitmapText(this.pixels, g.sheetWidth, g.sheetHeight, frameX + 3, tinyY, `${timeText} ${frameText}`, 1, LABEL_FG, frameX + g.cellWidth - 3);
    }
  }
}
