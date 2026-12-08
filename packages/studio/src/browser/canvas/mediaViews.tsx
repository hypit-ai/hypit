import {
  mediaPreviewSampleRate, picturePreviewRates, waveformPeaksPerBlock, waveformPreviewResolution,
  type MediaAudioPeaks, type MediaSourcePreviewRequest, type PicturePreviewRate,
} from "@hypit/media";
import type { ProjectMediaPreviewResource } from "@hypit/media/asset/service";
import { AudioLines, Film, Images } from "lucide-react";
import {
  useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore,
  type CSSProperties, type ReactNode,
} from "react";
import { mediaSeconds, sampleTime, type ExactTime, type PresentMediaEntry } from "./libraryMedia.js";
import { fetchSourcePreview, preview, resolveSessionUrl } from "./session.js";

// ============================================================================
// Middle-truncating Media Name (keeps last 6 stem graphemes + file extension)
// ============================================================================
const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

export function MediaCardName({ name, extensionLength }: { readonly name: string; readonly extensionLength: number }) {
  const stem = name.slice(0, name.length - extensionLength);
  const split = useMemo(() => [...graphemeSegmenter.segment(stem)].at(-6)?.index ?? 0, [stem]);
  return <span className="canvas-media-name" title={name}>
    <span className="canvas-media-name-prefix">{name.slice(0, split)}</span>
    <span className="canvas-media-name-suffix">{name.slice(split)}</span>
  </span>;
}

// ============================================================================
// Derived Source Preview Cache & Scheduler (Waveforms + Filmstrips)
// ============================================================================
type SourcePreviewBlock = Omit<ProjectMediaPreviewResource, "resource"> & {
  readonly image?: HTMLImageElement;
  readonly envelope?: MediaAudioPeaks;
  readonly start: number;
  readonly end: number;
};

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
type PreviewSelection = DistributiveOmit<MediaSourcePreviewRequest, "kind">;
type PreviewSource = {
  readonly media: string | undefined;
  readonly generation: number | undefined;
  readonly version?: string | undefined;
};

const emptyBlocks: readonly SourcePreviewBlock[] = [];
const blockCache = new Map<string, readonly SourcePreviewBlock[]>();
const subscribers = new Map<string, Set<() => void>>();
const inflight = new Map<string, AbortController>();
const pendingQueue: Array<{
  key: string;
  media: string;
  generation: number;
  selection: PreviewSelection;
}> = [];
const maxConcurrent = 3;

function sourceBlock(blocks: readonly SourcePreviewBlock[], seconds: number): SourcePreviewBlock | undefined {
  return blocks.find(block => seconds >= block.start && seconds < block.end);
}

function missingSelection(selection: PreviewSelection, current: readonly SourcePreviewBlock[]): PreviewSelection | undefined {
  if (selection.preset === "filmstrip") {
    const positions = selection.positions.filter(pos => sourceBlock(current, mediaSeconds(pos)) === undefined);
    return positions.length === 0 ? undefined : { ...selection, positions };
  }
  const blockSeconds = selection.samplesPerPeak * waveformPeaksPerBlock / mediaPreviewSampleRate;
  const present = new Set(current.filter(b => b.samplesPerPeak === selection.samplesPerPeak).map(b => Math.round(b.start / blockSeconds)));
  const blocks = selection.blocks.filter(index => !present.has(index));
  return blocks.length === 0 ? undefined : { ...selection, blocks };
}

async function decodeBlockResource(url: string, waveform: boolean, signal: AbortSignal): Promise<Pick<SourcePreviewBlock, "image" | "envelope">> {
  const response = await fetch(url, { signal });
  if (!response.ok) throw new Error("Derived preview resource unavailable");
  if (waveform) return { envelope: await response.json() as MediaAudioPeaks };
  const objectUrl = URL.createObjectURL(await response.blob());
  try {
    const image = new Image();
    image.src = objectUrl;
    await image.decode();
    return { image };
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

function publishBlocks(key: string, incoming: readonly SourcePreviewBlock[]): void {
  if (!incoming.length) return;
  const previous = blockCache.get(key) ?? emptyBlocks;
  const merged = [
    ...previous.filter(old => !incoming.some(b => b.start === old.start && b.samplesPerPeak === old.samplesPerPeak)),
    ...incoming,
  ];
  blockCache.set(key, merged.slice(-96));
  subscribers.get(key)?.forEach(fn => fn());
  if (blockCache.size > 64) {
    for (const oldestKey of blockCache.keys()) {
      if (blockCache.size <= 48) break;
      if (!subscribers.has(oldestKey)) blockCache.delete(oldestKey);
    }
  }
}

function pumpQueue(): void {
  while (inflight.size < maxConcurrent && pendingQueue.length > 0) {
    const next = pendingQueue.shift()!;
    if (!subscribers.has(next.key) || inflight.has(next.key)) continue;
    const needed = missingSelection(next.selection, blockCache.get(next.key) ?? emptyBlocks);
    if (!needed) continue;
    const controller = new AbortController();
    inflight.set(next.key, controller);
    void (async () => {
      try {
        const result = await fetchSourcePreview({
          kind: "media.source-preview",
          media: next.media,
          expectedMediaGeneration: next.generation,
          ...needed,
        }, controller.signal);
        if (controller.signal.aborted || !result.blocks.length) return;
        const waveform = needed.preset === "waveform";
        const decoded: SourcePreviewBlock[] = [];
        await Promise.all(result.blocks.map(async ({ resource, ...block }) => {
          try {
            decoded.push({
              ...block,
              start: block.range === undefined ? -Infinity : mediaSeconds(block.range.start),
              end: block.range === undefined ? Infinity : mediaSeconds(block.range.end),
              ...(resource === undefined ? {} : await decodeBlockResource(resolveSessionUrl(resource), waveform, controller.signal)),
            });
          } catch { /* Individual tile failure is tolerated. */ }
        }));
        if (!controller.signal.aborted) publishBlocks(next.key, decoded);
      } catch { /* Preview failure falls back to icon or direct preview. */ }
      finally {
        inflight.delete(next.key);
        pumpQueue();
      }
    })();
  }
}

function useSourcePreviewBlocks(source: PreviewSource, selection: PreviewSelection | undefined, active: boolean): readonly SourcePreviewBlock[] {
  const key = source.media === undefined || source.generation === undefined || selection === undefined
    ? undefined
    : `${selection.preset}:${source.media}:${source.version ?? source.generation}`;
  const selectionKey = selection ? JSON.stringify(selection) : "";

  const subscribeStore = useCallback((listener: () => void) => {
    if (!key) return () => {};
    let set = subscribers.get(key);
    if (!set) subscribers.set(key, set = new Set());
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set?.size === 0) {
        subscribers.delete(key);
        inflight.get(key)?.abort();
        inflight.delete(key);
      }
    };
  }, [key]);

  const snapshot = useSyncExternalStore(subscribeStore, () => (key ? blockCache.get(key) : undefined) ?? emptyBlocks);

  useEffect(() => {
    if (!active || !key || !selection || source.media === undefined || source.generation === undefined) return;
    if (!missingSelection(selection, blockCache.get(key) ?? emptyBlocks)) return;
    pendingQueue.push({ key, media: source.media, generation: source.generation, selection });
    pumpQueue();
  }, [active, key, selectionKey, source.media, source.generation]);

  return snapshot;
}

// ============================================================================
// Waveform Rasterizer (exact NLE tier selection + cube-root loudness curve)
// ============================================================================
type WaveformTier = { readonly resolution: number; readonly tiles: ReadonlyMap<number, MediaAudioPeaks> };

function selectWaveformTier(blocks: readonly SourcePreviewBlock[], from: number, to: number): WaveformTier | undefined {
  const tiers = new Map<number, { tiles: Map<number, MediaAudioPeaks>; coverage: number }>();
  const first = Math.min(from, to) * mediaPreviewSampleRate;
  const last = Math.max(from, to) * mediaPreviewSampleRate;
  for (const block of blocks) {
    const envelope = block.envelope;
    if (!envelope) continue;
    const resolution = envelope.samplesPerPeak;
    const tile = Math.round(block.start * mediaPreviewSampleRate / (resolution * waveformPeaksPerBlock));
    const start = tile * resolution * waveformPeaksPerBlock;
    const end = start + envelope.sampleCount;
    const tier = tiers.get(resolution) ?? { tiles: new Map(), coverage: 0 };
    tier.tiles.set(tile, envelope);
    tier.coverage += Math.max(0, Math.min(last, end) - Math.max(first, start));
    tiers.set(resolution, tier);
  }
  const best = [...tiers].filter(([, tier]) => tier.coverage > 0).sort(([a, left], [b, right]) => {
    const complete = (coverage: number) => coverage >= last - first - 0.5;
    if (complete(left.coverage) && complete(right.coverage)) return a - b;
    return right.coverage - left.coverage || a - b;
  })[0];
  return best === undefined ? undefined : { resolution: best[0], tiles: best[1].tiles };
}

function rasterizeWaveform(tier: WaveformTier, from: number, to: number, columns: number): Float32Array {
  const { resolution, tiles } = tier;
  const scale = mediaPreviewSampleRate / resolution;
  const samples = [...tiles].sort(([a], [b]) => a - b);
  const center = (index: number, tile: number, envelope: MediaAudioPeaks) => {
    const head = index - tile * waveformPeaksPerBlock;
    return index + Math.min(1, envelope.sampleCount / resolution - head) / 2;
  };
  const boundary = (at: number) => {
    const index = Math.floor(at);
    const tile = Math.floor(index / waveformPeaksPerBlock);
    const current = tiles.get(tile);
    if (!current || index - tile * waveformPeaksPerBlock >= current.peaks.length) return 0;
    const here = center(index, tile, current);
    const amplitude = current.peaks[index - tile * waveformPeaksPerBlock]!;
    const adjacent = at < here ? index - 1 : index + 1;
    const nextTile = Math.floor(adjacent / waveformPeaksPerBlock);
    const next = tiles.get(nextTile);
    const other = next?.peaks[adjacent - nextTile * waveformPeaksPerBlock];
    if (!next || other === undefined) return amplitude;
    const fraction = (at - here) / (center(adjacent, nextTile, next) - here);
    return amplitude + (other - amplitude) * fraction;
  };
  const result = new Float32Array(columns);
  let cursor = 0;
  let left = from * scale;
  for (let x = 0; x < columns; x += 1) {
    const right = (from + (to - from) * ((x + 1) / columns)) * scale;
    let peak = Math.max(boundary(left), boundary(right));
    while (cursor < samples.length && (samples[cursor]![0] + 1) * waveformPeaksPerBlock <= left) cursor += 1;
    for (let i = cursor; i < samples.length; i += 1) {
      const [tile, envelope] = samples[i]!;
      const offset = tile * waveformPeaksPerBlock;
      if (offset > right) break;
      const first = Math.max(0, Math.floor(left - offset));
      const last = Math.min(envelope.peaks.length - 1, Math.floor(right - offset));
      for (let j = first; j <= last; j += 1) {
        const at = center(offset + j, tile, envelope);
        if (at >= left && at <= right) peak = Math.max(peak, envelope.peaks[j]!);
      }
    }
    result[x] = Math.cbrt(peak);
    left = right;
  }
  return result;
}

export function DerivedWaveform({ source, duration, active, placeholder }: {
  readonly source: PreviewSource;
  readonly duration: number;
  readonly active: boolean;
  readonly placeholder: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [size, setSize] = useState({ columns: 0, rows: 0 });
  const [themeRev, setThemeRev] = useState(0);
  const [painted, setPainted] = useState(false);

  useLayoutEffect(() => {
    const observer = new MutationObserver(() => setThemeRev(n => n + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      const ratio = window.devicePixelRatio || 1;
      const columns = Math.min(2048, Math.ceil(width * ratio));
      const rows = Math.ceil(height * ratio);
      setSize(old => old.columns === columns && old.rows === rows ? old : { columns, rows });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { columns, rows } = size;
  const secondsPerPixel = duration / Math.max(1, columns);
  const samplesPerPeak = waveformPreviewResolution(secondsPerPixel / 2);
  const blockSamples = samplesPerPeak * waveformPeaksPerBlock;
  const blockCount = Math.min(64, Math.ceil(Math.round(duration * mediaPreviewSampleRate) / blockSamples));
  const selection = useMemo(() => active && columns > 0 && duration > 0 && blockCount > 0
    ? { preset: "waveform" as const, samplesPerPeak, blocks: Array.from({ length: blockCount }, (_, i) => i) }
    : undefined, [active, columns, duration, samplesPerPeak, blockCount]);

  const blocks = useSourcePreviewBlocks(source, selection, active);
  const tier = useMemo(() => selectWaveformTier(blocks, 0, duration), [blocks, duration]);

  useLayoutEffect(() => {
    const element = canvas.current;
    const ctx = element?.getContext("2d");
    if (!active || !element || !ctx || columns === 0 || rows === 0 || !tier) return;
    const amplitudes = rasterizeWaveform(tier, 0, duration, columns);
    if (element.width !== columns) element.width = columns;
    if (element.height !== rows) element.height = rows;
    ctx.clearRect(0, 0, columns, rows);
    ctx.fillStyle = getComputedStyle(element).color;
    ctx.beginPath();
    ctx.moveTo(0, rows - amplitudes[0]! * rows);
    for (let x = 0; x < columns; x += 1) ctx.lineTo(x + 0.5, rows - amplitudes[x]! * rows);
    ctx.lineTo(columns, rows - amplitudes[columns - 1]! * rows);
    ctx.lineTo(columns, rows);
    ctx.lineTo(0, rows);
    ctx.closePath();
    ctx.fill();
    setPainted(true);
  }, [active, columns, rows, tier, duration, themeRev]);

  return <>
    <canvas ref={canvas} className="canvas-media-waveform" style={{ visibility: painted ? "visible" : "hidden" }} aria-hidden="true"/>
    {!painted && placeholder}
  </>;
}

// ============================================================================
// Derived Filmstrip (List-view horizontal storyboard strip with alpha checker)
// ============================================================================
const checkerSize = 6;
let checkerTile: { readonly base: string; readonly contrast: string; readonly canvas: HTMLCanvasElement } | undefined;

function transparencyPattern(ctx: CanvasRenderingContext2D, element: HTMLCanvasElement, scaleX: number, scaleY: number) {
  const style = getComputedStyle(element);
  const base = style.getPropertyValue("--canvas-media-bg").trim() || "#111111";
  const contrast = style.getPropertyValue("--canvas-alpha-checker").trim() || "#202020";
  if (checkerTile?.base !== base || checkerTile.contrast !== contrast) {
    const tileCanvas = document.createElement("canvas");
    tileCanvas.width = tileCanvas.height = checkerSize * 2;
    const tileCtx = tileCanvas.getContext("2d");
    if (!tileCtx) return null;
    tileCtx.fillStyle = base;
    tileCtx.fillRect(0, 0, tileCanvas.width, tileCanvas.height);
    tileCtx.fillStyle = contrast;
    tileCtx.fillRect(0, 0, checkerSize, checkerSize);
    tileCtx.fillRect(checkerSize, checkerSize, checkerSize, checkerSize);
    checkerTile = { base, contrast, canvas: tileCanvas };
  }
  const pattern = ctx.createPattern(checkerTile.canvas, "repeat");
  pattern?.setTransform(new DOMMatrix([scaleX, 0, 0, scaleY, 0, 0]));
  return pattern;
}

function DerivedFilmstrip({ source, duration, timed, active, placeholder }: {
  readonly source: PreviewSource;
  readonly duration: number;
  readonly timed: boolean;
  readonly active: boolean;
  readonly placeholder: ReactNode;
}) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const [measured, setMeasured] = useState({ width: 0, height: 0 });
  const [themeRev, setThemeRev] = useState(0);
  const [painted, setPainted] = useState(false);
  const tileRatio = 3 / 4;

  useLayoutEffect(() => {
    const observer = new MutationObserver(() => setThemeRev(n => n + 1));
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => observer.disconnect();
  }, []);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!element) return;
    const measure = () => {
      const { width, height } = element.getBoundingClientRect();
      setMeasured(prev => prev.width === width && prev.height === height ? prev : { width, height });
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const { width: spanWidth, height: spanHeight } = measured;
  const tileWidth = spanHeight * tileRatio;
  const cells = useMemo(() => {
    if (tileWidth <= 0 || spanWidth <= 0) return [] as ExactTime[];
    const count = Math.min(64, Math.ceil(spanWidth / tileWidth));
    return Array.from({ length: count }, (_, index) => {
      const mid = (index * tileWidth + Math.min(spanWidth, (index + 1) * tileWidth)) / 2;
      return sampleTime(timed && duration > 0 ? duration * mid / spanWidth : 0);
    });
  }, [spanWidth, tileWidth, timed, duration]);

  const density: PicturePreviewRate = useMemo(() => {
    if (!timed || spanWidth <= 0 || tileWidth <= 0 || duration <= 0) return 2;
    const step = duration * tileWidth / spanWidth;
    return picturePreviewRates.find(rate => step * rate >= 1) ?? picturePreviewRates.at(-1)!;
  }, [timed, spanWidth, tileWidth, duration]);

  const selection = useMemo(() => cells.length > 0
    ? { preset: "filmstrip" as const, positions: cells, ...(density === 2 ? {} : { samplesPerSecond: density }) }
    : undefined, [cells, density]);

  const blocks = useSourcePreviewBlocks(source, selection, active);

  useLayoutEffect(() => {
    const element = canvas.current;
    if (!active || !element || spanWidth <= 0 || spanHeight <= 0 || tileWidth <= 0 || !blocks.length) return;
    const ratio = window.devicePixelRatio || 1;
    const pixelWidth = Math.min(4096, Math.ceil(spanWidth * ratio));
    const pixelHeight = Math.ceil(spanHeight * ratio);
    if (element.width !== pixelWidth) element.width = pixelWidth;
    if (element.height !== pixelHeight) element.height = pixelHeight;
    const ctx = element.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, pixelWidth, pixelHeight);
    ctx.imageSmoothingQuality = "high";
    const pixelScale = pixelWidth / spanWidth;
    const backdrop = transparencyPattern(ctx, element, pixelScale, pixelHeight / spanHeight);
    const aspect = tileWidth / spanHeight;
    let didPaint = false;

    for (let index = 0; index < cells.length; index += 1) {
      const seconds = mediaSeconds(cells[index]!);
      const block = sourceBlock(blocks, seconds) ?? blocks.find(b => b.image !== undefined);
      if (!block?.image) continue;
      const { image, atlas, positions } = block;
      let tile = 0;
      if (atlas) {
        const sampleIdx = Math.max(0, Math.min((positions?.length ?? 1) - 1, Math.floor((seconds - block.start) * density + 1e-8)));
        const at = positions?.[sampleIdx];
        const found = at ? atlas.samples.find(s => mediaSeconds(s.at) === mediaSeconds(at))?.tile : atlas.samples[0]?.tile;
        if (found === undefined) continue;
        tile = found;
      }
      const left = Math.round(index * tileWidth * pixelScale);
      const right = Math.round((index + 1) * tileWidth * pixelScale);
      if (right <= left) continue;
      const columns = atlas?.columns ?? 1;
      const srcW = atlas?.tileWidth ?? image.naturalWidth;
      const srcH = atlas?.tileHeight ?? image.naturalHeight;
      const cropW = Math.min(srcW, srcH * aspect);
      const cropH = Math.min(srcH, srcW / aspect);
      if (backdrop) {
        ctx.fillStyle = backdrop;
        ctx.fillRect(left, 0, right - left, pixelHeight);
      }
      ctx.drawImage(
        image,
        (tile % columns) * srcW + (srcW - cropW) / 2,
        Math.floor(tile / columns) * srcH + (srcH - cropH) / 2,
        cropW, cropH,
        left, 0, right - left, pixelHeight,
      );
      didPaint = true;
    }
    if (didPaint) setPainted(true);
  }, [active, blocks, cells, density, spanWidth, spanHeight, tileWidth, themeRev]);

  return <>
    <canvas ref={canvas} className="canvas-media-filmstrip" aria-hidden="true"/>
    {!painted && placeholder}
  </>;
}

// ============================================================================
// Direct Fitted Picture Thumbnail (exact aspect box + alpha checkerboard)
// ============================================================================
const directPreviewCache = new Map<string, { url: string; mediaType: string }>();

function useDirectMediaPreview(path: string, enabled: boolean) {
  const [resource, setResource] = useState<{ url: string; mediaType: string } | undefined>(() => directPreviewCache.get(path));
  useEffect(() => {
    const cached = directPreviewCache.get(path);
    if (cached) { setResource(cached); return; }
    if (!enabled) return;
    let live = true;
    void preview({ media: { path } }).then(value => {
      directPreviewCache.set(path, value);
      if (live) setResource(value);
    }).catch(() => {});
    return () => { live = false; };
  }, [path, enabled]);
  return resource;
}

function FittedPicture({ path, video, initialAspect, active }: {
  readonly path: string;
  readonly video: boolean;
  readonly initialAspect?: number | undefined;
  readonly active: boolean;
}) {
  const resource = useDirectMediaPreview(path, active);
  const [aspect, setAspect] = useState<number | undefined>(initialAspect);
  useEffect(() => { setAspect(initialAspect); }, [initialAspect, path]);

  if (!resource) return null;
  const frameStyle = aspect !== undefined && aspect > 0
    ? { className: "canvas-thumb-picture", style: { "--thumb-aspect": aspect } as CSSProperties }
    : { className: "canvas-thumb-picture-pending" };

  return video
    ? <video {...frameStyle} src={resource.url} muted playsInline preload="metadata"
        onLoadedData={({ currentTarget }) => {
          if (currentTarget.videoWidth > 0 && currentTarget.videoHeight > 0) {
            setAspect(currentTarget.videoWidth / currentTarget.videoHeight);
          }
        }}/>
    : <img {...frameStyle} src={resource.url} alt="" draggable={false}
        onLoad={({ currentTarget }) => {
          if (currentTarget.naturalWidth > 0 && currentTarget.naturalHeight > 0) {
            setAspect(currentTarget.naturalWidth / currentTarget.naturalHeight);
          }
        }}/>;
}

// ============================================================================
// Unified Library Media Thumbnail (Grid & List views, Lazy Viewport Loading)
// ============================================================================
export function LibraryMediaThumbnail({ entry, mediaGeneration, derivedViews, strip = false, children }: {
  readonly entry: PresentMediaEntry;
  readonly mediaGeneration: number;
  readonly derivedViews: boolean;
  readonly strip?: boolean;
  readonly children?: ReactNode;
}) {
  const host = useRef<HTMLSpanElement>(null);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    const observer = new IntersectionObserver(
      entries => setVisible(entries.at(-1)?.isIntersecting ?? false),
      { rootMargin: "64px" },
    );
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const isAudio = entry.picture === undefined && (entry.audio || entry.mediaType.startsWith("audio/"));
  const isImage = entry.picture?.kind === "constant" || entry.mediaType.startsWith("image/");
  const isVideo = entry.picture?.kind === "signal" || entry.mediaType.startsWith("video/");
  const seconds = entry.duration ? mediaSeconds(entry.duration) : 0;
  const available = entry.state === "available";
  const fallback = isAudio ? <AudioLines size={22}/> : isImage ? <Images size={22}/> : <Film size={22}/>;

  return <span ref={host} className="canvas-media-thumb">
    {isAudio && available && derivedViews && entry.duration !== undefined
      ? <DerivedWaveform
          source={{ media: entry.reference.path, generation: mediaGeneration, version: entry.audioVersion }}
          duration={seconds} active={visible} placeholder={fallback}/>
      : strip && available && derivedViews && (isImage || isVideo)
        ? <DerivedFilmstrip
            source={{ media: entry.reference.path, generation: mediaGeneration, version: entry.picture?.version }}
            duration={seconds} timed={isVideo} active={visible} placeholder={fallback}/>
        : available && (isImage || isVideo)
          ? <FittedPicture
              path={entry.reference.path}
              video={isVideo}
              initialAspect={entry.picture?.displayAspectRatio}
              active={visible}/>
          : fallback}
    {children}
  </span>;
}
