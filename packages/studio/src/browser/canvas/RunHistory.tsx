import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowLeft, ArrowRight, AudioLines, Check, CircleAlert, CircleOff, Clock3, Download, Expand, Film,
  Image, LoaderCircle, RotateCw, Square, X,
} from "lucide-react";
import type { CanvasDocument, CanvasNode } from "@hypit/canvas";
import type { InvocationAddress } from "@hypit/execution";
import { mediaFileExtension } from "@hypit/media";
import { useCanvasT } from "./i18n.js";
import {
  CardAudio, formatDuration, HistoryAudioPlay, HistoryVideoThumb, LightboxImage, LightboxVideo, type MediaMeta,
} from "./MediaPlayer.js";
import { expandMotion, sidePanelMotion, softEase } from "./motion.js";
import { useSidePanelSide } from "./NodePanel.js";
import { fieldLabel, mediaName, MediaPreview, resolveMediaAssetPreview } from "./presentation.js";
import { currentMedia, runsEpoch, sameMedia, useCanvasSession, useCanvasSessionClient, type CanvasSessionClient, type History, type Recipe } from "./session.js";
import { Dialog, IconButton } from "./ui.js";
import { nodeTitle, type CanvasBoardCatalog as Catalog } from "@hypit/canvas/board";

export type RunEntries = History["runs"];
export type MediaCandidate = History["files"][number];
export const emptyHistory = { runs: [], files: [] } satisfies Pick<History, "runs" | "files">;
export const activePhases = new Set(["received", "queued", "submitting", "running", "collecting"]);
const runKey = (address: InvocationAddress) => address.environment + "/" + address.invocation;
const sameAddress = (a: InvocationAddress | undefined, b: InvocationAddress | undefined) =>
  a !== undefined && b !== undefined && a.environment === b.environment && a.invocation === b.invocation;
export const candidateKey = (entry: MediaCandidate) => entry.media.path;

const clampAspect = (aspect: number) => Math.max(9 / 16, Math.min(21 / 9, aspect));

function formatMetaSummary(meta?: MediaMeta): string | undefined {
  if (!meta) return undefined;
  const parts: string[] = [];
  if (meta.width && meta.height) parts.push(`${meta.width}×${meta.height}`);
  if (meta.duration !== undefined && Number.isFinite(meta.duration) && meta.duration > 0) {
    parts.push(formatDuration(meta.duration));
  }
  return parts.length ? parts.join(" / ") : undefined;
}

function deriveNodeFiles(
  board: CanvasDocument,
  nodeId: string,
  byPath: ReadonlyMap<string, Catalog["media"]["entries"][number]>,
): MediaCandidate[] {
  const result = board.results[nodeId];
  const outputs = result?.outputs;
  if (outputs === undefined || outputs.length === 0) return [];
  const current = result?.current;
  const rawFiles = outputs.map((output, index) => {
    const entry = byPath.get(output.media.path);
    const state = entry === undefined ? "missing" as const : entry.state;
    const name = entry !== undefined && entry.state !== "invalid"
      ? entry.displayName
      : (output.media.path.split("/").at(-1) ?? output.media.path).replace(/\.media\.json$/u, "");
    const mediaType = entry !== undefined && entry.state !== "invalid" ? entry.mediaType : undefined;
    const publishedAt = output.createdAt ?? (entry !== undefined && entry.state !== "invalid" ? entry.adoptedAt : undefined);
    return {
      index,
      file: {
        media: output.media,
        name,
        state,
        ...(mediaType === undefined ? {} : { mediaType }),
        ...(publishedAt === undefined ? {} : { publishedAt }),
        ...(output.model === undefined ? {} : { model: output.model }),
        inUse: current?.kind === "media" && sameMedia(current.media, output.media),
      },
    };
  });
  rawFiles.sort((first, second) => {
    const timeCmp = (second.file.publishedAt ?? "").localeCompare(first.file.publishedAt ?? "");
    if (timeCmp !== 0) return timeCmp;
    return first.file.publishedAt !== undefined ? first.index - second.index : second.index - first.index;
  });
  return rawFiles.map(item => item.file);
}

/**
 * Run history per card. Completed outputs (`files`) are derived locally from `board.results[id].outputs`
 * and Project Media with zero HTTP round-trips; backend `histories` observation is queried only for
 * recipe nodes that currently have in-flight `pending` invocations.
 */
export function useRunEntries(board: CanvasDocument, catalog: Catalog) {
  const session = useCanvasSessionClient();
  const { epochs } = useCanvasSession();
  const [runsByNode, setRunsByNode] = useState<Readonly<Record<string, RunEntries>>>({});
  const [poll, setPoll] = useState(0);
  const refresh = useCallback(() => setPoll(value => value + 1), []);
  const read = useRef(new Map<string, string>());
  const polling = useRef(new Set<string>());
  const pendingNodes = Object.keys(board.results).filter(id =>
    (board.results[id]?.pending?.length ?? 0) > 0
    && board.nodes.some(node => node.id === id && "recipe" in node));
  const readKey = JSON.stringify([poll, pendingNodes.map(id => [id, runsEpoch(epochs, id)])]);
  useEffect(() => {
    const [, keyed] = JSON.parse(readKey) as [number, [string, string][]];
    if (!keyed.length) { setRunsByNode({}); read.current.clear(); polling.current.clear(); return; }
    const ids = new Set(keyed.map(([id]) => id));
    for (const id of [...read.current.keys()]) if (!ids.has(id)) read.current.delete(id);
    let active = true, timer: number | undefined;
    const loading = new Set<string>();
    const needsPoll = (runs: RunEntries | undefined) => {
      if (runs === undefined || runs.length === 0) return true;
      return runs.some(run => activePhases.has(run.phase) || run.phase === "complete");
    };
    const load = async (targets: readonly string[]) => {
      for (const id of targets) loading.add(id);
      let resolved: readonly (readonly [string, RunEntries | undefined])[];
      try {
        const batch = await session.observe({ kind: "histories", nodes: targets });
        resolved = batch.kind === "histories"
          ? targets.map(id => [id, batch.entries[id]?.runs ?? []] as const)
          : targets.map(id => [id, []] as const);
      } catch {
        resolved = targets.map(id => [id, undefined] as const);
      }
      if (!active) return;
      loading.clear();
      setRunsByNode(previous => {
        const next: Record<string, RunEntries> = {};
        for (const id of ids) next[id] = previous[id] ?? [];
        for (const [id, runs] of resolved) if (runs !== undefined) next[id] = runs;
        return next;
      });
      polling.current = new Set(resolved.filter(([, runs]) => needsPoll(runs)).map(([id]) => id));
      if (polling.current.size > 0) {
        timer = window.setTimeout(() => void load([...polling.current]), document.visibilityState === "visible" ? 3000 : 12000);
      }
    };
    const fresh = keyed.filter(([id, key]) => read.current.get(id) !== key || polling.current.has(id)).map(([id, key]) => {
      read.current.set(id, key);
      return id;
    });
    if (fresh.length > 0) void load(fresh);
    return () => { active = false; clearTimeout(timer); for (const id of loading) read.current.delete(id); };
  }, [session, readKey]);

  const entries = useMemo<Readonly<Record<string, Pick<History, "runs" | "files">>>>(() => {
    const byPath = new Map(catalog.media.entries.map(entry => [entry.reference.path, entry]));
    const combined: Record<string, Pick<History, "runs" | "files">> = {};
    for (const node of board.nodes) {
      if (!("recipe" in node)) continue;
      const result = board.results[node.id];
      const runs = runsByNode[node.id] ?? [];
      if (result === undefined && runs.length === 0) continue;
      combined[node.id] = {
        files: deriveNodeFiles(board, node.id, byPath),
        runs,
      };
    }
    return combined;
  }, [board, catalog.media.entries, runsByNode]);

  return { entries, refresh };
}

export function downloadCandidate(session: CanvasSessionClient, entry: MediaCandidate) {
  try {
    const mediaType = entry.mediaType ?? "application/octet-stream";
    const url = session.assetMediaUrl({ path: entry.media.path, variant: "original" });
    const extension = mediaFileExtension(mediaType)
      ?? mediaType.split("/").at(-1)?.split("+")[0] ?? "bin";
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = entry.name.endsWith("." + extension) ? entry.name : entry.name + "." + extension;
    anchor.click();
  } catch (error) { session.report(error); }
}

function LightboxCandidateView({ entry, catalog, fallbackAspect, onMeta }: {
  entry: MediaCandidate; catalog: Catalog; fallbackAspect?: number | undefined;
  onMeta?: (meta: MediaMeta) => void;
}) {
  const session = useCanvasSessionClient();
  const mediaType = entry.mediaType ?? "image/*";
  const resolved = entry.state === "available"
    ? resolveMediaAssetPreview(session.projectId, entry.media.path, catalog)
    : undefined;
  const Fallback = mediaType.startsWith("audio/") ? AudioLines : mediaType.startsWith("video/") ? Film : Image;
  if (!resolved) return <span className="candidate-media-fallback"><Fallback size={20}/></span>;
  if (resolved.mediaType.startsWith("audio/")) {
    return <div className="lightbox-audio-wrap">
      <CardAudio src={resolved.originalUrl} initialDuration={resolved.durationSeconds}
        waveformSource={resolved.waveformSource} title={entry.name} keyboardSpace onMeta={onMeta}/>
    </div>;
  }
  if (resolved.mediaType.startsWith("video/")) {
    return <LightboxVideo src={resolved.originalUrl} title={entry.name} fallbackAspect={fallbackAspect ?? 16 / 9} onMeta={onMeta}/>;
  }
  return <LightboxImage src={resolved.originalUrl} title={entry.name} onMeta={onMeta}/>;
}

function FilmstripButton({ entry, catalog, active, picked, versionIndex, fallbackAspect, onSelect }: {
  entry: MediaCandidate; catalog: Catalog; active: boolean; picked: boolean; versionIndex: number;
  fallbackAspect: number; onSelect: () => void;
}) {
  const session = useCanvasSessionClient();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const isAudio = entry.mediaType?.startsWith("audio/") === true;
  const resolved = !isAudio && entry.state === "available"
    ? resolveMediaAssetPreview(session.projectId, entry.media.path, catalog)
    : undefined;
  const [aspect, setAspect] = useState<number>();

  useEffect(() => {
    if (active) buttonRef.current?.scrollIntoView({ inline: "center", block: "nearest", behavior: "smooth" });
  }, [active]);

  const effectiveAspect = clampAspect(aspect ?? fallbackAspect);
  const thumbWidth = isAudio ? 68 : Math.round(Math.max(34, Math.min(88, 52 * effectiveAspect)));

  return <button ref={buttonRef} type="button" className={isAudio ? "is-audio" : undefined}
    style={{ width: thumbWidth, flexBasis: thumbWidth }}
    aria-label={entry.name} aria-pressed={active} onClick={onSelect}>
    {isAudio ? <span className="candidate-filmstrip-audio"><AudioLines size={13}/><span>#{versionIndex}</span></span>
      : resolved ? <MediaPreview resource={{ url: resolved.posterUrl, mediaType: resolved.mediaType }} title={entry.name} className="graph-candidate-preview" onAspect={setAspect}/>
      : <span className="candidate-media-fallback">{entry.mediaType?.startsWith("video/") ? <Film size={15}/> : <Image size={15}/>}</span>}
    {picked && <span className="candidate-filmstrip-active" aria-hidden="true"><Check size={10}/></span>}
  </button>;
}

/**
 * Full-screen Lightbox opened by double-clicking any node or from the node toolbar / history strip.
 * Supports browsing all flat history files for recipe nodes or inspecting a Project Media node.
 */
export function MediaLightbox({ node, catalog, document: board, files, defaultAspect, initialKey, revision, busy, close }: {
  node: CanvasNode; catalog: Catalog; document: CanvasDocument; files: readonly MediaCandidate[];
  defaultAspect?: number | undefined; initialKey?: string | undefined; revision: string; busy: boolean; close: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const isRecipe = "recipe" in node;
  const current = isRecipe ? currentMedia(board.results[node.id]?.current) : undefined;
  const defaultIndex = isRecipe
    ? Math.max(0, files.findIndex(item => initialKey ? candidateKey(item) === initialKey : current ? sameMedia(current, item.media) : false))
    : 0;
  const [index, setIndex] = useState(defaultIndex);
  const [meta, setMeta] = useState<MediaMeta>();
  const reduced = useReducedMotion();
  const clampedIndex = Math.min(index, Math.max(0, files.length - 1));
  const entry = isRecipe ? files[clampedIndex] : undefined;
  const directMedia = !isRecipe ? resolveMediaAssetPreview(session.projectId, node.media.path, catalog) : undefined;
  const title = entry?.name ?? nodeTitle(node, catalog.models);

  const isAudio = isRecipe
    ? (node.media === "audio" || entry?.mediaType?.startsWith("audio/") === true)
    : directMedia?.mediaType.startsWith("audio/") === true;

  useEffect(() => { setMeta(undefined); }, [clampedIndex, node.id]);

  useEffect(() => {
    if (!isRecipe || files.length <= 1) return;
    const onKey = (event: KeyboardEvent) => {
      if ((event.target as Element | null)?.closest("input, textarea, [contenteditable]")) return;
      if (event.key === "ArrowLeft") { event.preventDefault(); setIndex(value => Math.max(0, value - 1)); }
      if (event.key === "ArrowRight") { event.preventDefault(); setIndex(value => Math.min(files.length - 1, value + 1)); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [isRecipe, files.length]);

  const choose = (item: MediaCandidate) => {
    void session.operate(
      sameMedia(current, item.media)
        ? { kind: "result.clear", node: node.id, expectedRevision: revision }
        : { kind: "result.select", node: node.id, media: item.media, expectedRevision: revision },
    ).catch(() => {});
  };

  const removeRecord = (item: MediaCandidate) => {
    void session.operate({ kind: "result.remove", node: node.id, media: item.media, expectedRevision: revision }).catch(() => {});
  };

  const metaSummary = formatMetaSummary(meta);
  const filmstripFallback = defaultAspect ?? (isRecipe && node.media === "video" ? 16 / 9 : 1);

  return <Dialog title={title} close={close} lightbox className={isAudio ? "is-audio" : undefined}
    headerExtra={<span className="lightbox-header-meta">
      {metaSummary && <span className="lightbox-spec">{metaSummary}</span>}
      {isRecipe && files.length > 0 && <span className="lightbox-counter">{clampedIndex + 1} / {files.length}</span>}
    </span>}>
    <div className={`candidate-stage${isAudio ? " is-audio" : ""}`}>
      {isRecipe && files.length > 1
        ? <IconButton label={t("history.previousResult")} disabled={clampedIndex <= 0} onClick={() => setIndex(value => Math.max(0, value - 1))}><ArrowLeft size={18}/></IconButton>
        : <span/>}
      <div className="candidate-stage-media">
        {isRecipe && entry ? <AnimatePresence mode="wait" initial={false}>
          <motion.div key={candidateKey(entry)} className="candidate-stage-frame"
            initial={{ opacity: 0, scale: reduced ? 1 : .985 }}
            animate={{ opacity: 1, scale: 1 }}
            exit={{ opacity: 0, scale: reduced ? 1 : .985 }}
            transition={{ duration: reduced ? 0 : .14, ease: softEase }}>
            <LightboxCandidateView entry={entry} catalog={catalog} fallbackAspect={defaultAspect} onMeta={setMeta}/>
          </motion.div>
        </AnimatePresence>
          : !isRecipe && directMedia
            ? <div className="candidate-stage-frame">
              {directMedia.mediaType.startsWith("audio/")
                ? <div className="lightbox-audio-wrap"><CardAudio src={directMedia.originalUrl} initialDuration={directMedia.durationSeconds}
                  waveformSource={directMedia.waveformSource} title={title} keyboardSpace onMeta={setMeta}/></div>
                : directMedia.mediaType.startsWith("video/")
                  ? <LightboxVideo src={directMedia.originalUrl} title={title} fallbackAspect={defaultAspect ?? 16 / 9} onMeta={setMeta}/>
                  : <LightboxImage src={directMedia.originalUrl} title={title} onMeta={setMeta}/>}
            </div>
            : <span className="candidate-media-fallback">{t("history.noPreview")}</span>}
      </div>
      {isRecipe && files.length > 1
        ? <IconButton label={t("history.nextResult")} disabled={clampedIndex >= files.length - 1} onClick={() => setIndex(value => Math.min(files.length - 1, value + 1))}><ArrowRight size={18}/></IconButton>
        : <span/>}
    </div>
    {isRecipe && files.length > 1 && <div className="candidate-filmstrip">
      {files.map((item, i) => <FilmstripButton key={candidateKey(item)} entry={item} catalog={catalog}
        active={i === clampedIndex} picked={sameMedia(current, item.media)}
        versionIndex={files.length - i} fallbackAspect={filmstripFallback}
        onSelect={() => setIndex(i)}/>)}
    </div>}
    {entry && <div className="candidate-viewer-footer">
      <div className="canvas-run-actions">
        <button type="button" className={`button${sameMedia(current, entry.media) ? "" : " neutral-primary"}`}
          disabled={busy || (!sameMedia(current, entry.media) && entry.state !== "available")}
          onClick={() => choose(entry)}>
          <Check size={14}/>{sameMedia(current, entry.media) ? t("history.inUseClickToClear") : t("history.useOutput")}
        </button>
        {entry.state === "available" && <button type="button" className="button" onClick={() => void downloadCandidate(session, entry)}>
          <Download size={14}/>{t("history.exportAsset")}
        </button>}
        <button type="button" className="button" disabled={busy} onClick={() => removeRecord(entry)}>
          <X size={14}/>{t("history.removeRun")}
        </button>
      </div>
    </div>}
  </Dialog>;
}

function HistoryAudioRow({ entry, catalog, picked, playable, versionIndex, busy, onSelect, onOpenLightbox, onRemove }: {
  entry: MediaCandidate; catalog: Catalog; picked: boolean; playable: boolean; versionIndex: number; busy: boolean;
  onSelect: () => void; onOpenLightbox: () => void; onRemove: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const resolved = entry.state === "available"
    ? resolveMediaAssetPreview(session.projectId, entry.media.path, catalog)
    : undefined;
  const [probedDuration, setProbedDuration] = useState<number>();
  const duration = resolved?.durationSeconds ?? probedDuration;

  return <div className={`history-audio-row${picked ? " is-picked" : ""}`}>
    <HistoryAudioPlay src={resolved?.originalUrl} title={entry.name} active={picked} onDuration={setProbedDuration}/>
    <button type="button" className="history-audio-main" aria-label={entry.name} aria-pressed={picked}
      onClick={onSelect} onDoubleClick={onOpenLightbox}>
      <span className="history-audio-meta">
        <span className="history-audio-name">{entry.name}</span>
        <span className="history-audio-ver">
          {duration !== undefined ? `${formatDuration(duration)} / ` : ""}#{versionIndex}
        </span>
      </span>
    </button>
    <div className="history-audio-actions" onClick={event => event.stopPropagation()}>
      {playable && <>
        <IconButton label={t("node.preview")} onClick={onOpenLightbox}><Expand size={12}/></IconButton>
        <IconButton label={t("history.exportAsset")} onClick={() => void downloadCandidate(session, entry)}><Download size={12}/></IconButton>
      </>}
      <IconButton label={t("history.removeRun")} disabled={busy} onClick={onRemove}><X size={12}/></IconButton>
    </div>
  </div>;
}

function HistoryVisualTile({ entry, catalog, picked, playable, versionIndex, fallbackAspect, busy,
  onSelect, onOpenLightbox, onRemove }: {
  entry: MediaCandidate; catalog: Catalog; picked: boolean; playable: boolean; versionIndex: number;
  fallbackAspect: number; busy: boolean;
  onSelect: () => void; onOpenLightbox: () => void; onRemove: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const isVideo = entry.mediaType?.startsWith("video/") === true;
  const resolved = entry.state === "available"
    ? resolveMediaAssetPreview(session.projectId, entry.media.path, catalog)
    : undefined;
  const [hovered, setHovered] = useState(false);
  const [loadedAspect, setLoadedAspect] = useState<number>();
  const [probedDuration, setProbedDuration] = useState<number>();
  const duration = resolved?.durationSeconds ?? probedDuration;

  const handleAspect = (ratio: number) => {
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    setLoadedAspect(ratio);
  };

  const aspect = clampAspect(loadedAspect ?? fallbackAspect);
  const isLandscape = aspect > 1.15;

  return <div className={`history-file-card${picked ? " is-picked" : ""}${isLandscape ? " is-span-full" : ""}`}
    onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
    <button type="button" className="history-file-tile" aria-label={entry.name} aria-pressed={picked}
      onClick={onSelect} onDoubleClick={onOpenLightbox}>
      <span className="history-file-media" style={{ aspectRatio: String(aspect) }}>
        {!resolved ? <span className="candidate-media-fallback">{isVideo ? <Film size={18}/> : <Image size={18}/>}</span>
          : isVideo
            ? <HistoryVideoThumb src={resolved.originalUrl} posterSrc={resolved.posterUrl} title={entry.name} hovered={hovered} onAspect={handleAspect} onDuration={setProbedDuration}/>
            : <MediaPreview resource={{ url: resolved.posterUrl, mediaType: resolved.mediaType }} title={entry.name} className="graph-candidate-preview" onAspect={handleAspect}/>}
      </span>
      {picked && <span className="history-file-check" aria-label={t("history.activeOutput")}><Check size={11}/></span>}
      <span className="history-file-badge">
        {isVideo && <Film size={10}/>}
        #{versionIndex}
      </span>
      {isVideo && duration !== undefined && <span className="history-file-duration">{formatDuration(duration)}</span>}
    </button>
    <div className="history-file-actions" onClick={event => event.stopPropagation()}>
      {playable && <>
        <IconButton label={t("node.preview")} onClick={onOpenLightbox}><Expand size={12}/></IconButton>
        <IconButton label={t("history.exportAsset")} onClick={() => void downloadCandidate(session, entry)}><Download size={12}/></IconButton>
      </>}
      <IconButton label={t("history.removeRun")} disabled={busy} onClick={onRemove}><X size={12}/></IconButton>
    </div>
  </div>;
}

/**
 * The Node History Strip docks beside the node card so the bottom
 * Composer remains unobstructed. Single-click selects directly (`result.select`); clicking an active
 * run tile follows that invocation (`result.follow`); double-click opens the full-screen Lightbox.
 * Removing a history entry (`result.remove`) removes only the record in `canvas.json` and never
 * deletes project media files in `assets/`.
 */
export function NodeHistoryStrip({ node, catalog, document: board, entries, files, defaultAspect, revision, busy, refresh, close, onOpenLightbox, onRetry }: {
  node: Recipe; catalog: Catalog; document: CanvasDocument; entries: RunEntries; files: readonly MediaCandidate[];
  defaultAspect?: number | undefined; revision: string; busy: boolean; refresh: () => void; close: () => void;
  onOpenLightbox: (key?: string) => void; onRetry?: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const reduced = useReducedMotion();
  const side = useSidePanelSide();
  const currentResult = board.results[node.id]?.current;
  const lastFailure = board.results[node.id]?.lastFailure;
  const current = currentMedia(currentResult);
  const followedAddress = currentResult?.kind === "invocation" ? currentResult.address : undefined;
  const nonCompleteRuns = entries.toReversed().filter(run => run.phase !== "complete");
  const activeRuns = nonCompleteRuns.filter(run => activePhases.has(run.phase));
  const problemRuns = nonCompleteRuns.filter(run => !activePhases.has(run.phase));
  const selectedEntry = current ? files.find(entry => sameMedia(current, entry.media)) : undefined;
  const unavailable = current !== undefined && (selectedEntry === undefined || selectedEntry.state !== "available");
  const isAudioNode = node.media === "audio";
  const fallbackAspect = defaultAspect ?? (node.media === "video" ? 16 / 9 : 1);

  const selectResult = (entry: MediaCandidate) => {
    if (busy || sameMedia(current, entry.media)) return;
    void session.operate({ kind: "result.select", node: node.id, media: entry.media, expectedRevision: revision }).catch(() => {});
  };

  const removeResult = (entry: MediaCandidate) => {
    if (busy) return;
    void session.operate({ kind: "result.remove", node: node.id, media: entry.media, expectedRevision: revision }).catch(() => {});
  };

  const followRun = (address: InvocationAddress) => {
    if (busy || sameAddress(followedAddress, address)) return;
    void session.operate({ kind: "result.follow", node: node.id, address, expectedRevision: revision }).catch(() => {});
  };

  const clearSelection = () => {
    if (busy || !currentResult) return;
    void session.operate({ kind: "result.clear", node: node.id, expectedRevision: revision }).catch(() => {});
  };

  return <motion.section className="node-history-strip" aria-label={t("history.generationHistory")}
    {...sidePanelMotion(reduced, side)}>
    <header className="node-history-header">
      <div className="node-history-title">
        {activeRuns.length > 0 && <span className="history-live-dot" aria-hidden="true"/>}
        <strong>{t("history.title")}</strong>
        <span className="node-history-count">{files.length}</span>
      </div>
      <div className="node-history-header-actions">
        {current && <IconButton label={t("history.clearSelection")} disabled={busy} onClick={clearSelection}><CircleOff size={13}/></IconButton>}
        <IconButton label={t("common.close")} onClick={close}><X size={14}/></IconButton>
      </div>
    </header>

    <div className="node-history-scroll">
      {unavailable && <div className="history-notice">
        <div className="history-notice-copy">
          <strong>{selectedEntry?.name ?? mediaName(current.path)}</strong>
          <small>{t("history.selectedUnavailable")}</small>
        </div>
        <button type="button" className="button" disabled={busy} onClick={clearSelection}>{t("common.clear")}</button>
      </div>}

      <AnimatePresence initial={false}>{(activeRuns.length > 0 || problemRuns.length > 0 || lastFailure !== undefined) && <motion.div key="runs" className="history-runs-stack" {...expandMotion(reduced)}>
        <AnimatePresence initial={false}>{activeRuns.map(run => {
          const followed = sameAddress(followedAddress, run.address);
          const Icon = run.phase === "queued" ? Clock3 : LoaderCircle;
          return <motion.div key={runKey(run.address)} className="history-run-item" {...expandMotion(reduced)}>
            <div className={`history-run-tile is-active${followed ? " is-followed" : ""}`}
              role="button" tabIndex={0} aria-pressed={followed}
              title={followed ? t("history.shownOnCard") : t("history.clickToWatch")}
              onClick={() => followRun(run.address)}
              onKeyDown={event => { if (event.key === "Enter" || event.key === " ") { event.preventDefault(); followRun(run.address); } }}>
              <div className="history-run-sheen" aria-hidden="true"/>
              <div className="history-run-row">
                <Icon size={13} className={run.phase !== "queued" ? "spinning" : undefined} aria-hidden="true"/>
                <strong className="history-run-phase">{fieldLabel(run.phase)}</strong>
                {run.observation?.progress && <span className="history-run-progress">{run.observation.progress}</span>}
                <button type="button" className="history-run-action"
                  aria-label={run.phase === "queued" ? t("run.cancelQueued") : t("run.stopGenerating")}
                  title={run.phase === "queued" ? t("run.cancelQueued") : t("run.stopGenerating")}
                  onClick={event => { event.stopPropagation(); void session.cancel(node.id, run.address).then(refresh).catch(session.report); }}>
                  <Square size={10}/>
                </button>
              </div>
              {!followed && <span className="history-run-hint">{t("history.clickToFollow")}</span>}
            </div>
          </motion.div>;
        })}

        {lastFailure !== undefined && <motion.div key={`last-failure-${lastFailure.at}`} className="history-run-item" {...expandMotion(reduced)}>
          <div className="history-run-tile is-problem">
            <div className="history-run-row">
              <CircleAlert size={13} className="canvas-error-text" aria-hidden="true"/>
              <strong className="history-run-phase canvas-error-text">{fieldLabel(lastFailure.phase)}</strong>
              <div className="history-run-controls">
                {onRetry && <button type="button" className="history-run-action" disabled={busy}
                  aria-label={t("common.retry")} title={t("common.retry")}
                  onClick={event => { event.stopPropagation(); onRetry(); }}>
                  <RotateCw size={11}/>
                </button>}
                <button type="button" className="history-run-action" disabled={busy}
                  aria-label={t("history.dismissRun")} title={t("history.dismissRun")}
                  onClick={event => {
                    event.stopPropagation();
                    void session.operate({ kind: "result.clear", node: node.id, expectedRevision: revision }).catch(() => {});
                  }}>
                  <X size={12}/>
                </button>
              </div>
            </div>
            <p className="history-run-issue" title={lastFailure.message}>{lastFailure.message}</p>
          </div>
        </motion.div>}

        {problemRuns.map(run => {
          const followed = sameAddress(followedAddress, run.address);
          return <motion.div key={runKey(run.address)} className="history-run-item" {...expandMotion(reduced)}>
            <div className={`history-run-tile is-problem${followed ? " is-followed" : ""}`}>
              <div className="history-run-row">
                <CircleAlert size={13} className="canvas-error-text" aria-hidden="true"/>
                <strong className="history-run-phase canvas-error-text">{fieldLabel(run.phase)}</strong>
                <div className="history-run-controls">
                  {onRetry && <button type="button" className="history-run-action" disabled={busy}
                    aria-label={t("common.retry")} title={t("common.retry")}
                    onClick={event => { event.stopPropagation(); onRetry(); }}>
                    <RotateCw size={11}/>
                  </button>}
                  <button type="button" className="history-run-action" disabled={busy}
                    aria-label={t("history.dismissRun")} title={t("history.dismissRun")}
                    onClick={event => {
                      event.stopPropagation();
                      void session.operate({ kind: "result.detach", node: node.id, address: run.address, expectedRevision: revision }).then(refresh).catch(() => {});
                    }}>
                    <X size={12}/>
                  </button>
                </div>
              </div>
              {run.issue && <p className="history-run-issue" title={run.issue}>{run.issue}</p>}
            </div>
          </motion.div>;
        })}</AnimatePresence>
      </motion.div>}</AnimatePresence>

      {!nonCompleteRuns.length && lastFailure === undefined && !files.length && <p className="candidate-empty">{t("history.empty")}</p>}

      {files.length > 0 && <div className={`history-file-grid${isAudioNode ? " is-audio" : ""}`}>
        {files.map((entry, idx) => {
          const key = candidateKey(entry);
          const picked = sameMedia(current, entry.media);
          const playable = Boolean(entry.state === "available" && entry.mediaType && /^(image|video|audio)\//u.test(entry.mediaType));
          const isAudio = isAudioNode || entry.mediaType?.startsWith("audio/") === true;
          const versionIndex = files.length - idx;

          if (isAudio) {
            return <HistoryAudioRow key={key} entry={entry} catalog={catalog} picked={picked} playable={playable}
              versionIndex={versionIndex} busy={busy}
              onSelect={() => selectResult(entry)} onOpenLightbox={() => onOpenLightbox(key)}
              onRemove={() => removeResult(entry)}/>;
          }

          return <HistoryVisualTile key={key} entry={entry} catalog={catalog} picked={picked} playable={playable}
            versionIndex={versionIndex} fallbackAspect={fallbackAspect} busy={busy}
            onSelect={() => selectResult(entry)} onOpenLightbox={() => onOpenLightbox(key)}
            onRemove={() => removeResult(entry)}/>;
        })}
      </div>}
    </div>
  </motion.section>;
}
