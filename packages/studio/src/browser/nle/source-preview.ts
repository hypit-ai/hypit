import { mediaPreviewSampleRate, waveformPeaksPerBlock, type MediaAudioPeaks, type MediaSourcePreviewRequest } from "@hypit/media";
import type { ProjectMediaPreviewResource } from "@hypit/media/asset/service";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { useCallback, useEffect, useLayoutEffect, useSyncExternalStore } from "react";
import type { NleStudioActionRequest, NleStudioRenderedPictureTarget } from "@hypit/nle/session/protocol";
import { resolveStudioUrl, runAction } from "./api.js";

export const mediaSeconds = (time: ExactTemporalValue): number => Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
export const sampleTime = (seconds: number): ExactTemporalValue => ({ ticks: String(Math.round(seconds * 1_000_000)),
  timeBase: { numerator: 1, denominator: 1_000_000 } });

export type PreviewImage = ImageBitmap | HTMLImageElement;

export type SourcePreviewBlock = Omit<ProjectMediaPreviewResource, "resource"> & {
  readonly image?: PreviewImage;
  readonly tileBySeconds?: ReadonlyMap<number, number>;
  readonly envelope?: MediaAudioPeaks;
  readonly start: number;
  readonly end: number;
};

export function previewImageSize(image: PreviewImage): { readonly width: number; readonly height: number } {
  return image instanceof HTMLImageElement
    ? { width: image.naturalWidth, height: image.naturalHeight }
    : { width: image.width, height: image.height };
}

type Selection = DistributiveOmit<MediaSourcePreviewRequest, "kind">;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type PreviewSource =
  | { readonly media: string | undefined; readonly generation: number | undefined; readonly version?: string | undefined; readonly target?: never }
  | { readonly target: NleStudioRenderedPictureTarget; readonly version: string; readonly media?: never; readonly generation?: never };
type PreviewPriority = "picture" | "waveform" | "nearby-picture" | "detail" | "background";
const refinementPriority = 3;
const backgroundPriority = 4;
export type BackgroundPreviewPrefetch = {
  readonly source: PreviewSource;
  readonly selection: Selection;
};
type BackgroundPrefetchEntry = {
  readonly id: string;
  readonly lane: Lane;
  readonly request: Request;
  readonly attempted: Set<number>;
};
type Request = PreviewSource & { readonly key: string; readonly selection: Selection; readonly priority: PreviewPriority };
type Demand = Request & { readonly attempted: Set<number> };
type Lane = "media" | "rendered-picture" | "rendered-audio";
type Job = { readonly lane: Lane; readonly priority: number; readonly request: Request };
const laneLimits = { media: 4, "rendered-picture": 2, "rendered-audio": 2 };
const maxConcurrentJobs = 6;
const maxCacheBytes = 256 * 1024 * 1024;
const maxCacheKeys = 2048;
const empty: readonly SourcePreviewBlock[] = [];
const cache = new Map<string, readonly SourcePreviewBlock[]>();
const cachedKeyBytes = new Map<string, number>();
let cachedTotalBytes = 0;
const listeners = new Map<string, Set<() => void>>();
const demandsByJob = new Map<string, Map<symbol, Demand>>();
const running = new Map<string, Job & { readonly controller: AbortController }>();
const visibleFilmstrips = new Map<string, Set<{ readonly positions: readonly ExactTemporalValue[] }>>();
let backgroundPrefetchQueue: BackgroundPrefetchEntry[] = [];
const backgroundAttemptedById = new Map<string, Set<number>>();
const retainedBlocks = 512;
let pumpScheduled = false;
const blockBytes = ({ image, envelope }: SourcePreviewBlock) => {
  const imageBytes = image === undefined ? 0 : previewImageSize(image).width * previewImageSize(image).height * 4;
  return imageBytes + (envelope?.peaks.length ?? 0) * 8;
};

/** O(log N) lookup on blocks kept sorted by `start` ascending (with exact fallback for overlapping ranges). */
export function sourceBlock(blocks: readonly SourcePreviewBlock[], seconds: number): SourcePreviewBlock | undefined {
  const n = blocks.length;
  if (n === 0) return undefined;
  if (n <= 8) {
    for (let i = 0; i < n; i += 1) {
      const b = blocks[i]!;
      if (seconds >= b.start && seconds < b.end) return b;
    }
    return undefined;
  }
  let lo = 0;
  let hi = n - 1;
  let candidate = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (blocks[mid]!.start <= seconds) {
      candidate = mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  if (candidate >= 0) {
    const b = blocks[candidate]!;
    if (seconds >= b.start && seconds < b.end) return b;
    // Check immediately preceding entries in case an earlier block has a wider end (e.g. -Infinity..Infinity).
    for (let i = candidate - 1; i >= 0; i -= 1) {
      const prev = blocks[i]!;
      if (seconds >= prev.start && seconds < prev.end) return prev;
      if (prev.end <= seconds && prev.start !== -Infinity) break;
    }
  }
  return undefined;
}

function blocksBytes(blocks: readonly SourcePreviewBlock[]): number {
  let total = 0;
  for (let i = 0; i < blocks.length; i += 1) total += blockBytes(blocks[i]!);
  return total;
}

function setCachedBlocks(key: string, blocks: readonly SourcePreviewBlock[]): void {
  const prevBytes = cachedKeyBytes.get(key) ?? 0;
  const nextBytes = blocksBytes(blocks);
  cache.delete(key);
  cache.set(key, blocks);
  cachedKeyBytes.set(key, nextBytes);
  cachedTotalBytes += nextBytes - prevBytes;
}

function deleteCachedBlocks(key: string): void {
  const prevBytes = cachedKeyBytes.get(key);
  if (prevBytes !== undefined) {
    cachedTotalBytes -= prevBytes;
    cachedKeyBytes.delete(key);
  }
  cache.delete(key);
}

function trim(): void {
  if (cachedTotalBytes <= maxCacheBytes && cache.size <= maxCacheKeys) return;
  for (const key of cache.keys()) {
    if (cachedTotalBytes <= maxCacheBytes && cache.size <= maxCacheKeys) break;
    if (listeners.has(key)) continue;
    deleteCachedBlocks(key);
  }
}

async function loadResource(resource: string, waveform: boolean, signal: AbortSignal): Promise<Pick<SourcePreviewBlock, "image" | "envelope">> {
  const response = await fetch(resolveStudioUrl(resource), { signal });
  if (!response.ok) throw new Error("Source preview resource is unavailable.");
  if (waveform) return { envelope: await response.json() as MediaAudioPeaks };
  const blob = await response.blob();
  signal.throwIfAborted();
  if (typeof createImageBitmap === "function") {
    try {
      const image = await createImageBitmap(blob);
      if (signal.aborted) {
        image.close();
        signal.throwIfAborted();
      }
      return { image };
    } catch (error) {
      if (signal.aborted) throw error;
      // Fall through to HTMLImageElement for formats unsupported by createImageBitmap (e.g. SVG).
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const image = new Image();
    image.src = url;
    await image.decode();
    return { image };
  } finally { URL.revokeObjectURL(url); }
}

function merge(previous: Selection | undefined, next: Selection): Selection {
  if (previous?.preset === "filmstrip" && next.preset === "filmstrip") {
    const times = new Map([...previous.positions, ...next.positions].map(position => [mediaSeconds(position), position]));
    return { ...next, positions: [...times.values()] };
  }
  if (previous?.preset === "waveform" && next.preset === "waveform") {
    return { ...next, blocks: [...new Set([...previous.blocks, ...next.blocks])] };
  }
  return next;
}

function missing(selection: Selection, current: readonly SourcePreviewBlock[]): Selection | undefined {
  if (selection.preset === "filmstrip") {
    const positions = selection.positions.filter(position => sourceBlock(current, mediaSeconds(position)) === undefined);
    return positions.length === 0 ? undefined : { ...selection, positions };
  }
  const blockSeconds = selection.samplesPerPeak * waveformPeaksPerBlock / mediaPreviewSampleRate;
  const indices = new Set(current.filter(block => block.samplesPerPeak === selection.samplesPerPeak)
    .map(block => Math.round(block.start / blockSeconds)));
  const blocks = selection.blocks.filter(index => !indices.has(index));
  return blocks.length === 0 ? undefined : { ...selection, blocks };
}

async function load({ key, media, generation, target, version, selection }: Request, signal: AbortSignal): Promise<void> {
  const needed = missing(selection, cache.get(key) ?? empty);
  if (needed === undefined) return;
  let request: NleStudioActionRequest;
  if (target !== undefined) {
    if (needed.preset === "filmstrip") {
      request = { kind: "picture.source-preview", target, version, positions: needed.positions,
        ...(needed.samplesPerSecond === undefined ? {} : { samplesPerSecond: needed.samplesPerSecond }) };
    } else {
      if (target.kind !== "composition") return;
      request = { kind: "audio.source-preview", target, version,
        samplesPerPeak: needed.samplesPerPeak, blocks: needed.blocks };
    }
  } else {
    if (media === undefined || generation === undefined) return;
    request = { kind: "media.source-preview", media, expectedMediaGeneration: generation, ...needed };
  }
  const action = await runAction(request, signal);
  signal.throwIfAborted();
  if (action.state === "failed") throw new Error(action.diagnostic);
  if (action.state !== "complete" || !("blocks" in action.result) || !action.result.blocks?.length) return;
  const waveform = needed.preset === "waveform";
  const decoded: SourcePreviewBlock[] = [];
  const publish = () => { if (!signal.aborted) publishPreviewBlocks(key, decoded.splice(0)); };
  await Promise.all(action.result.blocks.map(async ({ resource, ...block }) => {
    try {
      const tileBySeconds = block.atlas === undefined ? undefined
        : new Map(block.atlas.samples.map(sample => [mediaSeconds(sample.at), sample.tile] as const));
      decoded.push({ ...block,
        ...(tileBySeconds === undefined ? {} : { tileBySeconds }),
        start: block.range === undefined ? -Infinity : mediaSeconds(block.range.start),
        end: block.range === undefined ? Infinity : mediaSeconds(block.range.end),
        ...(resource === undefined ? {} : await loadResource(resource, waveform, signal)),
      });
      if (decoded.length === 1) queueMicrotask(publish);
    } catch (error) { if (!signal.aborted) console.warn("Source preview resource could not be read.", error); }
  }));
  publish();
}

function publishPreviewBlocks(key: string, blocks: readonly SourcePreviewBlock[]): void {
  if (blocks.length === 0) return;
  const previous = cache.get(key) ?? empty;
  cache.delete(key);
  const updated = [...previous.filter(old => !blocks.some(block => block.start === old.start
    && block.samplesPerPeak === old.samplesPerPeak)), ...blocks].sort((a, b) => a.start - b.start);
  const oldest = Math.max(0, updated.length - retainedBlocks);
  // The history limit can evict old blocks while a large visible window is still filling.
  const demanded = new Set<SourcePreviewBlock>();
  if (oldest > 0) {
    for (const demand of visibleFilmstrips.get(key) ?? []) for (const position of demand.positions) {
      const block = sourceBlock(updated, mediaSeconds(position));
      if (block !== undefined) demanded.add(block);
    }
  }
  setCachedBlocks(key, oldest === 0 ? updated : updated.filter((block, index) => index >= oldest || demanded.has(block)));
  listeners.get(key)?.forEach(listener => listener());
  trim();
}

function requested(selection: Selection): readonly number[] {
  return selection.preset === "filmstrip" ? selection.positions.map(mediaSeconds) : selection.blocks;
}

function planJob(demands: ReadonlyMap<symbol, Demand>): Job | undefined {
  let request: Request | undefined;
  let priority = refinementPriority;
  for (const demand of demands.values()) {
    if (!listeners.has(demand.key)) continue;
    const blocks = cache.get(demand.key) ?? empty;
    const pending = demand.selection.preset === "filmstrip" ? { ...demand.selection,
      positions: demand.selection.positions.filter(position => !demand.attempted.has(mediaSeconds(position))) }
      : { ...demand.selection, blocks: demand.selection.blocks.filter(index => !demand.attempted.has(index)) };
    let selection = missing(pending, blocks);
    if (selection === undefined) continue;
    let rank = refinementPriority;
    if ((demand.priority === "picture" || demand.priority === "nearby-picture")
      && selection.preset === "filmstrip" && demand.selection.preset === "filmstrip"
      && !demand.selection.positions.some(position => sourceBlock(blocks, mediaSeconds(position))?.image !== undefined)) {
      const seed = selection.positions[Math.floor(selection.positions.length / 2)]!;
      selection = { ...selection, positions: [seed] };
      rank = demand.priority === "picture" ? 0 : 2;
    } else if (demand.priority === "waveform") {
      rank = 1;
    }
    if (rank > priority) continue;
    request = { ...demand, selection: merge(rank === priority ? request?.selection : undefined, selection) };
    priority = rank;
  }
  if (request === undefined) return;
  const lane = request.target === undefined ? "media" : request.selection.preset === "filmstrip" ? "rendered-picture" : "rendered-audio";
  const { selection } = request;
  const firstPictures = request.priority === "picture" || request.priority === "nearby-picture";
  const limited = selection.preset === "filmstrip"
    // A shared source can have several visible occurrences. Return its first few blocks promptly.
    ? { ...selection, positions: selection.positions.slice(0,
      firstPictures && priority < refinementPriority ? 2 : lane === "rendered-picture" ? 24 : 64) }
    : { ...selection, blocks: selection.blocks.slice(0, 64) };
  request = { ...request, selection: limited };
  return { request, lane, priority };
}

function previewCacheKey(source: PreviewSource, selection: Selection | undefined): string | undefined {
  if (selection === undefined) return undefined;
  const density = selection.preset === "filmstrip" ? selection.samplesPerSecond ?? 2 : undefined;
  if (source.target !== undefined) return JSON.stringify([selection.preset, source.target, source.version, density]);
  if (source.media === undefined || source.generation === undefined) return undefined;
  return JSON.stringify(["media", source.media, source.version ?? source.generation, selection.preset, density]);
}

export function setBackgroundPreviewPrefetch(items: readonly BackgroundPreviewPrefetch[]): void {
  const nextIds = new Set<string>();
  const nextQueue: BackgroundPrefetchEntry[] = [];
  for (const { source, selection } of items) {
    const key = previewCacheKey(source, selection);
    if (key === undefined) continue;
    const id = `bg:${JSON.stringify([key, selection.preset === "waveform" ? selection.samplesPerPeak : null])}`;
    if (nextIds.has(id)) continue;
    nextIds.add(id);
    const lane: Lane = source.target === undefined ? "media" : selection.preset === "filmstrip" ? "rendered-picture" : "rendered-audio";
    const attempted = backgroundAttemptedById.get(id) ?? new Set<number>();
    backgroundAttemptedById.set(id, attempted);
    nextQueue.push({
      id,
      lane,
      request: source.target === undefined
        ? { key, media: source.media, generation: source.generation, version: source.version, selection, priority: "background" }
        : { key, target: source.target, version: source.version, selection, priority: "background" },
      attempted,
    });
  }
  backgroundPrefetchQueue = nextQueue;
  for (const id of backgroundAttemptedById.keys()) {
    if (!nextIds.has(id)) backgroundAttemptedById.delete(id);
  }
  for (const [id, job] of running) {
    if (job.priority === backgroundPriority && !nextIds.has(id)) {
      job.controller.abort();
    }
  }
  if (nextQueue.length > 0) schedulePump();
}

function pump(): void {
  const jobs: { id: string; job: Job; demands: ReadonlyMap<symbol, Demand> }[] = [];
  for (const [id, demands] of demandsByJob) {
    if (running.has(id)) continue;
    const job = planJob(demands);
    if (job !== undefined) jobs.push({ id, job, demands });
  }
  const highPriorityLanes = new Set<Lane>();
  for (const { job } of jobs) {
    if (job.priority < refinementPriority) highPriorityLanes.add(job.lane);
  }
  for (const [id, job] of running) {
    if (job.priority === backgroundPriority) {
      if (backgroundPrefetchQueue.length === 0 || highPriorityLanes.has(job.lane)) job.controller.abort();
      continue;
    }
    // Keep in-flight fetches alive while the clip remains within the widened overscan window
    // so partially decoded thumbnails still land in cache rather than restarting from scratch.
    if (listeners.has(job.request.key)) continue;
    const positions = new Set(requested(job.request.selection));
    const wanted = [...(demandsByJob.get(id)?.values() ?? [])].some(demand => listeners.has(demand.key)
      && requested(demand.selection).some(position => positions.has(position)));
    if (!wanted && (job.lane === "rendered-picture" || running.size >= maxConcurrentJobs)) {
      job.controller.abort();
    }
  }
  const counts = { media: 0, "rendered-picture": 0, "rendered-audio": 0 };
  let refining = false;
  for (const job of running.values()) {
    counts[job.lane] += 1;
    if (job.priority === refinementPriority) refining = true;
  }
  for (const { id, job, demands } of jobs.sort((left, right) => left.job.priority - right.job.priority)) {
    if (running.size >= maxConcurrentJobs) break;
    if (counts[job.lane] >= laneLimits[job.lane] || (job.priority === refinementPriority && refining)) continue;
    const positions = requested(job.request.selection);
    for (const demand of demands.values()) for (const position of positions) demand.attempted.add(position);
    const controller = new AbortController();
    running.set(id, { ...job, controller });
    counts[job.lane] += 1;
    if (job.priority === refinementPriority) refining = true;
    void load(job.request, controller.signal).catch(error => {
      if (!controller.signal.aborted) console.warn("Source preview request failed.", error);
    }).finally(() => {
      if (controller.signal.aborted) {
        for (const demand of demandsByJob.get(id)?.values() ?? []) {
          for (const position of positions) demand.attempted.delete(position);
        }
      }
      running.delete(id);
      schedulePump();
    });
  }
  if (backgroundPrefetchQueue.length === 0) return;
  if (cachedTotalBytes >= maxCacheBytes * 0.75 || cache.size >= maxCacheKeys * 0.75) return;
  const bgLaneLimits = { media: 2, "rendered-picture": 1, "rendered-audio": 2 };
  for (const entry of backgroundPrefetchQueue) {
    if (running.size >= maxConcurrentJobs) break;
    if (highPriorityLanes.has(entry.lane)) continue;
    if (running.has(entry.id) || counts[entry.lane] >= bgLaneLimits[entry.lane]) continue;
    const blocks = cache.get(entry.request.key) ?? empty;
    const pending = entry.request.selection.preset === "filmstrip"
      ? { ...entry.request.selection, positions: entry.request.selection.positions.filter(p => !entry.attempted.has(mediaSeconds(p))) }
      : { ...entry.request.selection, blocks: entry.request.selection.blocks.filter(i => !entry.attempted.has(i)) };
    const needed = missing(pending, blocks);
    if (needed === undefined) continue;
    const limited = needed.preset === "filmstrip"
      ? { ...needed, positions: needed.positions.slice(0, entry.lane === "rendered-picture" ? 24 : 48) }
      : { ...needed, blocks: needed.blocks.slice(0, 64) };
    const positions = requested(limited);
    for (const position of positions) entry.attempted.add(position);
    const controller = new AbortController();
    const request: Request = { ...entry.request, selection: limited };
    running.set(entry.id, { request, lane: entry.lane, priority: backgroundPriority, controller });
    counts[entry.lane] += 1;
    void load(request, controller.signal).catch(error => {
      if (!controller.signal.aborted) console.warn("Background preview prefetch failed.", error);
    }).finally(() => {
      if (controller.signal.aborted) {
        for (const position of positions) entry.attempted.delete(position);
      }
      running.delete(entry.id);
      schedulePump();
    });
  }
}

function schedulePump(): void {
  if (pumpScheduled) return;
  pumpScheduled = true;
  queueMicrotask(() => {
    pumpScheduled = false;
    pump();
  });
}

export function useSourcePreview(source: PreviewSource, selection: Selection | undefined, active: boolean,
  priority: PreviewPriority = "detail", allowFetch = true): readonly SourcePreviewBlock[] {
  const { media, generation, target, version } = source;
  const key = previewCacheKey(source, selection);
  const positions = selection?.preset === "filmstrip" ? selection.positions : undefined;
  useLayoutEffect(() => {
    if (!active || key === undefined || positions === undefined) return;
    const demands = visibleFilmstrips.get(key) ?? new Set();
    const demand = { positions };
    demands.add(demand);
    visibleFilmstrips.set(key, demands);
    return () => {
      demands.delete(demand);
      if (demands.size === 0) visibleFilmstrips.delete(key);
    };
  }, [active, key, positions]);
  const subscribe = useCallback((listener: () => void) => {
    if (key === undefined || !active) return () => {};
    const owners = listeners.get(key) ?? new Set<() => void>();
    listeners.set(key, owners);
    owners.add(listener);
    const held = cache.get(key);
    if (held !== undefined) { cache.delete(key); cache.set(key, held); }
    return () => {
      owners.delete(listener);
      if (owners.size > 0) return;
      listeners.delete(key);
      trim();
      schedulePump();
    };
  }, [active, key]);
  const snapshot = useCallback(() => key === undefined ? empty : cache.get(key) ?? empty, [key]);
  const blocks = useSyncExternalStore(subscribe, snapshot);
  useEffect(() => {
    if (!active || !allowFetch || key === undefined || selection === undefined) return;
    const job = JSON.stringify([key, selection.preset === "waveform" ? selection.samplesPerPeak : null]);
    const demands = demandsByJob.get(job) ?? new Map<symbol, Demand>();
    const owner = Symbol();
    const attempted = new Set<number>();
    demands.set(owner, target === undefined ? { key, media, generation, selection, priority, attempted }
      : { key, target, version, selection, priority, attempted });
    demandsByJob.set(job, demands);
    schedulePump();
    return () => {
      demands.delete(owner);
      if (demands.size === 0) demandsByJob.delete(job);
      schedulePump();
    };
  }, [active, allowFetch, target, generation, key, media, priority, selection, version]);
  return blocks;
}

export type PreviewDemandSpec = {
  readonly source: PreviewSource;
  readonly selection: Selection;
  readonly priority: PreviewPriority;
};

/** Synchronously read decoded preview blocks from the single shared cache without React hooks. */
export function readCachedPreviewBlocks(source: PreviewSource, selection: Selection | undefined): readonly SourcePreviewBlock[] {
  const key = previewCacheKey(source, selection);
  if (key === undefined) return empty;
  const held = cache.get(key);
  if (held !== undefined) {
    cache.delete(key);
    cache.set(key, held);
  }
  return held ?? empty;
}

/**
 * Imperative subscription & demand session for the single-Canvas timeline renderer.
 * Shares the exact same `cache`, `listeners`, `demandsByJob`, and `visibleFilmstrips` as `useSourcePreview`
 * (strict single owner, zero duplicated cache state, zero React re-renders on preview arrival).
 */
export function createPreviewDemandSession(onUpdate: () => void): {
  sync(specs: readonly PreviewDemandSpec[]): void;
  dispose(): void;
} {
  const activeListeners = new Set<string>();
  const activeFilmstripEntries = new Map<string, { readonly positions: readonly ExactTemporalValue[] }>();
  const activeJobs = new Map<string, { readonly owner: symbol; readonly attempted: Set<number>; signature: string }>();

  const removeListener = (key: string) => {
    const owners = listeners.get(key);
    if (owners !== undefined) {
      owners.delete(onUpdate);
      if (owners.size === 0) listeners.delete(key);
    }
    activeListeners.delete(key);
  };

  const removeFilmstripEntry = (key: string) => {
    const entry = activeFilmstripEntries.get(key);
    if (entry === undefined) return;
    const set = visibleFilmstrips.get(key);
    if (set !== undefined) {
      set.delete(entry);
      if (set.size === 0) visibleFilmstrips.delete(key);
    }
    activeFilmstripEntries.delete(key);
  };

  const removeJob = (job: string) => {
    const entry = activeJobs.get(job);
    if (entry === undefined) return;
    const map = demandsByJob.get(job);
    if (map !== undefined) {
      map.delete(entry.owner);
      if (map.size === 0) demandsByJob.delete(job);
    }
    activeJobs.delete(job);
  };

  return {
    sync(specs: readonly PreviewDemandSpec[]) {
      const nextKeys = new Set<string>();
      const nextFilmstrips = new Map<string, ExactTemporalValue[]>();
      const nextJobMerged = new Map<string, {
        readonly key: string;
        readonly source: PreviewSource;
        selection: Selection;
        priority: PreviewPriority;
      }>();

      const rankOf = (p: PreviewPriority) =>
        p === "picture" ? 0 : p === "waveform" ? 1 : p === "nearby-picture" ? 2 : p === "detail" ? 3 : 4;

      for (const spec of specs) {
        const key = previewCacheKey(spec.source, spec.selection);
        if (key === undefined) continue;
        nextKeys.add(key);
        if (spec.selection.preset === "filmstrip") {
          const list = nextFilmstrips.get(key) ?? [];
          for (const pos of spec.selection.positions) list.push(pos);
          nextFilmstrips.set(key, list);
        }
        const job = JSON.stringify([key, spec.selection.preset === "waveform" ? spec.selection.samplesPerPeak : null]);
        const existing = nextJobMerged.get(job);
        if (existing === undefined) {
          nextJobMerged.set(job, { key, source: spec.source, selection: spec.selection, priority: spec.priority });
        } else {
          existing.selection = merge(existing.selection, spec.selection);
          if (rankOf(spec.priority) < rankOf(existing.priority)) existing.priority = spec.priority;
        }
      }

      // Sync listeners
      let changed = false;
      for (const key of [...activeListeners]) {
        if (!nextKeys.has(key)) {
          removeListener(key);
          changed = true;
        }
      }
      for (const key of nextKeys) {
        if (!activeListeners.has(key)) {
          const owners = listeners.get(key) ?? new Set<() => void>();
          owners.add(onUpdate);
          listeners.set(key, owners);
          activeListeners.add(key);
          const held = cache.get(key);
          if (held !== undefined) { cache.delete(key); cache.set(key, held); }
          changed = true;
        }
      }

      // Sync visibleFilmstrips retention guard
      for (const key of [...activeFilmstripEntries.keys()]) {
        if (!nextFilmstrips.has(key)) removeFilmstripEntry(key);
      }
      for (const [key, positions] of nextFilmstrips) {
        removeFilmstripEntry(key);
        const set = visibleFilmstrips.get(key) ?? new Set();
        const entry = { positions };
        set.add(entry);
        visibleFilmstrips.set(key, set);
        activeFilmstripEntries.set(key, entry);
      }

      // Sync demandsByJob
      for (const job of [...activeJobs.keys()]) {
        if (!nextJobMerged.has(job)) {
          removeJob(job);
          changed = true;
        }
      }
      for (const [job, { key, source, selection, priority }] of nextJobMerged) {
        const sig = `${priority}:${selection.preset === "filmstrip"
          ? selection.positions.map(mediaSeconds).join(",")
          : selection.blocks.join(",")}`;
        const prev = activeJobs.get(job);
        if (prev !== undefined && prev.signature === sig) continue;
        const owner = prev?.owner ?? Symbol();
        const attempted = prev?.attempted ?? new Set<number>();
        const map = demandsByJob.get(job) ?? new Map<symbol, Demand>();
        map.set(owner, source.target === undefined
          ? { key, media: source.media, generation: source.generation, version: source.version, selection, priority, attempted }
          : { key, target: source.target, version: source.version, selection, priority, attempted });
        demandsByJob.set(job, map);
        activeJobs.set(job, { owner, attempted, signature: sig });
        changed = true;
      }

      if (changed) {
        trim();
        schedulePump();
      }
    },
    dispose() {
      for (const key of [...activeListeners]) removeListener(key);
      for (const key of [...activeFilmstripEntries.keys()]) removeFilmstripEntry(key);
      for (const job of [...activeJobs.keys()]) removeJob(job);
      trim();
      schedulePump();
    },
  };
}
