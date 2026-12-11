import { useEffect, useRef } from "react";

/**
 * A video that dissolves into a dithered pixel mosaic when hovered.
 *
 * The frame is sampled into a grid of BLOCK-sized cells. Each cell picks a
 * colour from a 4x4 Bayer threshold: bright cells take the accent, dark cells
 * drop to near-black, and the cells within one band of the wavefront take a
 * near-white highlight. The wavefront is a radius growing from the pointer.
 */

const BLOCK = 7;
/* The resting ring is drawn on a finer grid so it reads as a stippled edge. */
const HALO_BLOCK = 2.5;
const IN_MS = 320;
/* After the wave fills the card the mosaic retreats and gathers outside it,
   as a dithered halo that hugs the rounded corners. */
const SETTLE_MS = 560;
const OUT_MS = 320;
const FRAME_MS = 33;
/* The resting ring lives inside the card: a stippled band hugging the border. */
const SPREAD = 2;
const HALO = 11;
const DEFAULT_RADIUS = 6;

const BAYER4 = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5];
/* Five output colours: four dither levels plus the wavefront highlight. */
const PALETTE = ["#141416", "#4a1b2c", "#de3b67", "#f6a6bb"];
const FRONT = "#f6f0ee";
/* Halo dots borrow the card's pink in four tones so the ring speckles. */
const HALO_TONES = ["#fff1f5", "#f7a8bd", "#de3b67", "#8f1a3a"];

function noise(x: number, y: number): number {
  let h = x * 374761393 + y * 668265263;
  h = (h ^ (h >> 13)) * 1274126177;
  return ((h ^ (h >> 16)) >>> 0) / 4294967295;
}

/** Signed distance to a rounded rectangle whose top-left corner is (0, 0). */
function roundRectDistance(
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
): number {
  const qx = Math.abs(x - w / 2) - (w / 2 - radius);
  const qy = Math.abs(y - h / 2) - (h / 2 - radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
}

export type DitherVideoProps = {
  readonly src: string;
  readonly poster?: string;
  /* Corner radius of the resting ring, in px. Match the container's own radius. */
  readonly radius?: number;
};

export function DitherVideo(props: DitherVideoProps) {
  const frameRef = useRef<HTMLDivElement | null>(null);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const frame = frameRef.current;
    const video = videoRef.current;
    const canvas = canvasRef.current;
    if (!frame || !video || !canvas) return;
    if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    const scratch = document.createElement("canvas");
    const sctx = scratch.getContext("2d", { willReadFrequently: true });
    if (!sctx) return;

    let raf = 0;
    let running = false;
    let phase: "idle" | "in" | "settle" | "rest" | "out" = "idle";
    let startedAt = 0;
    let progress = 0;
    let settle = 0;
    let halo = 0;
    let fade = 1;
    let last = 0;
    let originX = 0;
    let originY = 0;
    let maxDistance = 1;
    let width = 1;
    let height = 1;
    const cardRadius = props.radius ?? DEFAULT_RADIUS;

    const stageWidth = () => width + SPREAD * 2;
    const stageHeight = () => height + SPREAD * 2;

    const layout = () => {
      const rect = frame.getBoundingClientRect();
      width = Math.max(1, rect.width);
      height = Math.max(1, rect.height);
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = Math.round(stageWidth() * dpr);
      canvas.height = Math.round(stageHeight() * dpr);
      canvas.style.left = `${-SPREAD}px`;
      canvas.style.top = `${-SPREAD}px`;
      canvas.style.width = `${stageWidth()}px`;
      canvas.style.height = `${stageHeight()}px`;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      scratch.width = Math.max(1, Math.ceil(width / BLOCK));
      scratch.height = Math.max(1, Math.ceil(height / BLOCK));
      maxDistance = Math.hypot(
        Math.max(originX, width - originX),
        Math.max(originY, height - originY),
      ) * 1.06;
    };

    const clear = () => {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.restore();
    };

    const draw = () => {
      if (video.readyState < 2) return;
      sctx.drawImage(video, 0, 0, scratch.width, scratch.height);
      const pixels = sctx.getImageData(0, 0, scratch.width, scratch.height).data;
      clear();

      const radius = progress * maxDistance;
      const haloWidth = HALO * halo;
      if (radius < 1 && haloWidth < 1) return;

      const band = maxDistance * 0.16 * (1 - progress);
      /* Retreating from the middle: at settle=1 the card itself is clear. */
      const interiorLimit = (1 - settle) * maxDistance;
      const buckets: number[][] = [[], [], [], [], []];

      /* Interior pass: the wave mosaic, coarse cells over the card. */
      let row = 0;
      for (let gy = 0; gy < height; gy += BLOCK, row += 1) {
        let col = 0;
        for (let gx = 0; gx < width; gx += BLOCK, col += 1) {
          const sx = gx + BLOCK / 2;
          const sy = gy + BLOCK / 2;
          if (roundRectDistance(sx, sy, width, height, cardRadius) > -1) continue;
          const edge = Math.min(sx, width - sx, sy, height - sy);
          if (edge > interiorLimit) continue;
          const distance =
            Math.hypot(sx - originX, sy - originY) + (noise(col, row) - 0.5) * BLOCK * 1.7;
          if (distance > radius) continue;

          const threshold = (BAYER4[(row & 3) * 4 + (col & 3)]! + 0.5) / 16;
          const bx = Math.min(scratch.width - 1, Math.max(0, Math.floor(sx / BLOCK)));
          const by = Math.min(scratch.height - 1, Math.max(0, Math.floor(sy / BLOCK)));
          const index = (by * scratch.width + bx) * 4;
          const luma =
            (0.299 * pixels[index]! + 0.587 * pixels[index + 1]! + 0.114 * pixels[index + 2]!) / 255;
          /* Ordered dither: nudge the sampled luma by the threshold, then quantise. */
          const value = Math.min(0.999, Math.max(0, luma + (threshold - 0.5) * 0.34));
          const front = radius - distance < band;
          const bucket = front ? buckets[4]! : buckets[Math.floor(value * 4)]!;
          bucket.push(gx, gy);
        }
      }

      ctx.globalAlpha = fade;
      const paint = (colour: string, cells: number[], offset: number, size: number) => {
        if (cells.length === 0) return;
        ctx.fillStyle = colour;
        for (let i = 0; i < cells.length; i += 2) {
          ctx.fillRect(cells[i]! + offset, cells[i + 1]! + offset, size, size);
        }
      };
      for (let level = 0; level < PALETTE.length; level += 1) {
        paint(PALETTE[level]!, buckets[level]!, SPREAD, BLOCK + 0.5);
      }
      paint(FRONT, buckets[4]!, SPREAD, BLOCK + 0.5);

      /* Halo pass: a fine stippled band just inside the card border, thinning
         inwards so the middle of the footage stays clear. */
      if (haloWidth >= 1) {
        const rings: number[][] = [[], [], [], []];
        const step = HALO_BLOCK;
        let hy = 0;
        for (let gy = 0; gy < stageHeight(); gy += step, hy += 1) {
          let hx = 0;
          for (let gx = 0; gx < stageWidth(); gx += step, hx += 1) {
            const sx = gx + step / 2 - SPREAD;
            const sy = gy + step / 2 - SPREAD;
            const distance = roundRectDistance(sx, sy, width, height, cardRadius);
            if (distance > -0.5) continue;
            /* Jitter the depth so the band does not fall into rows. */
            const depth = Math.max(0, -distance + (noise(hx + 131, hy + 173) - 0.5) * step * 2.6);
            const t = depth / haloWidth;
            if (t >= 1) continue;
            if (noise(hx, hy) > Math.pow(1 - t, 2.2) * 1.05) continue;
            const jitterX = (noise(hx + 29, hy + 3) - 0.5) * (0.3 + t) * step * 1.5;
            const jitterY = (noise(hx + 5, hy + 41) - 0.5) * (0.3 + t) * step * 1.5;
            const tone = noise(hx + 71, hy + 89);
            const ring = tone < 0.12 ? 0 : tone < 0.5 ? 1 : tone < 0.86 ? 2 : 3;
            rings[ring]!.push(gx + jitterX, gy + jitterY);
          }
        }
        const dot = step * 0.66;
        for (let tone = 0; tone < HALO_TONES.length; tone += 1) {
          paint(HALO_TONES[tone]!, rings[tone]!, 0, dot);
        }
      }
      ctx.globalAlpha = 1;
    };

    const tick = (now: number) => {
      raf = requestAnimationFrame(tick);
      if (now - last < FRAME_MS) return;
      last = now;
      const elapsed = now - startedAt;
      if (phase === "in") {
        const t = Math.min(1, elapsed / IN_MS);
        progress = 1 - Math.pow(1 - t, 3);
        if (t >= 1) {
          progress = 1;
          phase = "settle";
          startedAt = now;
        }
      } else if (phase === "settle") {
        const t = Math.min(1, elapsed / SETTLE_MS);
        settle = 1 - Math.pow(1 - t, 3);
        halo = settle;
        if (t >= 1) {
          settle = 1;
          halo = 1;
          phase = "rest";
        }
      } else if (phase === "out") {
        const t = Math.min(1, elapsed / OUT_MS);
        if (settle >= 1) {
          /* Leaving from the resting halo: fade it out in place. */
          fade = 1 - t;
        } else {
          progress = Math.pow(1 - t, 1.6);
        }
        if (t >= 1) {
          phase = "idle";
          running = false;
          clear();
          cancelAnimationFrame(raf);
          raf = 0;
          return;
        }
      }
      draw();
    };

    const start = (clientX: number, clientY: number) => {
      const rect = frame.getBoundingClientRect();
      originX = Math.min(Math.max(clientX - rect.left, 0), rect.width);
      originY = Math.min(Math.max(clientY - rect.top, 0), rect.height);
      layout();
      startedAt = performance.now();
      last = 0;
      progress = 0;
      settle = 0;
      halo = 0;
      fade = 1;
      phase = "in";
      if (!running) {
        running = true;
        raf = requestAnimationFrame(tick);
      }
    };

    const onEnter = (event: PointerEvent) => start(event.clientX, event.clientY);
    const onLeave = () => {
      if (phase !== "in" && phase !== "settle" && phase !== "rest") return;
      startedAt = performance.now();
      phase = "out";
    };

    const observer = new ResizeObserver(() => {
      if (running) layout();
    });
    observer.observe(frame);
    frame.addEventListener("pointerenter", onEnter);
    frame.addEventListener("pointerleave", onLeave);

    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
      frame.removeEventListener("pointerenter", onEnter);
      frame.removeEventListener("pointerleave", onLeave);
    };
  }, []);

  return (
    <div className="home-video-frame" ref={frameRef}>
      <video
        ref={videoRef}
        className="home-video-player"
        src={props.src}
        poster={props.poster}
        autoPlay
        loop
        muted
        playsInline
        preload="metadata"
      />
      <canvas className="home-video-dither" ref={canvasRef} aria-hidden="true" />
    </div>
  );
}
