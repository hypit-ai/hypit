import { createContext, memo, useContext, useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from "react";
import { Handle, NodeResizeControl, Position, useStore, useUpdateNodeInternals, type Node, type NodeProps } from "@xyflow/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import {
  ArrowLeftRight, ChevronLeft, ChevronRight, CircleAlert, Clock3, Expand, FileWarning, History, LoaderCircle, MoreHorizontal, Plus, RotateCw, Square,
} from "lucide-react";
import type { CanvasPlacement } from "@hypit/canvas";
import { followConnector, releaseConnector, type ConnectorSide } from "./connectorGlyph.js";
import { useCanvasT } from "./i18n.js";
import { CardAudio, CardVideo } from "./MediaPlayer.js";
import { softEase, toolbarMotion } from "./motion.js";
import { createRevealedPreviewSet, sameCardData, type CardData } from "./perf.js";
import { cardIcon, fieldLabel, MediaPreview, resolveNodePreview } from "./presentation.js";
import { activePhases } from "./RunHistory.js";
import { commit, selectionIs } from "./session.js";
import { IconButton } from "./ui.js";
import { nodeTitle } from "./wiring.js";

export { sameCardData, type CardData };
export type ObjectCanvasNode = Node<CardData, "object">;

export type CardActions = {
  readonly onAspect: (id: string, aspect: number) => void;
  readonly onPress: (id: string) => void;
  readonly onStartRename: (id: string) => void;
  readonly onStopRename: (id: string) => void;
  readonly onToggleHistory: (id: string) => void;
  readonly onOpenLightbox: (id: string) => void;
  readonly onOpenContextMenu: (id: string, x: number, y: number) => void;
  readonly onReplaceMedia: (id: string) => void;
  readonly onRetry: (id: string) => void;
  readonly onCancelRun: (id: string) => void;
  readonly resizeStart: () => void;
  readonly resizeFinish: (id: string, placement: CanvasPlacement, idealAspect: number) => void;
};

const noopCardActions: CardActions = {
  onAspect() {},
  onPress() {},
  onStartRename() {},
  onStopRename() {},
  onToggleHistory() {},
  onOpenLightbox() {},
  onOpenContextMenu() {},
  onReplaceMedia() {},
  onRetry() {},
  onCancelRun() {},
  resizeStart() {},
  resizeFinish() {},
};

export const CardActionsContext = createContext<CardActions>(noopCardActions);
export const ConnectorMenuContext = createContext<(id: string, side: ConnectorSide, x: number, y: number) => void>(() => {});

function Connector({ id, side }: { id: string; side: ConnectorSide }) {
  const t = useCanvasT();
  const open = useContext(ConnectorMenuContext);
  const down = useRef<{ x: number; y: number } | undefined>(undefined);
  const origin = side === "source";
  const label = origin ? t("node.connectOutput") : t("node.connectInput");
  return <Handle type={side} position={origin ? Position.Right : Position.Left} id={origin ? "out" : "in"}
    className={`graph-connector ${side}`} aria-label={label} title={label}>
    <span className="graph-connector-hitbox" data-connector-side={side}
      onPointerDown={event => { down.current = { x: event.clientX, y: event.clientY }; }}
      onPointerMove={event => followConnector(event.currentTarget, side, event.clientX, event.clientY)}
      onPointerLeave={event => releaseConnector(event.currentTarget, side)}
      onClick={event => {
        const at = down.current;
        down.current = undefined;
        if (!at || Math.hypot(event.clientX - at.x, event.clientY - at.y) > 3) return;
        event.stopPropagation();
        open(id, side, event.clientX, event.clientY);
      }}><Plus className="canvas-connector-plus" size={12} aria-hidden="true"/></span>
  </Handle>;
}

function InlineTitle({ id, title, revision, busy, renaming, onStartRename, onStopRename }: {
  id: string; title: string; revision: string; busy: boolean; renaming: boolean;
  onStartRename: () => void; onStopRename: () => void;
}) {
  const t = useCanvasT();
  const [draft, setDraft] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);
  const submitted = useRef(false);

  useEffect(() => {
    if (renaming) {
      submitted.current = false;
      setDraft(title);
      requestAnimationFrame(() => { inputRef.current?.focus(); inputRef.current?.select(); });
    }
  }, [renaming, title]);

  const finish = (save: boolean) => {
    if (submitted.current) return;
    submitted.current = true;
    const trimmed = draft.trim();
    onStopRename();
    if (save && trimmed && trimmed !== title && !busy) {
      void commit([{ kind: "node.rename", node: id, name: trimmed }], revision).catch(() => {});
    }
  };

  if (renaming) {
    return <input ref={inputRef} className="graph-object-title-input nodrag nopan nowheel" value={draft}
      aria-label={t("node.renameInputAria")}
      onPointerDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()}
      onDoubleClick={event => event.stopPropagation()}
      onChange={event => setDraft(event.currentTarget.value)}
      onBlur={() => finish(true)}
      onKeyDown={event => {
        if (event.nativeEvent.isComposing || event.keyCode === 229) return;
        event.stopPropagation();
        if (event.key === "Enter") { event.preventDefault(); finish(true); }
        if (event.key === "Escape") { event.preventDefault(); finish(false); }
      }}/>;
  }

  return <span className="graph-object-title-btn" title={t("node.doubleClickRename")}
    onDoubleClick={event => { event.stopPropagation(); if (!busy) onStartRename(); }}>
    {title}
  </span>;
}

const zoomOf = (state: { transform: [number, number, number] }) => state.transform[2];

/**
 * Concentric bottom-right resize arc: shares the exact corner circle center (-8*zoom, -8*zoom)
 * with the card's 8px world border-radius and 3px screen selection frame at every zoom level.
 */
function CornerResizeGrip() {
  const zoom = useStore(zoomOf);
  const cx = -8 * zoom, cy = -8 * zoom;
  const r = 8 * zoom + 6.5;
  const halfAngle = Math.min(Math.PI / 4, 11 / r);
  const a1 = Math.PI / 4 - halfAngle, a2 = Math.PI / 4 + halfAngle;
  const x1 = cx + r * Math.cos(a1), y1 = cy + r * Math.sin(a1);
  const x2 = cx + r * Math.cos(a2), y2 = cy + r * Math.sin(a2);
  return <svg viewBox="-12 -12 24 24" aria-hidden="true">
    <path d={`M ${x1.toFixed(2)} ${y1.toFixed(2)} A ${r.toFixed(2)} ${r.toFixed(2)} 0 0 1 ${x2.toFixed(2)} ${y2.toFixed(2)}`}/>
  </svg>;
}

const emptyAudioBars = [
  0.22, 0.34, 0.26, 0.44, 0.32, 0.52, 0.38, 0.26, 0.46, 0.56,
  0.36, 0.24, 0.42, 0.30, 0.48, 0.34, 0.24, 0.38, 0.28, 0.22,
] as const;

const generatingAudioBars = [
  0.35, 0.62, 0.45, 0.82, 0.55, 0.90, 0.48, 0.72, 0.40, 0.85, 0.58, 0.42,
] as const;

const revealedPreviews = createRevealedPreviewSet();

function ObjectNodeImpl({ id, data, selected }: NodeProps<ObjectCanvasNode>) {
  const t = useCanvasT();
  const actions = useContext(CardActionsContext);
  const { node, catalog, files } = data;
  const Icon = cardIcon(node, catalog);
  const title = nodeTitle(node, catalog.models);
  const isRecipe = "recipe" in node;
  const run = data.run;
  const active = data.awaiting || (run !== undefined && activePhases.has(run.phase));
  const isQueued = run?.phase === "queued";
  const issue = run?.issue;
  const progress = run?.observation?.progress;
  const problem = run !== undefined && (run.phase === "failed" || run.phase === "unavailable" || run.phase === "unconfirmed" || run.phase === "empty" || run.phase === "cancelled");
  const isNeutralProblem = run !== undefined && (run.phase === "cancelled" || run.phase === "empty" || run.phase === "unconfirmed");
  const PhaseIcon = isQueued ? Clock3 : active ? LoaderCircle : problem ? CircleAlert : undefined;
  const media = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const [hovered, setHovered] = useState(false);
  const reduced = useReducedMotion();

  const primary = data.selection;
  const activeIndex = primary ? files.findIndex(entry => selectionIs(primary, entry.selection)) : -1;
  const activeFile = activeIndex >= 0 ? files[activeIndex] : undefined;
  const expectsPreview = !isRecipe || primary !== undefined;
  const candidate = expectsPreview && !data.mediaMissing
    ? resolveNodePreview(node, catalog, primary, activeFile?.mediaType)
    : undefined;
  const previewKey = candidate?.posterUrl ?? "";
  const needsLazyReveal = candidate !== undefined && (data.lazyPreview || candidate.mediaType.startsWith("audio/"));
  const [revealed, setRevealed] = useState(() => !needsLazyReveal || revealedPreviews.has(previewKey));

  useEffect(() => {
    if (!needsLazyReveal) {
      if (previewKey) revealedPreviews.mark(previewKey);
      return;
    }
    if (revealedPreviews.has(previewKey)) {
      setRevealed(true);
      return;
    }
    if (!media.current) return;
    const observer = new IntersectionObserver(
      entries => {
        if (entries.some(entry => entry.isIntersecting)) {
          if (previewKey) revealedPreviews.mark(previewKey);
          setRevealed(true);
          observer.disconnect();
        }
      },
      { rootMargin: candidate.mediaType.startsWith("audio/") ? "400px" : "800px" },
    );
    observer.observe(media.current);
    return () => observer.disconnect();
  }, [needsLazyReveal, previewKey, candidate?.mediaType]);

  const visible = !needsLazyReveal || revealed;
  const resolved = visible ? candidate : undefined;
  const [loadFailedKey, setLoadFailedKey] = useState<string>();
  const error = loadFailedKey !== undefined && loadFailedKey === previewKey ? t("node.previewUnavailable") : "";
  const resource = resolved !== undefined && !error ? resolved : undefined;
  const updatePorts = useUpdateNodeInternals();
  const mountedPortsRef = useRef<{ accepts: boolean; supplies: boolean } | undefined>(undefined);
  useEffect(() => {
    const prev = mountedPortsRef.current;
    mountedPortsRef.current = { accepts: data.accepts, supplies: data.supplies };
    if (prev !== undefined && (prev.accepts !== data.accepts || prev.supplies !== data.supplies)) {
      updatePorts(id);
    }
  }, [id, data.accepts, data.supplies, updatePorts]);

  const stepHistory = (delta: number) => {
    if (!files.length || data.busy) return;
    const nextIndex = activeIndex < 0 ? 0 : (activeIndex + delta + files.length) % files.length;
    const target = files[nextIndex];
    if (target) void commit([{ kind: "result.select", node: id, selection: target.selection }], data.revision).catch(() => {});
  };

  const hasHistory = isRecipe && (files.length > 0 || data.runsCount > 0 || run !== undefined);
  const showToolbar = selected && data.singleSelected && !data.renaming;

  useLayoutEffect(() => {
    const header = headerRef.current;
    const toolbar = toolbarRef.current;
    if (!header || !toolbar || !showToolbar) {
      header?.style.removeProperty("--node-toolbar-width");
      return;
    }
    const sync = () => {
      header.style.setProperty("--node-toolbar-width", `${toolbar.offsetWidth}px`);
    };
    sync();
    const observer = new ResizeObserver(sync);
    observer.observe(toolbar);
    return () => observer.disconnect();
  }, [showToolbar, hasHistory, files.length, isRecipe, data.canReplaceMedia, Boolean(resource)]);
  const mediaAsset = !isRecipe ? catalog.media.entries.find(entry => entry.reference.path === node.media.path) : undefined;
  const isAudio = isRecipe
    ? node.media === "audio"
    : resource?.mediaType.startsWith("audio/") === true
      || (mediaAsset?.state === "available" && mediaAsset.mediaType.startsWith("audio/"));

  const isMissing = !active && !problem && (data.mediaMissing !== undefined || (expectsPreview && Boolean(error)));
  const isLoading = !active && !problem && !isMissing && expectsPreview && !resource && !visible;
  const isEmpty = !active && !problem && !isMissing && !isLoading && !resource;
  const isImage = resource !== undefined && !resource.mediaType.startsWith("video/") && !resource.mediaType.startsWith("audio/");

  return <article data-graph-node={id}
    className={`graph-object${selected ? " selected" : ""}${showToolbar ? " has-toolbar" : ""}${resource ? " graph-object-has-media" : ""}${isEmpty ? " is-empty" : ""}${active ? " is-generating" : ""}${isAudio ? " is-audio" : ""}${data.fresh ? " is-fresh" : ""}`}
    onPointerDownCapture={() => actions.onPress(id)}
    onPointerEnter={() => setHovered(true)} onPointerLeave={() => setHovered(false)}>
    <header ref={headerRef} className="graph-object-header">
      <Icon size={15} aria-hidden="true"/>
      <InlineTitle id={id} title={title} revision={data.revision} busy={data.busy} renaming={data.renaming}
        onStartRename={() => actions.onStartRename(id)} onStopRename={() => actions.onStopRename(id)}/>
      {!showToolbar && hasHistory && (files.length > 1 || data.backgroundRunning) && <span className="graph-object-header-badge">
        {data.backgroundRunning && <span className="history-live-dot" aria-hidden="true"/>}
        {files.length > 0 ? (activeIndex >= 0 ? `${activeIndex + 1}/${files.length}` : `${files.length}`) : t("phase.running")}
      </span>}
      {!showToolbar && !isRecipe && data.mediaSpec && <span className="graph-object-header-badge">{data.mediaSpec}</span>}
    </header>

    <AnimatePresence>{showToolbar && <motion.div key="toolbar" ref={toolbarRef} className="graph-node-toolbar nodrag nopan nowheel" role="toolbar" aria-label={t("node.actionsAria")}
      {...toolbarMotion(reduced)}
      onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}
      onClick={event => event.stopPropagation()} onDoubleClick={event => event.stopPropagation()}>
      {hasHistory && <div className="graph-node-history-pill">
        {files.length > 1 && <button type="button" className="graph-node-tb-btn" aria-label={t("history.previousResult")}
          disabled={data.busy} onClick={() => stepHistory(-1)}><ChevronLeft size={13}/></button>}
        <button type="button" className={`graph-node-tb-counter${data.historyOpen ? " active" : ""}`}
          aria-pressed={data.historyOpen} aria-label={t("history.generationHistory")}
          onClick={() => actions.onToggleHistory(id)}>
          {data.backgroundRunning ? <span className="history-live-dot" aria-hidden="true"/> : <History size={12}/>}
          <span>{files.length > 0 ? (activeIndex >= 0 ? `${activeIndex + 1} / ${files.length}` : `${files.length}`) : t("history.short")}</span>
        </button>
        {files.length > 1 && <button type="button" className="graph-node-tb-btn" aria-label={t("history.nextResult")}
          disabled={data.busy} onClick={() => stepHistory(1)}><ChevronRight size={13}/></button>}
      </div>}
      {!isRecipe && data.canReplaceMedia && <button type="button" className="graph-node-tb-btn" title={t("node.replaceMedia")} aria-label={t("node.replaceMedia")}
        disabled={data.busy} onClick={() => actions.onReplaceMedia(id)}><ArrowLeftRight size={13}/></button>}
      {resource && <button type="button" className="graph-node-tb-btn" title={t("node.preview")} aria-label={t("node.preview")}
        onClick={() => actions.onOpenLightbox(id)}><Expand size={13}/></button>}
      <button type="button" className="graph-node-tb-btn" title={t("node.moreActions")} aria-label={t("node.moreActions")}
        onClick={event => {
          const rect = event.currentTarget.getBoundingClientRect();
          actions.onOpenContextMenu(id, rect.left, rect.bottom + 6);
        }}><MoreHorizontal size={14}/></button>
    </motion.div>}</AnimatePresence>

    <div className="canvas-object-content" ref={media}>
      {resource ? <div className={`graph-object-media${isImage ? " is-image" : ""}`}>
        {resource.mediaType.startsWith("video/")
          ? <CardVideo src={resource.originalUrl} posterSrc={resource.posterUrl} initialDuration={resource.durationSeconds}
            title={title} hovered={hovered && !active} selected={selected && data.singleSelected && !active}
            onAspect={ratio => actions.onAspect(id, ratio)} onError={() => setLoadFailedKey(previewKey)}/>
          : resource.mediaType.startsWith("audio/")
            ? <CardAudio src={resource.originalUrl} title={title} caption={data.audioCaption}/>
            : <MediaPreview resource={{ url: resource.posterUrl, mediaType: resource.mediaType }} title={title} className="fit-cover"
              onAspect={ratio => actions.onAspect(id, ratio)} onError={() => setLoadFailedKey(previewKey)}/>}
      </div> : isLoading ? <div className={`canvas-card-loading${isAudio ? " is-audio" : ""}`} aria-busy="true">
        {isAudio && <>
          <span className="canvas-loading-circle" aria-hidden="true"/>
          <span className="canvas-loading-rail" aria-hidden="true"/>
        </>}
      </div> : isMissing ? <div className={`canvas-card-missing${isAudio ? " is-audio" : ""}`}>
        <div className="canvas-card-missing-head">
          <FileWarning size={15} aria-hidden="true"/>
          <strong>{data.mediaMissing ? t("node.mediaMissing") : t("node.previewUnavailable")}</strong>
        </div>
        <p className="canvas-card-missing-detail" title={data.mediaMissing?.reason || error || data.mediaMissing?.name}>
          {data.mediaMissing?.reason || error || data.mediaMissing?.name}
        </p>
      </div> : isEmpty ? <div className={`graph-object-placeholder${isAudio ? " is-audio" : ""}`}>
        {isAudio ? <>
          <div className="canvas-empty-wave" aria-hidden="true">
            {emptyAudioBars.map((height, index) => <i key={index} style={{ height: `${Math.round(height * 100)}%` }}/>)}
          </div>
          {(data.audioCaption || data.specHint) && <div className="canvas-empty-audio-meta">
            <span className="canvas-empty-spec">{data.audioCaption || data.specHint}</span>
          </div>}
        </> : <>
          <Icon size={22} className="canvas-empty-icon" aria-hidden="true"/>
          {data.specHint && <span className="canvas-empty-spec">{data.specHint}</span>}
        </>}
      </div> : null}

      <AnimatePresence>{active && <motion.div key="generating"
        className={`canvas-card-generating${isQueued ? " is-queued" : " is-running"}${isAudio ? " is-audio" : ""}`}
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        transition={{ duration: reduced ? 0 : .18, ease: softEase }}>
        {!isAudio && <div className="canvas-card-sheen" aria-hidden="true"/>}
        {isAudio && <div className="canvas-generating-eq" aria-hidden="true">
          {generatingAudioBars.map((height, index) => <i key={index}
            style={{ "--eq-peak": `${Math.round(height * 100)}%`, animationDelay: `${(index * 90) % 720}ms` } as CSSProperties}/>)}
        </div>}
        <div className="canvas-card-status-pill">
          {PhaseIcon && <PhaseIcon size={13} className={!isQueued ? "spinning" : undefined} aria-hidden="true"/>}
          <span>{data.awaiting ? t("node.savingResult") : run ? fieldLabel(run.phase) : t("node.generating")}</span>
          {progress && <span className="canvas-card-progress">{progress}</span>}
          {run !== undefined && !data.awaiting && data.canCancelRun && <button type="button" className="canvas-card-inline-action nodrag nopan"
            aria-label={isQueued ? t("run.cancelQueued") : t("run.stopGenerating")}
            title={isQueued ? t("run.cancelQueued") : t("run.stopGenerating")}
            onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); actions.onCancelRun(id); }}>
            <Square size={10}/>
          </button>}
        </div>
      </motion.div>}</AnimatePresence>

      <AnimatePresence>{problem && !active && <motion.div key="problem"
        className={`canvas-card-problem nodrag nopan${isNeutralProblem ? " is-neutral" : ""}${isAudio ? " is-audio" : ""}`}
        initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }}
        transition={{ duration: reduced ? 0 : .18, ease: softEase }}
        onPointerDown={event => event.stopPropagation()} onMouseDown={event => event.stopPropagation()}>
        <div className="canvas-card-problem-copy">
          <div className="canvas-card-problem-head">
            <CircleAlert size={14} aria-hidden="true"/>
            <strong>{fieldLabel(run.phase)}</strong>
          </div>
          {issue && <p className="canvas-card-problem-reason" title={issue}>{issue}</p>}
        </div>
        <div className="canvas-card-problem-actions">
          {data.canRetry && <IconButton label={isNeutralProblem ? t("node.generateAgain") : t("common.retry")} disabled={data.busy}
            onClick={event => { event.stopPropagation(); actions.onRetry(id); }}>
            <RotateCw size={14}/>
          </IconButton>}
          {hasHistory && <IconButton label={t("node.viewHistory")} aria-pressed={data.historyOpen}
            onClick={event => { event.stopPropagation(); actions.onToggleHistory(id); }}>
            <History size={14}/>
          </IconButton>}
        </div>
      </motion.div>}</AnimatePresence>
    </div>

    {data.accepts && <Connector id={id} side="target"/>}
    {data.supplies && <Connector id={id} side="source"/>}

    {selected && !isAudio && <NodeResizeControl className="canvas-object-resize" position="bottom-right" autoScale={false} keepAspectRatio minWidth={160} minHeight={96}
      shouldResize={() => !data.busy} onResizeStart={actions.resizeStart} onResizeEnd={(_, placement) => actions.resizeFinish(id, placement, data.idealAspect)}>
      <CornerResizeGrip/>
    </NodeResizeControl>}
  </article>;
}

export const ObjectNode = memo(ObjectNodeImpl);
