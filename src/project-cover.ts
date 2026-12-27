import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import type {
  ApplicationHost,
  ApplicationProjectCoverHooks,
  ApplicationProjectId,
  ApplicationProjectLease,
} from "@hypit/application";
import { decodeCanvas, selectCanvasCoverAsset, type CanvasDocument } from "@hypit/canvas";
import { canvasOwnerProvider } from "@hypit/canvas/node";
import type { ProjectAssetCatalogEntry } from "@hypit/media/asset/service";
import { readNleProject, type NleProject } from "@hypit/nle";
import { NleCompilationCache, planNleCoverFrame, prepareNleCoverFrame } from "@hypit/nle/delivery";
import { nleProjectOwnerProvider } from "@hypit/nle/node";
import { projectCanvasFile, projectTimelineFile, type ProjectHost } from "@hypit/project";
import {
  clearAutoProjectCover,
  readProjectCoverMeta,
  writeProjectCoverAtomic,
  type ProjectCoverExtension,
  type ProjectCoverMeta,
} from "@hypit/project/node";
import { NO_RENDER_CLIENT_CONNECTED_CODE, type LocalRenderRuntime } from "@hypit/render-local";

const DEFAULT_EDIT_DEBOUNCE_MS = 2_500;
const DEFAULT_OPEN_CHECK_DELAY_MS = 1_500;
const COVER_JPEG_QUALITY = 0.85;
/** Small-payload heuristic for detecting near-blank/black 640px JPEG frames without extra decode passes. */
const NEAR_BLACK_JPEG_THRESHOLD_BYTES = 6_144;
const FALLBACK_RICHNESS_RATIO = 1.5;

type ProjectCoverSlot = {
  projectId: ApplicationProjectId;
  readonly root: string;
  liveHost: ProjectHost | undefined;
  unsubscribeHost: (() => void) | undefined;
  dirty: boolean;
  inFlightDirty: boolean;
  usingTempLease: boolean;
  observingAssets: boolean;
  timer: ReturnType<typeof setTimeout> | undefined;
  inFlight: Promise<void> | undefined;
  abort: AbortController | undefined;
  cancelled: boolean;
};

export type CreateProjectCoverCoordinatorOptions = {
  readonly getHost: () => ApplicationHost;
  readonly renderRuntime: LocalRenderRuntime;
  readonly debounceMs?: number;
  readonly initialCheckDelayMs?: number;
};

function isAbortError(error: unknown): boolean {
  return error !== null && typeof error === "object" && (error as { name?: unknown }).name === "AbortError";
}

function isNoRenderClientError(error: unknown): boolean {
  return error !== null && typeof error === "object"
    && (error as { code?: unknown }).code === NO_RENDER_CLIENT_CONNECTED_CODE;
}

function posterExtension(mediaType: string): ProjectCoverExtension | undefined {
  switch (mediaType.toLowerCase()) {
    case "image/jpeg":
    case "image/jpg":
      return ".jpg";
    case "image/png":
      return ".png";
    case "image/webp":
      return ".webp";
    default:
      return undefined;
  }
}

async function readNleSnapshot(project: ProjectHost): Promise<NleProject | undefined> {
  const openService = project.documents.current(nleProjectOwnerProvider, projectTimelineFile);
  if (openService !== undefined) {
    return openService.snapshot().project;
  }
  const timelinePath = join(project.boundary.root, projectTimelineFile);
  const text = await readFile(timelinePath, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    return readNleProject(text);
  } catch {
    return undefined;
  }
}

async function readCanvasSnapshot(project: ProjectHost): Promise<CanvasDocument | undefined> {
  const openCanvas = project.documents.current(canvasOwnerProvider, projectCanvasFile);
  if (openCanvas !== undefined) {
    return openCanvas.service.snapshot().document;
  }
  const canvasPath = join(project.boundary.root, projectCanvasFile);
  const text = await readFile(canvasPath, "utf8").catch(() => undefined);
  if (text === undefined) return undefined;
  try {
    return decodeCanvas(text);
  } catch {
    return undefined;
  }
}

function assetVersionToken(entry: ProjectAssetCatalogEntry): string {
  if (entry.state !== "available") return entry.reference.path;
  if (entry.family !== undefined) {
    return entry.picture?.version ?? entry.audioVersion ?? entry.reference.path;
  }
  return entry.version ?? entry.reference.path;
}

async function rankVisualAssets(
  root: string,
  entries: readonly ProjectAssetCatalogEntry[],
): Promise<readonly ProjectAssetCatalogEntry[]> {
  const visual = entries.filter(
    (entry) => entry.state === "available" && (entry.kind === "image" || entry.kind === "video"),
  );
  if (visual.length === 0) return [];
  const scored = await Promise.all(visual.map(async (entry) => {
    const isPackAsset = entry.reference.path.startsWith("assets/packs/");
    const info = await stat(join(root, entry.reference.path)).catch(() => undefined);
    return {
      entry,
      isPackAsset,
      mtimeMs: info?.mtimeMs ?? 0,
    };
  }));
  scored.sort((a, b) => {
    if (a.isPackAsset !== b.isPackAsset) return a.isPackAsset ? 1 : -1;
    if (b.mtimeMs !== a.mtimeMs) return b.mtimeMs - a.mtimeMs;
    return a.entry.reference.path.localeCompare(b.entry.reference.path);
  });
  return scored.map((item) => item.entry);
}

/**
 * Single-writer internal project cover producer wired at the host composition root.
 *
 * Strictly follows "outside reads, inside produces":
 * - External project listing & `GET /api/projects/:id/cover` never trigger generation.
 * - Only active project internals (opening a ProjectHost, saving `timeline.svml`/`canvas.json`,
 *   or changing `assets/`/`components/`) schedule debounced, content-addressed cover updates.
 * - Short-lived CLI/MCP writes still coalesce into one post-close cover refresh without slowing
 *   commands down, and any pending/in-flight task cancels immediately before unregister/trash/close.
 */
export function createProjectCoverCoordinator(
  options: CreateProjectCoverCoordinatorOptions,
): ApplicationProjectCoverHooks {
  const { getHost, renderRuntime } = options;
  const debounceMs = Math.max(0, options.debounceMs ?? DEFAULT_EDIT_DEBOUNCE_MS);
  const initialCheckDelayMs = Math.max(0, options.initialCheckDelayMs ?? DEFAULT_OPEN_CHECK_DELAY_MS);

  const slots = new Map<string, ProjectCoverSlot>();
  const internalOpenRoots = new Set<string>();
  const compilationCaches = new WeakMap<ProjectHost, NleCompilationCache>();
  let workQueue: Promise<void> = Promise.resolve();
  let closed = false;

  function compilationCacheFor(host: ProjectHost): NleCompilationCache {
    let cache = compilationCaches.get(host);
    if (cache === undefined) {
      cache = new NleCompilationCache();
      compilationCaches.set(host, cache);
    }
    return cache;
  }

  function clearTimer(slot: ProjectCoverSlot): void {
    if (slot.timer !== undefined) {
      clearTimeout(slot.timer);
      slot.timer = undefined;
    }
  }

  function pruneIfIdle(slot: ProjectCoverSlot): void {
    if (
      slot.liveHost === undefined
      && slot.timer === undefined
      && slot.inFlight === undefined
      && !slot.dirty
    ) {
      if (slots.get(slot.root) === slot) slots.delete(slot.root);
    }
  }

  function notifyChanged(slot: ProjectCoverSlot, project: ProjectHost, usedLiveHost: boolean): void {
    if (usedLiveHost) {
      project.notifyCoverChanged();
    } else {
      getHost().notifyProjectCoverChanged(slot.projectId);
    }
  }

  async function tryWritePosterCover(input: {
    readonly slot: ProjectCoverSlot;
    readonly project: ProjectHost;
    readonly usedLiveHost: boolean;
    readonly entry: ProjectAssetCatalogEntry;
    readonly source: "canvas" | "asset";
    readonly existingMeta: ProjectCoverMeta | undefined;
    readonly deferred: "nle" | undefined;
    readonly signal: AbortSignal;
  }): Promise<"written" | "unchanged" | "unsupported"> {
    const { slot, project, usedLiveHost, entry, source, existingMeta, deferred, signal } = input;
    const signature = `${source}:${entry.reference.path}:${assetVersionToken(entry)}`;
    if (
      existingMeta !== undefined
      && existingMeta.source === source
      && existingMeta.signature === signature
      && existingMeta.deferred === deferred
    ) {
      return "unchanged";
    }
    const readPoster = project.assets.views?.readPoster;
    if (readPoster === undefined) return "unsupported";
    const poster = await readPoster.call(project.assets.views, entry.reference.path, signal);
    signal.throwIfAborted();
    const extension = posterExtension(poster.mediaType);
    if (extension === undefined || poster.bytes.byteLength === 0) return "unsupported";
    await writeProjectCoverAtomic(slot.root, {
      bytes: poster.bytes,
      extension,
      source,
      signature,
      ...(deferred === undefined ? {} : { deferred }),
    });
    notifyChanged(slot, project, usedLiveHost);
    return "written";
  }

  async function produceCoverForHost(
    slot: ProjectCoverSlot,
    project: ProjectHost,
    usedLiveHost: boolean,
    signal: AbortSignal,
  ): Promise<void> {
    signal.throwIfAborted();
    const existingMeta = await readProjectCoverMeta(slot.root);
    signal.throwIfAborted();

    let deferredNle: "nle" | undefined;

    // Tier 1: NLE canonical root composition rendered frame (WYSIWYG).
    const nleSnapshot = await readNleSnapshot(project);
    signal.throwIfAborted();
    if (nleSnapshot !== undefined) {
      const plan = planNleCoverFrame(nleSnapshot);
      if (plan !== undefined) {
        try {
          const cache = compilationCacheFor(project);
          const primary = await prepareNleCoverFrame({
            host: project,
            document: projectTimelineFile,
            snapshot: nleSnapshot,
            plan,
            frame: plan.primaryFrame,
            cache,
            signal,
          });
          signal.throwIfAborted();
          const primarySig = `nle:${primary.signature}`;

          if (existingMeta?.source === "nle" && existingMeta.deferred === undefined) {
            if (existingMeta.signature === primarySig) {
              return;
            }
            if (plan.fallbackFrame !== undefined && existingMeta.signature.startsWith(`${primarySig}:`)) {
              const fallback = await prepareNleCoverFrame({
                host: project,
                document: projectTimelineFile,
                snapshot: nleSnapshot,
                plan,
                frame: plan.fallbackFrame,
                cache,
                signal,
              });
              signal.throwIfAborted();
              if (existingMeta.signature === `${primarySig}:${fallback.signature}`) {
                return;
              }
            }
          }

          let chosenBytes = await renderRuntime.captureBackgroundFrame(primary.request, {
            format: "jpg",
            quality: COVER_JPEG_QUALITY,
            signal,
          });
          signal.throwIfAborted();
          let chosenSignature = primarySig;

          if (chosenBytes.byteLength < NEAR_BLACK_JPEG_THRESHOLD_BYTES && plan.fallbackFrame !== undefined) {
            const fallback = await prepareNleCoverFrame({
              host: project,
              document: projectTimelineFile,
              snapshot: nleSnapshot,
              plan,
              frame: plan.fallbackFrame,
              cache,
              signal,
            });
            signal.throwIfAborted();
            const fallbackBytes = await renderRuntime.captureBackgroundFrame(fallback.request, {
              format: "jpg",
              quality: COVER_JPEG_QUALITY,
              signal,
            });
            signal.throwIfAborted();
            if (fallbackBytes.byteLength > chosenBytes.byteLength * FALLBACK_RICHNESS_RATIO) {
              chosenBytes = fallbackBytes;
              chosenSignature = `${primarySig}:${fallback.signature}`;
            }
          }

          await writeProjectCoverAtomic(slot.root, {
            bytes: chosenBytes,
            extension: ".jpg",
            source: "nle",
            signature: chosenSignature,
          });
          notifyChanged(slot, project, usedLiveHost);
          return;
        } catch (error) {
          if (isAbortError(error) || signal.aborted) throw error;
          if (isNoRenderClientError(error)) {
            // Cloud/headless mode without a connected browser worker: fall back to a poster cover
            // marked deferred so the next opened browser session upgrades it to a true NLE render.
            deferredNle = "nle";
          } else {
            // Broken NLE reference/component/media: fall back cleanly to Canvas or Assets poster.
            deferredNle = "nle";
          }
        }
      }
    }

    // Tier 2: Canvas visual output / media node poster (pure FFmpeg, zero browser).
    slot.observingAssets = true;
    let catalog;
    try {
      catalog = await project.assets.observe();
    } finally {
      slot.observingAssets = false;
    }
    signal.throwIfAborted();
    const availableVisualByPath = new Map<string, ProjectAssetCatalogEntry>();
    for (const entry of catalog.entries) {
      if (entry.state === "available" && (entry.kind === "image" || entry.kind === "video")) {
        availableVisualByPath.set(entry.reference.path, entry);
      }
    }

    const canvasSnapshot = await readCanvasSnapshot(project);
    signal.throwIfAborted();
    if (canvasSnapshot !== undefined) {
      const selected = selectCanvasCoverAsset(canvasSnapshot, (path) => availableVisualByPath.has(path));
      const entry = selected === undefined ? undefined : availableVisualByPath.get(selected.path);
      if (entry !== undefined) {
        const outcome = await tryWritePosterCover({
          slot,
          project,
          usedLiveHost,
          entry,
          source: "canvas",
          existingMeta,
          deferred: deferredNle,
          signal,
        });
        if (outcome === "written" || outcome === "unchanged") return;
      }
    }

    // Tier 3: Most recent project visual asset (user assets preferred over adopted library assets).
    const rankedAssets = await rankVisualAssets(slot.root, catalog.entries);
    signal.throwIfAborted();
    for (const entry of rankedAssets.slice(0, 4)) {
      const outcome = await tryWritePosterCover({
        slot,
        project,
        usedLiveHost,
        entry,
        source: "asset",
        existingMeta,
        deferred: deferredNle,
        signal,
      });
      if (outcome === "written" || outcome === "unchanged") return;
    }

    // Tier 4: Truly empty project -> clear stale auto-generated cover (preserving manual/template covers).
    if (deferredNle === undefined) {
      const removed = await clearAutoProjectCover(slot.root);
      if (removed) {
        notifyChanged(slot, project, usedLiveHost);
      }
    }
  }

  function startRefresh(slot: ProjectCoverSlot): void {
    if (closed || slot.cancelled) {
      pruneIfIdle(slot);
      return;
    }
    if (slot.liveHost === undefined && !slot.dirty) {
      pruneIfIdle(slot);
      return;
    }
    const controller = new AbortController();
    const wasDirty = slot.dirty;
    slot.abort = controller;
    slot.inFlightDirty = wasDirty;
    slot.dirty = false;

    const run = async (): Promise<void> => {
      const { signal } = controller;
      if (closed || slot.cancelled || signal.aborted) return;

      let tempLease: ApplicationProjectLease | undefined;
      try {
        let project = slot.liveHost;
        const usedLiveHost = project !== undefined;
        if (project === undefined) {
          if (!wasDirty && !slot.dirty) return;
          slot.usingTempLease = true;
          internalOpenRoots.add(slot.root);
          try {
            tempLease = await getHost().openProject({ root: slot.root });
          } finally {
            internalOpenRoots.delete(slot.root);
          }
          if (closed || slot.cancelled || signal.aborted) return;
          project = tempLease.host;
        }
        await produceCoverForHost(slot, project, usedLiveHost || tempLease !== undefined, signal);
      } catch {
        // Cover production is strictly best-effort and must never disturb editing, CLI, or host lifecycle.
      } finally {
        slot.usingTempLease = false;
        if (tempLease !== undefined) {
          await tempLease.close().catch(() => undefined);
        }
      }
    };

    const queued = workQueue.then(run, run);
    workQueue = queued.then(() => undefined, () => undefined);
    const tracked = queued.finally(() => {
      if (slot.inFlight === tracked) {
        slot.inFlight = undefined;
        slot.inFlightDirty = false;
      }
      if (slot.abort === controller) slot.abort = undefined;
      if (!closed && !slot.cancelled && slot.dirty && slot.timer === undefined) {
        schedule(slot, debounceMs);
        return;
      }
      pruneIfIdle(slot);
    });
    slot.inFlight = tracked;
  }

  function schedule(slot: ProjectCoverSlot, delayMs: number): void {
    if (closed || slot.cancelled) return;
    clearTimer(slot);
    if (slot.inFlight !== undefined && slot.dirty) {
      slot.abort?.abort(new DOMException("Superseded by newer project edit.", "AbortError"));
    }
    const timer = setTimeout(() => {
      if (slot.timer === timer) slot.timer = undefined;
      if (closed || slot.cancelled) {
        pruneIfIdle(slot);
        return;
      }
      if (slot.inFlight !== undefined) {
        // Still draining an aborted run; its `finally` handler will re-schedule if `slot.dirty`.
        return;
      }
      startRefresh(slot);
    }, delayMs);
    timer.unref();
    slot.timer = timer;
  }

  async function cancelSlot(slot: ProjectCoverSlot): Promise<void> {
    slot.cancelled = true;
    slot.dirty = false;
    clearTimer(slot);
    slot.abort?.abort(new DOMException("Project cover generation cancelled.", "AbortError"));
    const pending = slot.inFlight;
    if (pending !== undefined) {
      await pending.catch(() => undefined);
    }
    if (slot.liveHost === undefined && slots.get(slot.root) === slot) {
      slots.delete(slot.root);
    }
  }

  return {
    onProjectOpened(projectId, host) {
      const root = host.boundary.root;
      if (closed) {
        return undefined;
      }
      const isInternalOpen = internalOpenRoots.has(root);
      let slot = slots.get(root);
      if (slot === undefined) {
        slot = {
          projectId,
          root,
          liveHost: host,
          unsubscribeHost: undefined,
          dirty: false,
          inFlightDirty: false,
          usingTempLease: false,
          observingAssets: false,
          timer: undefined,
          inFlight: undefined,
          abort: undefined,
          cancelled: false,
        };
        slots.set(root, slot);
      } else {
        slot.projectId = projectId;
        slot.liveHost = host;
        slot.cancelled = false;
      }

      const activeSlot = slot;
      const unsubscribe = host.subscribe((event) => {
        if (closed || activeSlot.cancelled) return;
        if (event.kind === "document.saved") {
          if (event.path === projectTimelineFile || event.path === projectCanvasFile) {
            activeSlot.dirty = true;
            schedule(activeSlot, debounceMs);
          }
          return;
        }
        if (event.kind === "media.catalog") {
          if (activeSlot.observingAssets) return;
          if (event.entries !== undefined && event.entries.length === 0) return;
          activeSlot.dirty = true;
          schedule(activeSlot, debounceMs);
          return;
        }
        if (event.kind === "components.changed") {
          activeSlot.dirty = true;
          schedule(activeSlot, debounceMs);
        }
      });
      activeSlot.unsubscribeHost = unsubscribe;

      // Schedule one lightweight freshness check while the project is open (skipped for internal post-close refreshes).
      if (!isInternalOpen && activeSlot.timer === undefined && activeSlot.inFlight === undefined) {
        schedule(activeSlot, initialCheckDelayMs);
      }

      return () => {
        unsubscribe();
        if (activeSlot.unsubscribeHost === unsubscribe) activeSlot.unsubscribeHost = undefined;
        const wasLive = activeSlot.liveHost === host;
        if (wasLive) activeSlot.liveHost = undefined;
        if (wasLive && activeSlot.inFlight !== undefined && !activeSlot.usingTempLease) {
          if (activeSlot.inFlightDirty) activeSlot.dirty = true;
          activeSlot.abort?.abort(new DOMException("Project closed during cover generation.", "AbortError"));
        }
        if (!activeSlot.dirty) {
          clearTimer(activeSlot);
        }
        pruneIfIdle(activeSlot);
      };
    },

    async cancelProject(_projectId, root) {
      const slot = slots.get(root);
      if (slot === undefined) return;
      await cancelSlot(slot);
    },

    activeCount() {
      let active = 0;
      for (const slot of slots.values()) {
        if (slot.inFlight !== undefined) active += 1;
      }
      return active;
    },

    async close() {
      closed = true;
      const all = [...slots.values()];
      await Promise.allSettled(all.map((slot) => cancelSlot(slot)));
      slots.clear();
    },
  };
}
