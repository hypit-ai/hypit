import { useCallback, useEffect, useRef, useState } from "react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowLeft, ArrowRight, AudioLines, Check, CircleAlert, CircleOff, Clock3, Download, Expand, Film,
  FolderPlus, Image, LoaderCircle, RotateCw, Square, X,
} from "lucide-react";
import type { CanvasDocument, CanvasNode } from "@hypit/canvas";
import type { InvocationAddress } from "@hypit/execution";
import { useCanvasT } from "./i18n.js";
import {
  CardAudio, formatDuration, HistoryAudioPlay, HistoryVideoThumb, LightboxImage, LightboxVideo, type MediaMeta,
} from "./MediaPlayer.js";
import { expandMotion, sidePanelMotion, softEase } from "./motion.js";
import { useSidePanelSide } from "./NodePanel.js";
import { fieldLabel, MediaPreview, resolveMediaAssetPreview, resolveOutputPreview } from "./presentation.js";
import { currentSelection, runsEpoch, selectionIs, useCanvasSession, useCanvasSessionClient, type CanvasSessionClient, type History, type Recipe } from "./session.js";
import { Dialog, IconButton } from "./ui.js";
import { nodeTitle, type CanvasBoardCatalog as Catalog } from "@hypit/canvas/board";

export type RunEntries = History["runs"];
export type MediaCandidate = History["files"][number];
export const emptyHistory = { runs: [], files: [] } satisfies Pick<History, "runs" | "files">;
export const activePhases = new Set(["received", "queued", "submitting", "running", "collecting"]);
const runKey = (address: InvocationAddress) => address.environment + "/" + address.invocation;
const sameAddress = (a: InvocationAddress | undefined, b: InvocationAddress | undefined) =>
  a !== undefined && b !== undefined && a.environment === b.environment && a.invocation === b.invocation;
export const candidateKey = (entry: MediaCandidate) => JSON.stringify(entry.selection);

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

/**
 * Run history per card. A card is read again when the Host announces a change to its runs, and polled only while one of
 * its runs is still active or its followed run has not settled.
 */
export function useRunEntries(board: CanvasDocument, selected?: string) {
  const session = useCanvasSessionClient();
  const { epochs } = useCanvasSession();
  const [entries, setEntries] = useState<Readonly<Record<string, Pick<History, "runs" | "files">>>>({});
  const [poll, setPoll] = useState(0);
  const refresh = useCallback(() => setPoll(value => value + 1), []);
  const read = useRef(new Map<string, string>());
  const polling = useRef(new Set<string>());
  const attached = Object.keys(board.results).filter(id => board.results[id]?.invocations.length);
  const nodes = [...new Set(selected ? [...attached, selected] : attached)].filter(id =>
    board.nodes.some(node => node.id === id && "recipe" in node));
  const readKey = JSON.stringify([poll, nodes.map(id => [id, runsEpoch(epochs, id)])]);
  const followingIds = JSON.stringify(Object.keys(board.results).filter(id => board.results[id]?.current?.kind === "invocation"));
  useEffect(() => {
    const [, keyed] = JSON.parse(readKey) as [number, [string, string][]];
    const following = new Set(JSON.parse(followingIds) as string[]);
    if (!keyed.length) { setEntries({}); read.current.clear(); polling.current.clear(); return; }
    const ids = new Set(keyed.map(([id]) => id));
    for (const id of [...read.current.keys()]) if (!ids.has(id)) read.current.delete(id);
    let active = true, timer: number | undefined;
    const loading = new Set<string>();
    const needsPoll = (id: string, history: Pick<History, "runs" | "files"> | undefined) => {
      if (history === undefined) return true;
      if (history.runs.some(run => activePhases.has(run.phase))) return true;
      return following.has(id) && !history.runs.some(run => run.phase === "failed" || run.phase === "cancelled" || run.phase === "empty");
    };
    const load = async (targets: readonly string[]) => {
      for (const id of targets) loading.add(id);
      let resolved: readonly (readonly [string, Pick<History, "runs" | "files"> | undefined])[];
      try {
        const batch = await session.observe({ kind: "histories", nodes: targets });
        resolved = batch.kind === "histories"
          ? targets.map(id => [id, batch.entries[id] ?? emptyHistory] as const)
          : targets.map(id => [id, emptyHistory] as const);
      } catch {
        resolved = targets.map(id => [id, undefined] as const);
      }
      if (!active) return;
      loading.clear();
      setEntries(previous => {
        const next: Record<string, Pick<History, "runs" | "files">> = {};
        for (const id of ids) next[id] = previous[id] ?? emptyHistory;
        for (const [id, history] of resolved) if (history !== undefined) next[id] = history;
        return next;
      });
      polling.current = new Set(resolved.filter(([id, history]) => needsPoll(id, history)).map(([id]) => id));
      if (polling.current.size > 0) {
        timer = window.setTimeout(() => void load([...polling.current]), document.visibilityState === "visible" ? 3000 : 12000);
      }
    };
    const fresh = keyed.filter(([id, key]) => read.current.get(id) !== key || polling.current.has(id)).map(([id, key]) => {
      read.current.set(id, key);
      return id;
    });
    if (fresh.length > 0) void load(fresh);
    // A read cut short by a newer change is read again by the next pass.
    return () => { active = false; clearTimeout(timer); for (const id of loading) read.current.delete(id); };
  }, [session, readKey, followingIds]);
  return { entries, refresh };
}

export function downloadCandidate(session: CanvasSessionClient, nodeId: string, entry: MediaCandidate) {
  try {
    const mediaType = entry.mediaType ?? "application/octet-stream";
    const url = session.canvasOutputUrl({ node: nodeId, selection: entry.selection, variant: "original" });
    const extension = ({ "image/jpeg": "jpg", "image/svg+xml": "svg", "audio/mp4": "m4a", "audio/mpeg": "mp3", "video/quicktime": "mov" } as Record<string, string>)[mediaType]
      ?? mediaType.split("/").at(-1)?.split("+")[0] ?? "bin";
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = entry.name.endsWith("." + extension) ? entry.name : entry.name + "." + extension;
    anchor.click();
  } catch (error) { session.report(error); }
}

function LightboxCandidateView({ node, entry, fallbackAspect, onMeta }: {
  node: string; entry: MediaCandidate; fallbackAspect?: number | undefined;
  onMeta?: (meta: MediaMeta) => void;
}) {
  const session = useCanvasSessionClient();
  const mediaType = entry.mediaType ?? "image/*";
  const resolved = entry.selection.resource ? resolveOutputPreview(session.projectId, node, entry.selection, mediaType) : undefined;
  const Fallback = mediaType.startsWith("audio/") ? AudioLines : mediaType.startsWith("video/") ? Film : Image;
  if (!resolved) return <span className="candidate-media-fallback"><Fallback size={20}/></span>;
  if (resolved.mediaType.startsWith("audio/")) {
    return <div className="lightbox-audio-wrap"><CardAudio src={resolved.originalUrl} title={entry.name} keyboardSpace onMeta={onMeta}/></div>;
  }
  if (resolved.mediaType.startsWith("video/")) {
    return <LightboxVideo src={resolved.originalUrl} title={entry.name} fallbackAspect={fallbackAspect ?? 16 / 9} onMeta={onMeta}/>;
  }
  return <LightboxImage src={resolved.originalUrl} title={entry.name} onMeta={onMeta}/>;
}

function FilmstripButton({ node, entry, active, picked, versionIndex, fallbackAspect, onSelect }: {
  node: string; entry: MediaCandidate; active: boolean; picked: boolean; versionIndex: number;
  fallbackAspect: number; onSelect: () => void;
}) {
  const session = useCanvasSessionClient();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const isAudio = entry.mediaType?.startsWith("audio/") === true;
  const resolved = !isAudio && entry.selection.resource
    ? resolveOutputPreview(session.projectId, node, entry.selection, entry.mediaType ?? "image/*")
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
  const current = isRecipe ? currentSelection(board.results[node.id]?.current) : undefined;
  const defaultIndex = isRecipe
    ? Math.max(0, files.findIndex(item => initialKey ? candidateKey(item) === initialKey : current ? selectionIs(current, item.selection) : false))
    : 0;
  const [index, setIndex] = useState(defaultIndex);
  const [adoption, setAdoption] = useState<MediaCandidate>();
  const [meta, setMeta] = useState<MediaMeta>();
  const reduced = useReducedMotion();
  const entry = isRecipe ? files[Math.min(index, Math.max(0, files.length - 1))] : undefined;
  const directMedia = !isRecipe ? resolveMediaAssetPreview(session.projectId, node.media.path, catalog) : undefined;
  const title = entry?.name ?? nodeTitle(node, catalog.models);

  const isAudio = isRecipe
    ? (node.media === "audio" || entry?.mediaType?.startsWith("audio/") === true)
    : directMedia?.mediaType.startsWith("audio/") === true;

  useEffect(() => { setMeta(undefined); }, [index, node.id]);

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
      selectionIs(current, item.selection)
        ? { kind: "result.clear", node: node.id, expectedRevision: revision }
        : { kind: "result.select", node: node.id, selection: item.selection, expectedRevision: revision },
    ).catch(() => {});
  };

  const metaSummary = formatMetaSummary(meta);
  const filmstripFallback = defaultAspect ?? (isRecipe && node.media === "video" ? 16 / 9 : 1);

  return <>
    <Dialog title={title} close={close} lightbox className={isAudio ? "is-audio" : undefined}
      headerExtra={<span className="lightbox-header-meta">
        {metaSummary && <span className="lightbox-spec">{metaSummary}</span>}
        {isRecipe && files.length > 0 && <span className="lightbox-counter">{index + 1} / {files.length}</span>}
      </span>}>
      <div className={`candidate-stage${isAudio ? " is-audio" : ""}`}>
        {isRecipe && files.length > 1
          ? <IconButton label={t("history.previousResult")} disabled={index <= 0} onClick={() => setIndex(value => value - 1)}><ArrowLeft size={18}/></IconButton>
          : <span/>}
        <div className="candidate-stage-media">
          {isRecipe && entry ? <AnimatePresence mode="wait" initial={false}>
            <motion.div key={candidateKey(entry)} className="candidate-stage-frame"
              initial={{ opacity: 0, scale: reduced ? 1 : .985 }}
              animate={{ opacity: 1, scale: 1 }}
              exit={{ opacity: 0, scale: reduced ? 1 : .985 }}
              transition={{ duration: reduced ? 0 : .14, ease: softEase }}>
              <LightboxCandidateView node={node.id} entry={entry} fallbackAspect={defaultAspect} onMeta={setMeta}/>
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
          ? <IconButton label={t("history.nextResult")} disabled={index >= files.length - 1} onClick={() => setIndex(value => value + 1)}><ArrowRight size={18}/></IconButton>
          : <span/>}
      </div>
      {isRecipe && files.length > 1 && <div className="candidate-filmstrip">
        {files.map((item, i) => <FilmstripButton key={candidateKey(item)} node={node.id} entry={item}
          active={i === index} picked={selectionIs(current, item.selection)}
          versionIndex={files.length - i} fallbackAspect={filmstripFallback}
          onSelect={() => setIndex(i)}/>)}
      </div>}
      {entry && <div className="candidate-viewer-footer">
        <div className="canvas-run-actions">
          <button type="button" className={`button${selectionIs(current, entry.selection) ? "" : " neutral-primary"}`} disabled={busy}
            onClick={() => choose(entry)}>
            <Check size={14}/>{selectionIs(current, entry.selection) ? t("history.inUseClickToClear") : t("history.useOutput")}
          </button>
          <button type="button" className="button" onClick={() => void downloadCandidate(session, node.id, entry)}>
            <Download size={14}/>{t("history.exportAsset")}
          </button>
          <button type="button" className="button" disabled={busy} onClick={() => setAdoption(entry)}>
            <FolderPlus size={14}/>{t("history.addToProjectMedia")}
          </button>
        </div>
      </div>}
    </Dialog>
    {adoption && <AdoptMediaDialog nodeId={node.id} entry={adoption} close={() => setAdoption(undefined)}/>}
  </>;
}

function AdoptMediaDialog({ nodeId, entry, close }: { nodeId: string; entry: MediaCandidate; close: () => void }) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  return <Dialog title={t("history.addToProjectMedia")} close={close}>
    <form className="canvas-dialog-form" onSubmit={event => {
      event.preventDefault();
      const fields = new FormData(event.currentTarget);
      const folder = String(fields.get("folder") ?? "").trim();
      const displayName = String(fields.get("displayName") ?? "").trim();
      void session.adopt({ node: nodeId, selection: entry.selection, target: { kind: "media",
        ...(folder ? { folder } : {}), ...(displayName ? { displayName } : {}) } }).then(close).catch(session.report);
    }}>
      <label>{t("common.name")}<input name="displayName" defaultValue={entry.name} placeholder={t("adopt.sourceNamePlaceholder")}/></label>
      <label>{t("adopt.folder")}<input name="folder" placeholder={t("adopt.folderPlaceholder")}/></label>
      <div className="canvas-dialog-actions">
        <button type="button" className="button" onClick={close}>{t("common.cancel")}</button>
        <button type="submit" className="button neutral-primary">{t("common.add")}</button>
      </div>
    </form>
  </Dialog>;
}

function HistoryAudioRow({ nodeId, entry, picked, playable, versionIndex, busy, onSelect, onOpenLightbox, onAdopt }: {
  nodeId: string; entry: MediaCandidate; picked: boolean; playable: boolean; versionIndex: number; busy: boolean;
  onSelect: () => void; onOpenLightbox: () => void; onAdopt: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const audioUrl = entry.selection.resource
    ? session.canvasOutputUrl({ node: nodeId, selection: entry.selection, variant: "original" })
    : undefined;
  const [duration, setDuration] = useState<number>();

  return <div className={`history-audio-row${picked ? " is-picked" : ""}`}>
    <HistoryAudioPlay src={audioUrl} title={entry.name} active={picked} onDuration={setDuration}/>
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
      <IconButton label={t("node.preview")} onClick={onOpenLightbox}><Expand size={12}/></IconButton>
      {playable && <>
        <IconButton label={t("history.exportAsset")} onClick={() => void downloadCandidate(session, nodeId, entry)}><Download size={12}/></IconButton>
        <IconButton label={t("history.addToProjectMedia")} disabled={busy} onClick={onAdopt}><FolderPlus size={12}/></IconButton>
      </>}
    </div>
  </div>;
}

function HistoryVisualTile({ nodeId, entry, picked, playable, versionIndex, fallbackAspect, busy,
  onSelect, onOpenLightbox, onAdopt }: {
  nodeId: string; entry: MediaCandidate; picked: boolean; playable: boolean; versionIndex: number;
  fallbackAspect: number; busy: boolean;
  onSelect: () => void; onOpenLightbox: () => void; onAdopt: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const isVideo = entry.mediaType?.startsWith("video/") === true;
  const resolved = entry.selection.resource
    ? resolveOutputPreview(session.projectId, nodeId, entry.selection, entry.mediaType ?? (isVideo ? "video/*" : "image/*"))
    : undefined;
  const [hovered, setHovered] = useState(false);
  const [loadedAspect, setLoadedAspect] = useState<number>();
  const [duration, setDuration] = useState<number>();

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
            ? <HistoryVideoThumb src={resolved.originalUrl} posterSrc={resolved.posterUrl} title={entry.name} hovered={hovered} onAspect={handleAspect} onDuration={setDuration}/>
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
      <IconButton label={t("node.preview")} onClick={onOpenLightbox}><Expand size={12}/></IconButton>
      {playable && <>
        <IconButton label={t("history.exportAsset")} onClick={() => void downloadCandidate(session, nodeId, entry)}><Download size={12}/></IconButton>
        <IconButton label={t("history.addToProjectMedia")} disabled={busy} onClick={onAdopt}><FolderPlus size={12}/></IconButton>
      </>}
    </div>
  </div>;
}

/**
 * The Node History Strip docks beside the node card so the bottom
 * Composer remains unobstructed. Single-click selects directly (`result.select`); clicking an active
 * run tile follows that invocation (`result.follow`); double-click opens the full-screen Lightbox.
 * Column layout adapts to the node's dominant aspect ratio: 1 column for landscape (> 1.15),
 * 2 columns for square and portrait (<= 1.15), and 1 compact column for audio.
 */
export function NodeHistoryStrip({ node, document: board, entries, files, defaultAspect, revision, busy, refresh, close, onOpenLightbox, onRetry }: {
  node: Recipe; document: CanvasDocument; entries: RunEntries; files: readonly MediaCandidate[];
  defaultAspect?: number | undefined; revision: string; busy: boolean; refresh: () => void; close: () => void;
  onOpenLightbox: (key?: string) => void; onRetry?: () => void;
}) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const [adoption, setAdoption] = useState<MediaCandidate>();
  const reduced = useReducedMotion();
  const side = useSidePanelSide();
  const currentResult = board.results[node.id]?.current;
  const current = currentSelection(currentResult);
  const followedAddress = currentResult?.kind === "invocation" ? currentResult.address : undefined;
  const nonCompleteRuns = entries.toReversed().filter(run => run.phase !== "complete");
  const activeRuns = nonCompleteRuns.filter(run => activePhases.has(run.phase));
  const problemRuns = nonCompleteRuns.filter(run => !activePhases.has(run.phase));
  const unavailable = current && !files.some(entry => selectionIs(current, entry.selection));
  const isAudioNode = node.media === "audio";
  const fallbackAspect = defaultAspect ?? (node.media === "video" ? 16 / 9 : 1);

  const selectResult = (entry: MediaCandidate) => {
    if (busy || selectionIs(current, entry.selection)) return;
    void session.operate({ kind: "result.select", node: node.id, selection: entry.selection, expectedRevision: revision }).catch(() => {});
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
          <strong>{current.resource}</strong>
          <small>{t("history.selectedUnavailable")}</small>
        </div>
        <button type="button" className="button" disabled={busy} onClick={clearSelection}>{t("common.clear")}</button>
      </div>}

      <AnimatePresence initial={false}>{(activeRuns.length > 0 || problemRuns.length > 0) && <motion.div key="runs" className="history-runs-stack" {...expandMotion(reduced)}>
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
                    aria-label={t("history.removeRun")} title={t("history.removeRun")}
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

      {!nonCompleteRuns.length && !files.length && <p className="candidate-empty">{t("history.empty")}</p>}

      {files.length > 0 && <div className={`history-file-grid${isAudioNode ? " is-audio" : ""}`}>
        {files.map((entry, idx) => {
          const key = candidateKey(entry);
          const picked = selectionIs(current, entry.selection);
          const playable = Boolean(entry.selection.resource && entry.mediaType && /^(image|video|audio)\//u.test(entry.mediaType));
          const isAudio = isAudioNode || entry.mediaType?.startsWith("audio/") === true;
          const versionIndex = files.length - idx;

          if (isAudio) {
            return <HistoryAudioRow key={key} nodeId={node.id} entry={entry} picked={picked} playable={playable}
              versionIndex={versionIndex} busy={busy}
              onSelect={() => selectResult(entry)} onOpenLightbox={() => onOpenLightbox(key)}
              onAdopt={() => setAdoption(entry)}/>;
          }

          return <HistoryVisualTile key={key} nodeId={node.id} entry={entry} picked={picked} playable={playable}
            versionIndex={versionIndex} fallbackAspect={fallbackAspect} busy={busy}
            onSelect={() => selectResult(entry)} onOpenLightbox={() => onOpenLightbox(key)}
            onAdopt={() => setAdoption(entry)}/>;
        })}
      </div>}
    </div>

    {adoption && <AdoptMediaDialog nodeId={node.id} entry={adoption} close={() => setAdoption(undefined)}/>}
  </motion.section>;
}
