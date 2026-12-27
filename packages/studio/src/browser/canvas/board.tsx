import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from "react";
import {
  ArrowLeft, ArrowLeftRight, BringToFront, CircleOff, ClipboardPaste, Copy, Expand, GitBranch, Hand, History, Images, Maximize, MousePointer2, Pencil, Plus, Search, SendToBack, Trash2, Unlink, Upload, X,
} from "lucide-react";
import type { SurfaceFocusTarget } from "@hypit/application/bridge";
import type { CanvasDocument, CanvasNode, CanvasPlacement } from "@hypit/canvas";
import {
  activeFields,
  audioCardSize,
  buildCanvasBaseGeometry,
  canConnect,
  composeCanvasScene,
  nodeMediaMissing,
  nodeMediaSpec,
  nodeSize,
  nodeTitle,
  outputsFor,
  pasteOffset,
  placeAround,
  placeFrom,
  placeLeftOf,
  placeRightOf,
  placeRightward,
  resourceField,
  supplies,
  upstreamTrace,
  wireId,
  wires,
  zoomStep,
  type CanvasBaseCardInput,
  type CanvasBoardCatalog as Catalog,
  type CanvasEffect,
  type CanvasViewport,
  type ConnectorSide,
  type PlacementBox as Area,
  type Wire,
  type WorldRect as Rect,
  type XYPosition,
} from "@hypit/canvas/board";
import type {
  CanvasNodeCreateConnection,
  CanvasNodeCreateSpec,
  CanvasStudioObservation,
} from "@hypit/canvas/session/protocol";
import { publishSurfaceState } from "../api.js";
import { CanvasCameraContext, CanvasCameraStore, viewportCommands } from "./canvas-camera.js";
import { CanvasStage, type CanvasStageHandle } from "./CanvasStage.js";
import { AddNodeMenu, type AddNodeItem } from "./CanvasOverlays.js";
import { Composer, type PickTarget } from "./Composer.js";
import { useCanvasT } from "./i18n.js";
import { mediaUsedOnCanvas } from "./libraryMedia.js";
import { MediaPicker, type MediaChoice } from "./MediaPicker.js";
import { nodeAudioCaption, nodeSpecHint } from "./modelLayout.js";
import { enterMotion, popupMotion } from "./motion.js";
import { NodeSidePanel } from "./NodePanel.js";
import {
  cardIcon, cardIconKind, categories, fieldLabel, mediaName, modelIcon, protocolRank, protocolTag,
  resolveNodePreview, sortModelsByProtocol, type Category,
} from "./presentation.js";
import { RemoveObjectsDialog } from "./RemoveObjectsDialog.js";
import { activePhases, emptyHistory, MediaLightbox, NodeHistoryStrip, useRunEntries } from "./RunHistory.js";
import { canInvoke, currentMedia, sameMedia, useCanvasSessionClient, type Recipe } from "./session.js";
import { IconButton } from "./ui.js";
import { ZoomControl, type ZoomCommand } from "./ZoomControl.js";
import "./canvas.css";

type BoardProps = {
  board: CanvasDocument;
  revision: string;
  catalog: Catalog;
  busy: boolean;
  active?: boolean;
  windowFocused?: boolean;
  pendingFocus?: { readonly token: number; readonly focus: SurfaceFocusTarget };
};

const defaultViewport: CanvasViewport = { x: 0, y: 0, zoom: 1 };
const modelDragType = "application/x-hypit-canvas-model";
const mediaDragType = "application/x-hypit-canvas-media";

type BoardView = { viewport?: CanvasViewport | undefined; snap?: boolean };
type Anchor = { id: string; side: ConnectorSide };
type CreationMenu = { category?: Category; x: number; y: number; at: XYPosition; connector?: Anchor; start?: XYPosition; centred?: boolean };
type ChoiceMenu = { x: number; y: number; title: string; items: AddNodeItem[]; cancelled?: (() => void) | undefined };

const storageKey = (projectId: string, canvasId: string) => `hypit:canvas:${projectId}:${canvasId}`;
function readView(projectId: string, canvasId: string): BoardView {
  try { return JSON.parse(localStorage.getItem(storageKey(projectId, canvasId)) ?? "{}") as BoardView; }
  catch { return {}; }
}
function persistView(projectId: string, canvasId: string, view: BoardView) {
  try { localStorage.setItem(storageKey(projectId, canvasId), JSON.stringify(view)); } catch {}
}

const rounded = ({ x, y }: XYPosition) => ({ x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 });
function previewNodeFromSpec(spec: CanvasNodeCreateSpec): CanvasNode {
  return spec.kind === "media"
    ? { id: "__preview__", media: spec.media, ...(spec.name === undefined ? {} : { name: spec.name }) }
    : {
        id: "__preview__",
        media: spec.media,
        ...(spec.name === undefined ? {} : { name: spec.name }),
        recipe: { model: spec.model, inputs: spec.mode === undefined ? {} : { mode: { value: spec.mode } } },
      };
}
function bounds(boxes: Area[]): Area | undefined {
  if (!boxes.length) return undefined;
  const x = Math.min(...boxes.map(box => box.x));
  const y = Math.min(...boxes.map(box => box.y));
  return { x, y, width: Math.max(...boxes.map(box => box.x + box.width)) - x, height: Math.max(...boxes.map(box => box.y + box.height)) - y };
}

function modelFor(node: Recipe, catalog: Catalog) { return catalog.models.find(model => model.id === node.recipe.model); }
function inputsFor(node: CanvasNode, catalog: Catalog) {
  const model = "recipe" in node ? modelFor(node, catalog) : undefined;
  return model && "recipe" in node ? activeFields(node, model).filter(resourceField) : [];
}
type ConnectionOption = {
  readonly label: string;
  readonly detail: string;
  readonly source: string;
  readonly sourceHandle: string;
  readonly target: string;
  readonly targetHandle: string;
};
function linksFor(board: CanvasDocument, catalog: Catalog, source: CanvasNode, target: CanvasNode): ConnectionOption[] {
  return outputsFor(source).flatMap(output => inputsFor(target, catalog).flatMap(field =>
    canConnect(board, catalog, { source: source.id, sourceHandle: output, target: target.id, targetHandle: field.name })
      ? [{ label: field.label ?? fieldLabel(field.name), detail: fieldLabel(output), source: source.id, sourceHandle: output, target: target.id, targetHandle: field.name }]
      : []));
}

function aspectIdentity(node: CanvasNode, board: CanvasDocument) {
  if (!("recipe" in node)) return `media:${node.media.path}`;
  const selected = currentMedia(board.results[node.id]?.current);
  return selected ? `media:${selected.path}` : undefined;
}

export function CanvasBoard(props: BoardProps) {
  return <Canvas {...props}/>;
}

function Canvas({ board, catalog, revision, busy, active = true, windowFocused = true, pendingFocus }: BoardProps) {
  const t = useCanvasT();
  const session = useCanvasSessionClient();
  const reduced = useReducedMotion();
  const activeRef = useRef(active);
  activeRef.current = active;
  const [initial] = useState(() => readView(session.projectId, board.id));
  const [camera] = useState(() => new CanvasCameraStore(initial.viewport ?? defaultViewport));
  const [trace, setTrace] = useState<string>();
  const [snap, setSnap] = useState(initial.snap ?? true);
  const [picked, setPicked] = useState<string[]>([]);
  const [inspecting, setInspecting] = useState<string>();
  const [historyNode, setHistoryNode] = useState<string>();
  const [renamingNode, setRenamingNode] = useState<string>();
  const [replacingMedia, setReplacingMedia] = useState<string>();
  const [layerOrder, setLayerOrder] = useState<Readonly<Record<string, number>>>({});
  const layerCursor = useRef({ top: 1, bottom: 0 });
  const [lightbox, setLightbox] = useState<{ nodeId: string; initialKey?: string }>();
  const [aspects, setAspects] = useState<Readonly<Record<string, number>>>({});
  const [probedDurations, setProbedDurations] = useState<Readonly<Record<string, number>>>({});
  const [failedPreviewKeys, setFailedPreviewKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [wire, setWire] = useState<string>();
  const [tool, setTool] = useState<"select" | "hand">("select");
  const [spacePan, setSpacePan] = useState(false);
  const [importing, setImporting] = useState(false);
  const fileInput = useRef<HTMLInputElement>(null);
  const [rail, setRail] = useState<Category>();
  const [library, setLibrary] = useState<{ at?: XYPosition; panel?: boolean }>();
  const [query, setQuery] = useState("");
  const [menu, setMenu] = useState<CreationMenu>();
  const [connectionCatalog, setConnectionCatalog] = useState<{
    key: string; models: Extract<CanvasStudioObservation, { kind: "connection-models" }>["models"];
  }>();
  const [choices, setChoices] = useState<ChoiceMenu>();
  const [pick, setPick] = useState<PickTarget>();
  const [removing, setRemoving] = useState<string[]>();
  const [layoutPhase, setLayoutPhase] = useState<"adjusting">();
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(() => new Set());
  const [connecting, setConnecting] = useState(false);
  const [surfaceReady, setSurfaceReady] = useState(false);
  const [isFramed, setIsFramed] = useState(() => Boolean(initial.viewport) || board.nodes.length === 0);
  const [locating, setLocating] = useState<{ ids: string[]; fresh?: boolean; origin?: Rect | undefined; first?: boolean }>();
  const stageHostRef = useRef<HTMLDivElement>(null);
  const stageHandleRef = useRef<CanvasStageHandle>(null);
  const viewport = useRef<CanvasViewport | undefined>(initial.viewport);
  const saveViewport = useRef(0);
  const connectRevisionRef = useRef(revision);
  const pendingLayouts = useRef<Map<string, { token: number; patch: Partial<CanvasPlacement> }>>(new Map());
  const pendingLayoutSeq = useRef(0);
  const [pendingLayoutTick, setPendingLayoutTick] = useState(0);
  const freshTimer = useRef(0);
  const clipboard = useRef<{ nodes: CanvasNode[]; layouts: CanvasDocument["layout"] } | undefined>(undefined);
  const framed = useRef(Boolean(initial.viewport) || board.nodes.length === 0);
  const view = useMemo(() => viewportCommands(camera), [camera]);
  const links = useMemo(() => wires(board), [board]);
  const usedMedia = useMemo(() => mediaUsedOnCanvas(board), [board]);
  const tracing = useMemo(
    () => (trace && board.nodes.some(node => node.id === trace) ? upstreamTrace(trace, links) : undefined),
    [trace, board.nodes, links],
  );
  const byId = useMemo(() => new Map(board.nodes.map(node => [node.id, node])), [board.nodes]);
  const zIndexMap = useMemo(() => {
    const count = board.nodes.length + 1;
    const ordered = board.nodes
      .map((node, index) => ({ id: node.id, rank: layerOrder[node.id] ?? (index + 1) / count }))
      .sort((a, b) => a.rank - b.rank);
    return new Map(ordered.map((entry, index) => [entry.id, index + 1]));
  }, [board.nodes, layerOrder]);
  const object = byId.get(inspecting ?? "");
  const selectedWire = links.find(link => wireId(link) === wire);
  const hand = spacePan || (tool === "hand" && !pick);
  const { entries, refresh: refreshRuns } = useRunEntries(board, catalog);

  useLayoutEffect(() => {
    const host = stageHostRef.current;
    camera.setSurfaceHost(host);
    const checkReady = () => {
      const sz = camera.getSurfaceSize();
      if (sz.width > 0 && sz.height > 0) setSurfaceReady(true);
    };
    checkReady();
    const unsub = camera.subscribe(checkReady);
    return () => {
      unsub();
      camera.setSurfaceHost(null);
    };
  }, [camera]);

  useEffect(() => () => camera.dispose(), [camera]);

  // Recover transiently failed card posters whenever project media updates
  useEffect(() => {
    setFailedPreviewKeys(prev => (prev.size === 0 ? prev : new Set()));
    stageHandleRef.current?.clearImageErrors();
  }, [catalog.media.generation]);

  useEffect(() => {
    const sole = picked.length === 1 ? picked[0] : undefined;
    if (historyNode && historyNode !== sole) setHistoryNode(undefined);
    if (renamingNode && renamingNode !== sole) setRenamingNode(undefined);
  }, [picked, historyNode, renamingNode]);

  useEffect(() => {
    if (rail === undefined && !library?.panel) return;
    const dismiss = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest(".graph-library, .graph-create-rail, .dropdown-positioner, .dropdown-content, .canvas-dialog, .canvas-dialog-backdrop, dialog")) return;
      setRail(undefined);
      setLibrary(current => current?.panel ? undefined : current);
    };
    window.addEventListener("pointerdown", dismiss, true);
    return () => window.removeEventListener("pointerdown", dismiss, true);
  }, [rail, library?.panel]);

  const anchor = menu?.connector;
  const catalogKey = anchor && JSON.stringify([anchor.id, anchor.side, revision]);
  useEffect(() => {
    if (!anchor || !catalogKey) return;
    let live = true;
    void session.observe({ kind: "connection-models", node: anchor.id, side: anchor.side }).then(value => {
      if (live && value.kind === "connection-models") setConnectionCatalog({ key: catalogKey, models: value.models });
    }).catch(error => {
      if (live) { setConnectionCatalog({ key: catalogKey, models: [] }); session.report(error); }
    });
    return () => { live = false; };
  }, [session, catalogKey]);

  const storeView = useCallback((nextViewport = viewport.current) => {
    persistView(session.projectId, board.id, { viewport: nextViewport, snap });
  }, [session.projectId, board.id, snap]);

  useEffect(() => {
    camera.setOnViewportCommit(next => {
      viewport.current = next;
      window.clearTimeout(saveViewport.current);
      saveViewport.current = window.setTimeout(() => storeView(next), 150);
    });
    return () => camera.setOnViewportCommit(undefined);
  }, [camera, storeView]);

  useEffect(() => {
    storeView();
    const flush = () => { window.clearTimeout(saveViewport.current); storeView(camera.getViewport()); };
    window.addEventListener("pagehide", flush);
    return () => { window.clearTimeout(saveViewport.current); window.removeEventListener("pagehide", flush); };
  }, [camera, storeView]);

  const pickTarget = useCallback((targetPick: PickTarget) => {
    const node = byId.get(targetPick.node);
    if (!node || !("recipe" in node)) return undefined;
    const field = inputsFor(node, catalog).find(item => item.name === targetPick.field);
    return field && { node, field };
  }, [byId, catalog]);

  const pickEligibleIds = useMemo(() => {
    if (!pick) return undefined;
    const target = pickTarget(pick);
    const eligible = new Set<string>();
    if (!target) return eligible;
    for (const node of board.nodes) {
      if (node.id === pick.node) continue;
      if (outputsFor(node).some(output => supplies(node, output, target.field, catalog))) {
        eligible.add(node.id);
      }
    }
    return eligible;
  }, [pick, pickTarget, board.nodes, catalog]);

  /** Retry obtains a fresh executable quote for the current deployment. */
  async function retryNode(node: Recipe) {
    if (busy) return;
    try {
      const receipt = await session.quote({ node: node.id });
      if (!canInvoke(receipt)) {
        focus(node.id);
        session.notify(receipt.needs[0]?.message ?? t("board.completeRequiredInputs"), true);
        return;
      }
      const result = await session.invoke(node.id, receipt);
      if (result.admission !== "accepted") session.notify("issue" in result ? result.issue : fieldLabel(result.admission), true);
      refreshRuns();
    } catch (error) { session.report(error); }
  }

  function removeNodes(ids: string[]) {
    const valid = ids.filter(id => byId.has(id));
    if (!valid.length || busy) return;
    const targetSet = new Set(valid);
    const affected = links.filter(link => !targetSet.has(link.target) && targetSet.has(link.source.node));
    if (affected.length > 0) {
      setRemoving(valid);
      return;
    }
    void session.operate({ kind: "node.remove", nodes: valid, expectedRevision: revision }).then(() => {
      clear();
      session.notify(valid.length === 1 ? t("board.deletedSingle")
        : t("board.deletedMultiple", { count: valid.length }));
    }).catch(() => {});
  }

  function disconnectWire(targetWire: Wire) {
    if (busy) return;
    setWire(undefined);
    void session.operate({ kind: "wire.disconnect", wire: targetWire, expectedRevision: revision }).catch(() => {});
  }

  function markFresh(ids: readonly string[]) {
    if (!ids.length) return;
    window.clearTimeout(freshTimer.current);
    setFreshIds(new Set(ids));
    freshTimer.current = window.setTimeout(() => setFreshIds(new Set()), 240);
  }
  useEffect(() => () => window.clearTimeout(freshTimer.current), []);

  function bringToFront(ids: readonly string[]) {
    if (!ids.length) return;
    setLayerOrder(previous => {
      if (ids.length === 1 && previous[ids[0]!] === layerCursor.current.top && layerCursor.current.top > 1) return previous;
      const count = board.nodes.length + 1;
      const baseRank = (id: string) => previous[id] ?? ((board.nodes.findIndex(n => n.id === id) + 1) / count);
      const sorted = [...ids].sort((a, b) => baseRank(a) - baseRank(b));
      const next = { ...previous };
      for (const id of sorted) next[id] = ++layerCursor.current.top;
      return next;
    });
  }
  function sendToBack(ids: readonly string[]) {
    if (!ids.length) return;
    setLayerOrder(previous => {
      const count = board.nodes.length + 1;
      const baseRank = (id: string) => previous[id] ?? ((board.nodes.findIndex(n => n.id === id) + 1) / count);
      const sorted = [...ids].sort((a, b) => baseRank(b) - baseRank(a));
      const next = { ...previous };
      for (const id of sorted) next[id] = --layerCursor.current.bottom;
      return next;
    });
  }

  function openNodeMenu(node: CanvasNode, x: number, y: number) {
    if (busy || pick) return;
    const isMulti = picked.length > 1 && picked.includes(node.id);
    if (isMulti) {
      setChoices({
        x, y,
        title: t("board.selectedNodesCount", { count: picked.length }),
        items: [
          { key: "copy", label: t("common.copy"), shortcut: modifier + " C", icon: Copy, run: () => { copy(picked); setChoices(undefined); } },
          { key: "front", label: t("board.bringToFront"), shortcut: "]", icon: BringToFront, separatorBefore: true, run: () => { bringToFront(picked); setChoices(undefined); } },
          { key: "back", label: t("board.sendToBack"), shortcut: "[", icon: SendToBack, run: () => { sendToBack(picked); setChoices(undefined); } },
          { key: "delete", label: t("common.delete"), shortcut: "⌫", icon: Trash2, danger: true, separatorBefore: true, run: () => { setChoices(undefined); removeNodes(picked); } },
        ],
      });
      return;
    }
    const isRecipe = "recipe" in node;
    const history = entries[node.id] ?? emptyHistory;
    const hasPreview = !isRecipe || history.files.length > 0 || currentMedia(board.results[node.id]?.current) !== undefined;
    const layout = board.layout[node.id];
    const hasManualSize = layout?.width !== undefined || layout?.height !== undefined;
    const items: AddNodeItem[] = [
      ...(hasPreview ? [{ key: "preview", label: t("node.preview"), icon: Expand, run: () => { setChoices(undefined); setLightbox({ nodeId: node.id }); } }] : []),
      ...(!isRecipe ? [{ key: "replace-media", label: t("node.replaceMedia"), icon: ArrowLeftRight, run: () => {
        setChoices(undefined); setReplacingMedia(node.id);
      } }] : []),
      ...(isRecipe ? [{ key: "history", label: t("history.generationHistory"), icon: History, run: () => {
        setChoices(undefined); setPicked([node.id]); bringToFront([node.id]); setWire(undefined); setHistoryNode(node.id);
      } }] : []),
      ...(isRecipe && currentMedia(board.results[node.id]?.current) !== undefined ? [{ key: "clear-result", label: t("board.clearSelectedOutput"), icon: CircleOff, run: () => {
        setChoices(undefined);
        void session.operate({ kind: "result.clear", node: node.id, expectedRevision: revision }).catch(() => {});
      } }] : []),
      { key: "rename", label: t("common.rename"), icon: Pencil, run: () => {
        setChoices(undefined); setPicked([node.id]); bringToFront([node.id]); setWire(undefined); setRenamingNode(node.id);
      } },
      { key: "copy", label: t("common.copy"), shortcut: modifier + " C", icon: Copy, run: () => { copy([node.id]); setChoices(undefined); } },
      { key: "trace", label: t("board.traceUpstream"), icon: GitBranch, separatorBefore: true, run: () => { setChoices(undefined); traceInputs(node.id); } },
      { key: "front", label: t("board.bringToFront"), shortcut: "]", icon: BringToFront, separatorBefore: true, run: () => { bringToFront([node.id]); setChoices(undefined); } },
      { key: "back", label: t("board.sendToBack"), shortcut: "[", icon: SendToBack, run: () => { sendToBack([node.id]); setChoices(undefined); } },
      ...(hasManualSize ? [{ key: "reset-size", label: t("board.resetDefaultSize"), icon: Maximize, run: () => {
        setChoices(undefined);
        void session.operate({ kind: "node.resize", node: node.id, expectedRevision: revision }).catch(() => {});
      } }] : []),
      { key: "delete", label: t("common.delete"), shortcut: "⌫", icon: Trash2, danger: true, separatorBefore: true, run: () => {
        setChoices(undefined); removeNodes([node.id]);
      } },
    ];
    setChoices({ x, y, title: nodeTitle(node, catalog.models), items });
  }

  function openEdgeMenu(targetWire: Wire, x: number, y: number) {
    if (busy || pick) return;
    const sourceNode = byId.get(targetWire.source.node);
    const targetNode = byId.get(targetWire.target);
    setChoices({
      x, y,
      title: `${fieldLabel(targetWire.source.output)} → ${fieldLabel(targetWire.input)}`,
      items: [
        ...(sourceNode ? [{ key: "source", label: t("board.locateUpstream", { name: nodeTitle(sourceNode, catalog.models) }), icon: GitBranch,
          run: () => { setChoices(undefined); focus(sourceNode.id); } }] : []),
        ...(targetNode ? [{ key: "target", label: t("board.locateDownstream", { name: nodeTitle(targetNode, catalog.models) }), icon: GitBranch,
          run: () => { setChoices(undefined); focus(targetNode.id); } }] : []),
        { key: "disconnect", label: t("common.disconnect"), shortcut: "⌫", icon: Unlink, danger: true, separatorBefore: true,
          run: () => { setChoices(undefined); disconnectWire(targetWire); } },
      ],
    });
  }

  // Stage 1: Structural geometry & precomputed Bézier edges (never recomputed on selection/trace clicks)
  const baseGeometry = useMemo(() => {
    const cards: CanvasBaseCardInput[] = board.nodes.map(node => {
      const saved = board.layout[node.id] ?? { x: 0, y: 0 };
      const pendingPatch = pendingLayouts.current.get(node.id)?.patch;
      const position = pendingPatch ? { ...saved, ...pendingPatch } : saved;
      const aspectKey = aspectIdentity(node, board);
      const size = nodeSize(node, catalog, aspectKey ? aspects[aspectKey] : undefined, board);
      const isRecipe = "recipe" in node;
      const isAudio = isRecipe
        ? node.media === "audio"
        : size.width === audioCardSize.width && size.height === audioCardSize.height;
      const idealAspect = size.width / size.height;
      const width = isAudio
        ? audioCardSize.width
        : position.width !== undefined ? Math.max(160, Math.round(position.width)) : size.width;
      const height = isAudio
        ? audioCardSize.height
        : position.width !== undefined ? Math.max(96, Math.round(width / idealAspect)) : size.height;
      const history = entries[node.id] ?? emptyHistory;
      const nodeResults = board.results[node.id];
      const current = nodeResults?.current;
      const lastFailure = nodeResults?.lastFailure;
      const run = current?.kind === "invocation"
        ? history.runs.find(item => item.address.environment === current.address.environment
          && item.address.invocation === current.address.invocation)
        : current === undefined && lastFailure !== undefined
          ? { phase: lastFailure.phase, issue: lastFailure.message }
          : undefined;
      const selectedMedia = currentMedia(current);
      const activeFileIndex = selectedMedia ? history.files.findIndex(entry => sameMedia(selectedMedia, entry.media)) : -1;
      const backgroundRunning = current?.kind !== "invocation" && history.runs.some(item => activePhases.has(item.phase));
      const mediaMissing = nodeMediaMissing(node, catalog, board);
      const expectsPreview = !isRecipe || selectedMedia !== undefined;
      const rawPreview = expectsPreview && !mediaMissing
        ? resolveNodePreview(session.projectId, node, catalog, selectedMedia)
        : undefined;
      const previewKey = rawPreview?.posterUrl ?? "";
      const probedDuration = previewKey ? probedDurations[previewKey] : undefined;
      const preview = rawPreview && rawPreview.durationSeconds === undefined && probedDuration !== undefined
        ? { ...rawPreview, durationSeconds: probedDuration }
        : rawPreview;
      return {
        node,
        title: nodeTitle(node, catalog.models),
        iconKind: cardIconKind(node, catalog),
        x: position.x,
        y: position.y,
        width,
        height,
        idealAspect,
        isAudio,
        accepts: inputsFor(node, catalog).length > 0,
        supplies: outputsFor(node).length > 0,
        files: history.files,
        currentMedia: selectedMedia,
        activeFileIndex,
        runsCount: history.runs.length + (lastFailure !== undefined ? 1 : 0),
        run,
        awaiting: current?.kind === "invocation" && (!run || run.phase === "complete"),
        backgroundRunning,
        specHint: nodeSpecHint(node, catalog),
        mediaSpec: nodeMediaSpec(node, catalog, board),
        audioCaption: nodeAudioCaption(node, catalog),
        mediaMissing,
        preview,
        previewLoadFailed: previewKey.length > 0 && failedPreviewKeys.has(previewKey),
        canReplaceMedia: !isRecipe,
        canRetry: isRecipe,
        canCancelRun: current?.kind === "invocation" && run !== undefined && activePhases.has(run.phase),
      };
    });
    return buildCanvasBaseGeometry({ cards, links });
  }, [
    board,
    catalog,
    links,
    entries,
    aspects,
    probedDurations,
    failedPreviewKeys,
    pendingLayoutTick,
    session.projectId,
  ]);

  // Stage 2: Lightweight ephemeral interaction/selection/trace composition (0 Bézier math)
  const scene = useMemo(() => {
    const pickedSet = new Set(picked);
    const singleSelectedId = picked.length === 1 && !pick ? picked[0] : undefined;
    return composeCanvasScene(baseGeometry, {
      pickedIds: pickedSet,
      singleSelectedId,
      renamingNodeId: renamingNode,
      historyNodeId: historyNode,
      freshIds,
      zIndexMap,
      selectedWireId: wire,
      traceRootId: tracing ? trace : undefined,
      tracingNodes: tracing?.nodes,
      tracingEdges: tracing?.edges,
      pickActive: Boolean(pick),
      pickEligibleIds,
      canDisconnect: !busy && !pick,
      runningLabel: t("phase.running"),
    });
  }, [
    baseGeometry,
    picked,
    wire,
    trace,
    tracing,
    pick,
    pickEligibleIds,
    historyNode,
    renamingNode,
    zIndexMap,
    freshIds,
    busy,
    t,
  ]);

  const hasNodes = scene.cards.length > 0;
  useEffect(() => {
    if (!surfaceReady) return;
    if (locating) {
      const single = locating.ids.length === 1 ? byId.get(locating.ids[0]!) : undefined;
      const bottomReserve = single && "recipe" in single ? 220 : 0;
      const move = locating.fresh
        ? view.reveal(locating.ids, locating.origin, locating.first, bottomReserve)
        : view.locate(locating.ids, bottomReserve);
      const rect = view.rect(locating.ids);
      if (move || rect) {
        setLocating(undefined);
        if (locating.fresh && rect) {
          stageHandleRef.current?.triggerArrival(
            { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 },
            Math.max(0.75, Math.min(1.5, Math.max(rect.width, rect.height) / 360)),
          );
        }
      }
    } else if (!framed.current && hasNodes) {
      framed.current = true;
      view.fit(scene.cards.map(card => card.id), true);
      setIsFramed(true);
    }
  }, [surfaceReady, locating, hasNodes, view, byId, scene.cards]);

  function focus(id: string) {
    const target = byId.get(id);
    setPicked([id]);
    bringToFront([id]);
    setInspecting(target && "recipe" in target ? id : undefined);
    setWire(undefined);
    setHistoryNode(undefined);
    setLocating({ ids: [id] });
  }
  function traceInputs(id: string) {
    setTrace(id);
    setLocating({ ids: [id] });
  }
  function clear() {
    setPicked([]);
    setInspecting(undefined);
    setHistoryNode(undefined);
    setRenamingNode(undefined);
    setWire(undefined);
  }

  function beginLayout() {
    setLayoutPhase("adjusting");
  }
  function beginDrag(draggedIds?: readonly string[]) {
    if (draggedIds && draggedIds.length > 0) {
      bringToFront(draggedIds);
      if (inspecting && !draggedIds.includes(inspecting)) setInspecting(undefined);
      if (historyNode && !draggedIds.includes(historyNode)) setHistoryNode(undefined);
    }
    beginLayout();
  }
  type LayoutEdit =
    | { readonly kind: "move"; readonly moves: readonly { readonly node: string; readonly x: number; readonly y: number }[] }
    | { readonly kind: "resize"; readonly node: string; readonly width?: number; readonly height?: number };

  function finishLayout(edit?: LayoutEdit) {
    setLayoutPhase(undefined);
    if (!edit || (edit.kind === "move" && edit.moves.length === 0)) return;
    const token = ++pendingLayoutSeq.current;
    const touchedIds: string[] = [];
    if (edit.kind === "move") {
      for (const move of edit.moves) {
        const prev = pendingLayouts.current.get(move.node)?.patch;
        pendingLayouts.current.set(move.node, { token, patch: { ...prev, x: move.x, y: move.y } });
        touchedIds.push(move.node);
      }
    } else {
      const prev = pendingLayouts.current.get(edit.node)?.patch;
      const patch = edit.width === undefined ? { ...prev } : { ...prev, width: edit.width, height: edit.height! };
      pendingLayouts.current.set(edit.node, { token, patch });
      touchedIds.push(edit.node);
    }
    setPendingLayoutTick(n => n + 1);
    const request = edit.kind === "move"
      ? session.operate({ kind: "node.move-batch", moves: edit.moves }, { quiet: true })
      : session.operate(
          edit.width === undefined
            ? { kind: "node.resize", node: edit.node }
            : { kind: "node.resize", node: edit.node, width: edit.width, height: edit.height! },
          { quiet: true },
        );
    void request.catch(() => {}).finally(() => {
      let cleared = false;
      for (const id of touchedIds) {
        if (pendingLayouts.current.get(id)?.token === token) {
          pendingLayouts.current.delete(id);
          cleared = true;
        }
      }
      if (cleared) setPendingLayoutTick(n => n + 1);
    });
  }

  const pointOf = (x: number, y: number) => camera.screenToWorldClient({ x, y });
  const obstacles = () => scene.cards.map(c => ({ x: c.x, y: c.y, width: c.width, height: c.height }));
  const centre = () => {
    const rectangle = stageHostRef.current?.getBoundingClientRect();
    return rectangle ? pointOf(rectangle.left + rectangle.width / 2, rectangle.top + rectangle.height / 2) : { x: 160, y: 160 };
  };
  const selectedIds = picked.filter(id => byId.has(id));
  const selectedIdsKey = selectedIds.join("\u0000");
  const handledFocusTokenRef = useRef<number>(0);

  useEffect(() => {
    if (!active) return;
    publishSurfaceState({
      route: `/projects/${encodeURIComponent(session.projectId)}/canvas`,
      projectId: session.projectId,
      mode: "canvas",
      focused: windowFocused,
      ...(selectedIds.length > 0 ? { focus: { ids: selectedIds } } : {}),
    });
  }, [active, windowFocused, session.projectId, selectedIdsKey]);

  useEffect(() => {
    if (!active || !surfaceReady || pendingFocus === undefined) return;
    if (pendingFocus.token === handledFocusTokenRef.current) return;
    const targetIds = (pendingFocus.focus.ids ?? []).filter(id => byId.has(id));
    handledFocusTokenRef.current = pendingFocus.token;
    if (targetIds.length === 1) {
      focus(targetIds[0]!);
    } else if (targetIds.length > 1) {
      setPicked(targetIds);
      bringToFront(targetIds);
      setInspecting(undefined);
      setWire(undefined);
      setHistoryNode(undefined);
      setLocating({ ids: targetIds });
    }
  }, [active, surfaceReady, pendingFocus, byId]);

  const recipeSpec = (model: Catalog["models"][number], mode?: string): CanvasNodeCreateSpec => ({
    kind: "recipe",
    media: model.media,
    model: model.id,
    ...(mode === undefined ? {} : { mode }),
  });
  function candidateMedia() {
    return catalog.media.entries.flatMap(entry => entry.state !== "available" ? [] : [{
      spec: { kind: "media", media: entry.reference } satisfies CanvasNodeCreateSpec,
      preview: previewNodeFromSpec({ kind: "media", media: entry.reference }),
      label: mediaName(entry.reference.path),
      detail: entry.mediaType,
    }]);
  }
  function create(spec: CanvasNodeCreateSpec, at: XYPosition, options: { centered?: boolean; anchor?: Anchor; connect?: CanvasNodeCreateConnection } = {}) {
    const source = options.anchor && view.rect([options.anchor.id]);
    const before = options.anchor?.side === "target";
    const others = obstacles();
    const size = nodeSize(previewNodeFromSpec(spec), catalog);
    const placement = options.centered ? placeAround(at, size, others)
      : source && menu?.centred ? before ? placeLeftOf(source, size, others) : placeRightOf(source, size, others)
      : options.anchor?.side === "source" ? placeRightward(at, size, others) : placeFrom({ ...at, ...size }, others, before);
    const origin = view.origin();
    const first = !board.nodes.length;
    setMenu(undefined); setChoices(undefined);
    void session.operate({
      kind: "node.create",
      node: spec,
      placement: rounded(placement),
      ...(options.connect === undefined ? {} : { connect: options.connect }),
      expectedRevision: revision,
    }).then(receipt => {
      const createdId = receipt.ids?.[0];
      if (!createdId) return;
      setRail(undefined); setTrace(undefined); setPicked([createdId]); bringToFront([createdId]); markFresh([createdId]);
      setInspecting(spec.kind === "recipe" ? createdId : undefined); setHistoryNode(undefined);
      setLocating({ ids: [createdId], fresh: true, origin, first });
    }).catch(() => {});
  }

  function chooseOnCanvas(node: CanvasNode) {
    if (!pick || !pickEligibleIds?.has(node.id)) return;
    const target = pickTarget(pick);
    if (!target) return;
    const { node: recipe, field } = target;
    const options = outputsFor(node).filter(output => supplies(node, output, field, catalog));
    const apply = (output: string) => {
      void session.operate({
        kind: "input.set-resource",
        node: recipe.id,
        input: field.name,
        mutation: {
          action: "set",
          value: { from: { node: node.id, output } },
          ...(pick.index === undefined ? {} : { index: pick.index }),
        },
        expectedRevision: revision,
      }).then(() => { setPick(undefined); setChoices(undefined); focus(recipe.id); }).catch(() => {});
    };
    if (options.length === 1) { apply(options[0]!); return; }
    const rect = view.rect([node.id]);
    const pos = rect && camera.worldToScreenClient({ x: rect.x + rect.width, y: rect.y });
    setChoices({ x: pos?.x ?? 100, y: pos?.y ?? 100, title: t("board.chooseOutput"),
      items: options.map(output => ({ key: output, label: fieldLabel(output), icon: GitBranch, run: () => apply(output) })) });
  }

  function connectionOptions(anchorVal: Anchor, other: CanvasNode, document = board) {
    const start = byId.get(anchorVal.id);
    if (!start || start.id === other.id) return [];
    return linksFor(document, catalog, anchorVal.side === "source" ? start : other, anchorVal.side === "source" ? other : start);
  }

  function openConnector(id: string, side: ConnectorSide, x: number, y: number) {
    if (busy || pick || hand) return;
    const rectangle = view.rect([id]);
    if (!rectangle) return;
    setMenu({ x, y, at: pointOf(x, y), connector: { id, side }, centred: true,
      start: { x: rectangle.x + (side === "source" ? rectangle.width : 0), y: rectangle.y + rectangle.height / 2 } });
  }

  const assets = candidateMedia();
  const modelsFor = (category: Category) => sortModelsByProtocol(catalog.palette.filter(model => model.media === category));
  const creationModels = menu ? catalog.palette.flatMap(model => {
    const menuAnchor = menu.connector;
    if (!menuAnchor) return [{ model, links: [] as AddNodeItem[] }];
    const connChoices = connectionCatalog?.key === catalogKey
      ? connectionCatalog?.models.find(item => item.model === model.id)?.connections ?? [] : [];
    const modelLinks = connChoices.flatMap(option => {
      const mode = "mode" in option ? option.mode : undefined;
      const spec = recipeSpec(model, mode);
      const previewNode = previewNodeFromSpec(spec);
      const start = byId.get(menuAnchor.id);
      if (!start) return [];
      const [source, target] = menuAnchor.side === "source" ? [start, previewNode] : [previewNode, start];
      const valid = canConnect({ ...board, nodes: [...board.nodes, previewNode] }, catalog,
        { source: source.id, sourceHandle: option.output, target: target.id, targetHandle: option.input });
      const modeField = model.authoring.find(field => field.name === "mode");
      const inputField = model.authoring.find(field => field.name === option.input);
      const modeLabel = mode ? (modeField?.choiceLabels?.[mode] ?? fieldLabel(mode)) : undefined;
      const inputLabel = inputField?.label ?? fieldLabel(option.input);
      const connectSpec: CanvasNodeCreateConnection = menuAnchor.side === "source"
        ? { source: menuAnchor.id, sourceHandle: option.output, targetHandle: option.input }
        : { target: menuAnchor.id, targetHandle: option.input, sourceHandle: option.output };
      return !valid ? [] : [{
        key: JSON.stringify([mode, option.input, option.output]),
        label: [modeLabel, inputLabel].filter(Boolean).join(" / "),
        detail: fieldLabel(option.output), icon: GitBranch,
        run: () => create(spec, menu.at, { anchor: menuAnchor, connect: connectSpec }),
      }];
    });
    return modelLinks.length ? [{ model, links: modelLinks }] : [];
  }) : [];

  const modifier = /Mac|iPhone|iPad/u.test(navigator.platform) ? "⌘" : "Ctrl";
  const menuItems: AddNodeItem[] = !menu ? [] : menu.category ? [
    { key: "categories", label: t("common.back"), icon: ArrowLeft, run: () => {
      const { category: _category, ...parent } = menu;
      setMenu(parent);
    } },
    ...creationModels
      .filter(({ model }) => model.media === menu.category)
      .sort((first, second) => protocolRank(first.model.protocol) - protocolRank(second.model.protocol))
      .map(({ model, links: modelLinks }) => {
        const tag = protocolTag(model.protocol);
        return {
          key: model.id,
          label: model.title,
          ...(tag ? { detail: tag } : {}),
          icon: modelIcon(model),
          run: () => {
            if (!menu.connector) create(recipeSpec(model), menu.at);
            else if (modelLinks.length === 1) modelLinks[0]!.run();
            else setChoices({ x: menu.x, y: menu.y, title: t("board.chooseInput"), items: modelLinks,
              cancelled: () => setMenu(undefined) });
          },
        };
      }),
  ] : [
    ...categories.map(item => ({
      key: item.id, label: item.label, icon: item.icon, disabled: !creationModels.some(({ model }) => model.media === item.id),
      run: () => setMenu({ ...menu, category: item.id }),
    })),
    ...(!menu.connector ? [
      { key: "media", label: t("board.chooseFromLibrary"), icon: Images, separatorBefore: true,
        run: () => { setRail(undefined); setLibrary({ at: menu.at }); setMenu(undefined); } },
      ...(clipboard.current ? [{ key: "paste", label: t("board.pasteHere"), shortcut: modifier + " V", icon: ClipboardPaste,
        run: () => { setMenu(undefined); paste(menu.at); } }] : []),
    ] : assets.flatMap(({ spec, preview, label, detail }, index) => {
      const menuAnchor = menu.connector;
      const item = { key: spec.media.path, label, detail, icon: cardIcon(preview, catalog), separatorBefore: index === 0 };
      if (!menuAnchor) return [{ ...item, run: () => create(spec, menu.at) }];
      return connectionOptions(menuAnchor, preview, { ...board, nodes: [...board.nodes, preview] }).map((option, position) => {
        const connectSpec: CanvasNodeCreateConnection = menuAnchor.side === "source"
          ? { source: menuAnchor.id, sourceHandle: option.sourceHandle, targetHandle: option.targetHandle }
          : { target: menuAnchor.id, targetHandle: option.targetHandle, sourceHandle: option.sourceHandle };
        return {
          ...item,
          key: item.key + "/" + position,
          label: label + " / " + option.label,
          run: () => create(spec, menu.at, { anchor: menuAnchor, connect: connectSpec }),
        };
      });
    })),
  ];

  async function placeMedia(items: MediaChoice[]) {
    const occupied = obstacles();
    const at = library?.at ?? centre();
    const origin = view.origin();
    const existingIds: string[] = [];
    const batchItems: { readonly node: CanvasNodeCreateSpec; readonly placement: CanvasPlacement }[] = [];
    for (const item of items) {
      const existing = board.nodes.find(node => !("recipe" in node) && node.media.path === item.reference.path);
      if (existing) { existingIds.push(existing.id); continue; }
      const spec: CanvasNodeCreateSpec = { kind: "media", media: item.reference };
      const size = nodeSize(previewNodeFromSpec(spec), catalog);
      const placement = placeAround(at, size, occupied);
      occupied.push({ ...placement, ...size });
      batchItems.push({ node: spec, placement: rounded(placement) });
    }
    const createdIds = batchItems.length > 0
      ? (await session.operate({ kind: "node.create-batch", items: batchItems, expectedRevision: revision })).ids ?? []
      : [];
    const ids = [...existingIds, ...createdIds];
    setPicked(ids); bringToFront(ids); if (createdIds.length > 0) markFresh(createdIds); setInspecting(undefined); setTrace(undefined);
    setLocating({ ids, fresh: createdIds.length > 0, origin, first: !board.nodes.length });
  }

  async function importFiles(files: readonly File[], at?: XYPosition, folder?: string | null) {
    if (!files.length || importing) return;
    setImporting(true);
    const settledEntries = await Promise.allSettled(files.map(file => session.importMedia(file, folder)));
    try {
      const failures = settledEntries.flatMap(item => item.status === "rejected" ? [String(item.reason)] : []);
      const references = settledEntries.flatMap(item => item.status === "fulfilled" ? [item.value] : []);
      if (at && references.length) {
        const occupied = obstacles();
        const batchItems = references.map((media, index) => {
          const spec: CanvasNodeCreateSpec = { kind: "media", media };
          const placement = placeFrom({ ...at, x: at.x + index * 24, y: at.y + index * 24, ...nodeSize(previewNodeFromSpec(spec), catalog) }, occupied);
          occupied.push(placement);
          return { node: spec, placement: rounded(placement) };
        });
        const receipt = await session.operate({ kind: "node.create-batch", items: batchItems });
        const ids = [...(receipt.ids ?? [])];
        setPicked(ids); bringToFront(ids); markFresh(ids); setInspecting(undefined); setLocating({ ids, fresh: true, origin: view.origin() });
      }
      await session.refresh();
      setRail(undefined); if (!at) setLibrary({ panel: true }); setQuery("");
      if (failures.length) session.notify(failures.join("\n"), true);
    } catch (error) { session.report(error); }
    finally { setImporting(false); }
  }

  function dropOnCanvas(event: DragEvent<HTMLDivElement>) {
    const model = catalog.palette.find(item => item.id === event.dataTransfer.getData(modelDragType));
    if (model && !busy) {
      event.preventDefault();
      create(recipeSpec(model), pointOf(event.clientX, event.clientY));
      return;
    }
    if (event.dataTransfer.files.length && !busy && !importing) {
      event.preventDefault();
      void importFiles(Array.from(event.dataTransfer.files), pointOf(event.clientX, event.clientY));
      return;
    }
    const path = event.dataTransfer.getData(mediaDragType);
    if (!path || busy || !assets.some(asset => asset.spec.media.path === path)) return;
    event.preventDefault();
    const existing = board.nodes.find(node => !("recipe" in node) && node.media.path === path);
    const point = pointOf(event.clientX, event.clientY);
    if (existing) {
      void session.operate({ kind: "node.move-batch", moves: [{ node: existing.id, ...rounded(point) }], expectedRevision: revision })
        .then(() => focus(existing.id)).catch(() => {});
    } else {
      create({ kind: "media", media: { path } }, point);
    }
  }

  function copy(ids = selectedIds) {
    if (!ids.length) return;
    clipboard.current = { nodes: board.nodes.filter(node => ids.includes(node.id)), layouts: board.layout };
  }
  function paste(at?: XYPosition) {
    const source = clipboard.current;
    if (!source || busy) return;
    const liveNodes = source.nodes.filter(node => byId.has(node.id));
    if (!liveNodes.length) return;
    const frame = bounds(liveNodes.map(node => ({ ...nodeSize(node, catalog), ...board.layout[node.id]! })));
    if (!frame) return;
    const offset = rounded(at ? { x: at.x - frame.x, y: at.y - frame.y } : pasteOffset(frame, obstacles()));
    const origin = view.origin();
    void session.operate({
      kind: "node.duplicate",
      nodes: liveNodes.map(node => node.id),
      offset,
      expectedRevision: revision,
    }).then(receipt => {
      const ids = [...(receipt.ids ?? [])];
      if (!ids.length) return;
      const sole = ids.length === 1 ? liveNodes[0] : undefined;
      setPicked(ids); bringToFront(ids); markFresh(ids);
      setInspecting(sole && "recipe" in sole ? ids[0] : undefined);
      setWire(undefined); setHistoryNode(undefined); setRenamingNode(undefined);
      setLocating({ ids, origin, fresh: true });
    }).catch(() => {});
  }

  const visibleIds = scene.cards.map(card => card.id);
  const zoomCommands: ZoomCommand[] = [
    { id: "in", label: t("zoom.in"), shortcut: modifier + " +", run: () => view.zoomBy(zoomStep) },
    { id: "out", label: t("zoom.out"), shortcut: modifier + " -", run: () => view.zoomBy(1 / zoomStep) },
    { id: "fit", label: t("zoom.fit"), shortcut: "⇧ 1", disabled: !visibleIds.length, run: () => view.fit(visibleIds) },
    { id: "selected", label: t("zoom.selection"), shortcut: "⇧ 2", disabled: !selectedIds.length, run: () => view.fit(selectedIds) },
    ...[50, 100, 200].map(percent => ({ id: String(percent), label: t("zoom.toPercent", { percent }),
      shortcut: percent === 100 ? modifier + " 1" : "", separatorBefore: percent === 50, run: () => view.zoomTo(percent / 100) })),
  ];

  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  keyHandler.current = (event: KeyboardEvent) => {
    if (event.defaultPrevented || (event.target as Element | null)?.closest("input, textarea, [contenteditable], [role=menu], [role=listbox], dialog")) return;
    const meta = event.metaKey || event.ctrlKey;
    const key = event.key.toLowerCase();
    if (event.code === "Space" && !meta && !menu && !choices && !removing && !lightbox
      && !(event.target as Element | null)?.closest("button, a, [role=button]") && layoutPhase === undefined && !connecting) {
      event.preventDefault();
      setSpacePan(true);
      return;
    }
    const run = (id: string) => { const action = zoomCommands.find(command => command.id === id); if (action && !action.disabled) { event.preventDefault(); action.run(); } };
    if (key === "escape") {
      if (stageHandleRef.current?.cancelGesture()) { event.preventDefault(); return; }
      if (historyNode) { setHistoryNode(undefined); return; }
      if (trace) { setTrace(undefined); return; }
      setPick(undefined); setRail(undefined); setLibrary(undefined);
      if (!menu && !choices) clear();
    }
    if (meta && ["=", "+"].includes(key)) run("in");
    if (meta && ["-", "_"].includes(key)) run("out");
    if (meta && event.code === "Digit1") run("100");
    if (!meta && event.shiftKey && event.code === "Digit1") run("fit");
    if (!meta && event.shiftKey && event.code === "Digit2") run("selected");
    if (busy || pick) return;
    if (meta && key === "z") { event.preventDefault(); void session.editHistory(event.shiftKey ? "redo" : "undo").catch(() => {}); }
    if (meta && key === "y") { event.preventDefault(); void session.editHistory("redo").catch(() => {}); }
    if (meta && key === "c" && selectedIds.length) { event.preventDefault(); copy(); }
    if (meta && key === "v" && clipboard.current) { event.preventDefault(); paste(); }
    if (meta && key === "a") {
      event.preventDefault();
      setPicked(scene.cards.map(card => card.id));
      setInspecting(undefined);
      setHistoryNode(undefined);
      setRenamingNode(undefined);
      setWire(undefined);
    }
    if (!meta && !event.altKey && !event.shiftKey && event.key === "]" && selectedIds.length) {
      event.preventDefault(); bringToFront(selectedIds);
    }
    if (!meta && !event.altKey && !event.shiftKey && event.key === "[" && selectedIds.length) {
      event.preventDefault(); sendToBack(selectedIds);
    }
    if (key === "backspace" || key === "delete") {
      if (selectedWire) { event.preventDefault(); disconnectWire(selectedWire); }
      else if (selectedIds.length) { event.preventDefault(); removeNodes(selectedIds); }
    }
    if (!meta && !event.altKey && !event.shiftKey && (event.key === "ArrowLeft" || event.key === "ArrowRight")
      && selectedIds.length === 1 && !lightbox && !removing && !renamingNode) {
      const targetNode = byId.get(selectedIds[0]!);
      if (targetNode && "recipe" in targetNode) {
        const files = (entries[targetNode.id] ?? emptyHistory).files;
        if (files.length > 1) {
          event.preventDefault();
          const current = currentMedia(board.results[targetNode.id]?.current);
          const activeIndex = current ? files.findIndex(item => sameMedia(current, item.media)) : -1;
          const delta = event.key === "ArrowLeft" ? -1 : 1;
          const nextIndex = activeIndex < 0 ? 0 : (activeIndex + delta + files.length) % files.length;
          const nextFile = files[nextIndex];
          if (nextFile) {
            void session.operate({ kind: "result.select", node: targetNode.id, media: nextFile.media, expectedRevision: revision }).catch(() => {});
          }
        }
      }
    }
  };

  const pasteHandler = useRef<(event: ClipboardEvent) => void>(() => {});
  pasteHandler.current = (event: ClipboardEvent) => {
    if (busy || importing || (event.target as Element | null)?.closest("input, textarea, [contenteditable], dialog")) return;
    const files = Array.from(event.clipboardData?.files ?? []).filter(file => /^(image|video|audio)\//u.test(file.type));
    if (!files.length) return;
    event.preventDefault();
    void importFiles(files, centre());
  };

  useEffect(() => {
    const keydown = (event: KeyboardEvent) => {
      if (!activeRef.current) return;
      keyHandler.current(event);
    };
    const keyup = (event: KeyboardEvent) => {
      if (!activeRef.current) return;
      if (event.code === "Space") setSpacePan(false);
    };
    const blur = () => { setSpacePan(false); };
    const onPaste = (event: ClipboardEvent) => {
      if (!activeRef.current) return;
      pasteHandler.current(event);
    };
    document.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", blur);
    window.addEventListener("paste", onPaste);
    return () => {
      document.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", blur);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  const liveRef = useRef({
    board, byId, entries, links, scene, revision, busy,
    picked, inspecting, historyNode,
    chooseOnCanvas, bringToFront, beginDrag, beginLayout, finishLayout,
    openConnector, openNodeMenu, openEdgeMenu, clear, storeView,
    connectionOptions, retryNode, refreshRuns, disconnectWire,
  });
  liveRef.current = {
    board, byId, entries, links, scene, revision, busy,
    picked, inspecting, historyNode,
    chooseOnCanvas, bringToFront, beginDrag, beginLayout, finishLayout,
    openConnector, openNodeMenu, openEdgeMenu, clear, storeView,
    connectionOptions, retryNode, refreshRuns, disconnectWire,
  };

  const canConnectNodes = useCallback((connAnchor: { readonly id: string; readonly side: ConnectorSide }, targetId: string) => {
    const targetNode = liveRef.current.byId.get(targetId);
    if (!targetNode) return false;
    return liveRef.current.connectionOptions(connAnchor, targetNode).length > 0;
  }, []);

  const handleStageEffect = useCallback((effect: CanvasEffect) => {
    const live = liveRef.current;
    switch (effect.kind) {
      case "viewport.set": {
        if (effect.commit) {
          viewport.current = effect.viewport;
          window.clearTimeout(saveViewport.current);
          saveViewport.current = window.setTimeout(() => liveRef.current.storeView(effect.viewport), 150);
        }
        return;
      }
      case "selection.set": {
        setPicked([...effect.ids]);
        if (effect.clearWire) setWire(undefined);
        if (effect.clearTrace) setTrace(undefined);
        if (effect.ids.length === 1 && effect.inspectId !== undefined) {
          setInspecting(effect.inspectId);
        } else if (effect.ids.length !== 1 || effect.ids[0] !== live.inspecting) {
          setInspecting(undefined);
        }
        if (effect.ids.length !== 1 || effect.ids[0] !== live.historyNode) {
          setHistoryNode(undefined);
        }
        return;
      }
      case "selection.clear": {
        setTrace(undefined);
        live.clear();
        return;
      }
      case "edge.select": {
        setPicked([]);
        setInspecting(undefined);
        setHistoryNode(undefined);
        setWire(effect.edgeId);
        return;
      }
      case "node.bringToFront": {
        live.bringToFront(effect.ids);
        return;
      }
      case "node.pickReference": {
        const node = live.byId.get(effect.nodeId);
        if (node) live.chooseOnCanvas(node);
        return;
      }
      case "node.dragStart": {
        live.beginDrag(effect.ids);
        return;
      }
      case "node.dragCommit": {
        live.finishLayout({ kind: "move", moves: effect.moves.map(m => ({ node: m.id, x: m.x, y: m.y })) });
        return;
      }
      case "node.dragCancel": {
        live.finishLayout();
        return;
      }
      case "node.resizeStart": {
        live.beginLayout();
        return;
      }
      case "node.resizeCommit": {
        live.finishLayout({ kind: "resize", node: effect.nodeId, width: effect.width, height: effect.height });
        return;
      }
      case "node.resizeCancel": {
        live.finishLayout();
        return;
      }
      case "connect.start": {
        connectRevisionRef.current = live.revision;
        setConnecting(true);
        return;
      }
      case "connect.cancel": {
        setConnecting(false);
        return;
      }
      case "connect.clickMenu": {
        setConnecting(false);
        live.openConnector(effect.anchor.id, effect.anchor.side, effect.clientX, effect.clientY);
        return;
      }
      case "connect.dropOnPane": {
        setConnecting(false);
        setMenu({
          x: effect.clientX,
          y: effect.clientY,
          at: effect.atWorld,
          connector: effect.anchor,
          start: effect.startWorld,
        });
        return;
      }
      case "connect.dropOnCard": {
        setConnecting(false);
        const targetNode = live.byId.get(effect.targetId);
        if (!targetNode) return;
        const options = live.connectionOptions(effect.anchor, targetNode);
        const apply = (option: ConnectionOption) => {
          setChoices(undefined);
          void session.operate({
            kind: "wire.connect",
            source: option.source,
            sourceHandle: option.sourceHandle,
            target: option.target,
            targetHandle: option.targetHandle,
            expectedRevision: connectRevisionRef.current,
          })
            .then(() => { stageHandleRef.current?.triggerPerspectiveFeedback(targetNode.id, "confirm"); })
            .catch(() => { stageHandleRef.current?.triggerPerspectiveFeedback(targetNode.id, "reject"); });
        };
        if (!options.length) {
          stageHandleRef.current?.triggerPerspectiveFeedback(targetNode.id, "reject");
          return;
        }
        if (options.length === 1) {
          apply(options[0]!);
          return;
        }
        stageHandleRef.current?.holdPerspective(targetNode.id);
        setChoices({
          x: effect.clientX,
          y: effect.clientY,
          title: t("board.connectTo"),
          items: options.map((option, index) => ({
            key: String(index),
            label: option.label,
            detail: option.detail,
            icon: GitBranch,
            run: () => apply(option),
          })),
          cancelled: () => {
            stageHandleRef.current?.triggerPerspectiveFeedback(targetNode.id, "settle");
          },
        });
        return;
      }
      case "title.startRename": {
        setPicked([effect.nodeId]);
        live.bringToFront([effect.nodeId]);
        setWire(undefined);
        setRenamingNode(effect.nodeId);
        return;
      }
      case "node.openLightbox": {
        setLightbox({ nodeId: effect.nodeId });
        return;
      }
      case "pane.openMenu": {
        setChoices(undefined);
        setMenu({ x: effect.clientX, y: effect.clientY, at: effect.atWorld });
        return;
      }
      case "node.openContextMenu": {
        const node = live.byId.get(effect.nodeId);
        if (node) live.openNodeMenu(node, effect.clientX, effect.clientY);
        return;
      }
      case "edge.openContextMenu": {
        const link = live.links.find(item => wireId(item) === effect.edgeId);
        if (link) {
          setWire(effect.edgeId);
          live.openEdgeMenu(link, effect.clientX, effect.clientY);
        }
        return;
      }
    }
  }, [session, t]);

  const recordAspectForNode = useCallback((nodeId: string, ratio: number) => {
    const target = liveRef.current.byId.get(nodeId);
    if (!target || !Number.isFinite(ratio) || ratio <= 0) return;
    const aspectKey = aspectIdentity(target, liveRef.current.board);
    if (!aspectKey) return;
    setAspects(previous => Math.abs((previous[aspectKey] ?? 0) - ratio) < 0.01 ? previous : { ...previous, [aspectKey]: ratio });
  }, []);

  const handleAspectUrl = useCallback((url: string, ratio: number) => {
    if (!Number.isFinite(ratio) || ratio <= 0) return;
    for (const card of liveRef.current.scene.cards) {
      if (card.previewKey === url) {
        recordAspectForNode(card.id, ratio);
      }
    }
  }, [recordAspectForNode]);

  const handleDurationUrl = useCallback((url: string, durationSeconds: number) => {
    if (!url || !Number.isFinite(durationSeconds) || durationSeconds <= 0) return;
    setProbedDurations(previous => previous[url] === durationSeconds ? previous : { ...previous, [url]: durationSeconds });
  }, []);

  const handleErrorUrl = useCallback((url: string) => {
    if (!url) return;
    setFailedPreviewKeys(prev => (prev.has(url) ? prev : new Set([...prev, url])));
  }, []);

  const handleRecoveredUrl = useCallback((url: string) => {
    if (!url) return;
    setFailedPreviewKeys(prev => {
      if (!prev.has(url)) return prev;
      const next = new Set(prev);
      next.delete(url);
      return next;
    });
  }, []);

  const handleErrorNode = useCallback((_nodeId: string, previewKey: string) => {
    if (!previewKey) return;
    setFailedPreviewKeys(prev => (prev.has(previewKey) ? prev : new Set([...prev, previewKey])));
  }, []);

  const handleStopRename = useCallback((id: string) => {
    setRenamingNode(currentId => currentId === id ? undefined : currentId);
  }, []);

  const handleToggleHistory = useCallback((id: string) => {
    setWire(undefined);
    setPicked([id]);
    liveRef.current.bringToFront([id]);
    setHistoryNode(currentId => currentId === id ? undefined : id);
  }, []);

  const handleOpenLightbox = useCallback((id: string) => {
    setLightbox({ nodeId: id });
  }, []);

  const handleOpenContextMenu = useCallback((id: string, x: number, y: number) => {
    const target = liveRef.current.byId.get(id);
    if (target) liveRef.current.openNodeMenu(target, x, y);
  }, []);

  const handleReplaceMedia = useCallback((id: string) => {
    setReplacingMedia(id);
  }, []);

  const handleRetry = useCallback((id: string) => {
    const target = liveRef.current.byId.get(id);
    if (target && "recipe" in target) void liveRef.current.retryNode(target);
  }, []);

  const handleCancelRun = useCallback((id: string) => {
    const current = liveRef.current.board.results[id]?.current;
    const history = liveRef.current.entries[id] ?? emptyHistory;
    const run = current?.kind === "invocation"
      ? history.runs.find(item => item.address.environment === current.address.environment
        && item.address.invocation === current.address.invocation)
      : undefined;
    if (run !== undefined && activePhases.has(run.phase)) {
      void session.cancel(id, run.address).then(liveRef.current.refreshRuns).catch(session.report);
    }
  }, [session]);

  const handleDisconnectEdge = useCallback((edgeId: string) => {
    const link = liveRef.current.links.find(item => wireId(item) === edgeId);
    if (link) liveRef.current.disconnectWire(link);
  }, []);

  const handleStepHistory = useCallback((nodeId: string, delta: number) => {
    const live = liveRef.current;
    if (live.busy) return;
    const card = live.scene.cardById.get(nodeId);
    if (!card || !card.files.length) return;
    const nextIndex = card.activeFileIndex < 0 ? 0 : (card.activeFileIndex + delta + card.files.length) % card.files.length;
    const target = card.files[nextIndex];
    if (target) {
      void session.operate({ kind: "result.select", node: nodeId, media: target.media, expectedRevision: live.revision }).catch(() => {});
    }
  }, [session]);

  const railTitle = categories.find(item => item.id === rail)?.label;
  const railModels = rail ? modelsFor(rail) : [];
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filtered = railModels.filter(model => {
    if (!normalizedQuery) return true;
    if (model.title.toLocaleLowerCase().includes(normalizedQuery)) return true;
    const tag = protocolTag(model.protocol);
    return tag !== undefined && tag.toLocaleLowerCase().includes(normalizedQuery);
  });
  const toggleRail = (next: Category) => { setLibrary(undefined); setRail(rail === next ? undefined : next); setQuery(""); };
  const lightboxNode = lightbox ? byId.get(lightbox.nodeId) : undefined;
  const historyTarget = historyNode ? byId.get(historyNode) : undefined;
  const aspectOf = (targetNode?: CanvasNode) => {
    if (!targetNode) return undefined;
    const key = aspectIdentity(targetNode, board);
    const size = nodeSize(targetNode, catalog, key ? aspects[key] : undefined, board);
    return size.width > 0 && size.height > 0 ? size.width / size.height : undefined;
  };
  const pendingConnection = menu?.start && menu.connector
    ? { from: menu.start, to: menu.at, side: menu.connector.side }
    : undefined;

  return <CanvasCameraContext.Provider value={camera}>
    <section className={`generation-canvas${isFramed ? " is-framed" : ""}${pick ? " picking-reference" : ""}${connecting ? " is-connecting" : ""}${layoutPhase === "adjusting" ? " is-adjusting-layout" : ""}`}
      aria-label={t("board.canvasAria")}>
      <div className="graph-body">
        <nav className="graph-create-rail" aria-label={t("board.railAria")}>
          {categories.map(item => <button type="button" key={item.id} disabled={busy || !surfaceReady || modelsFor(item.id).length === 0}
            aria-label={t("board.addCategoryAria", { label: item.label })}
            title={modelsFor(item.id).length ? item.label : t("board.noModelSelected")}
            aria-pressed={rail === item.id} onClick={() => toggleRail(item.id)}>
            <item.icon size={19}/><span>{item.label}</span>
          </button>)}
          <div className="graph-rail-divider"/>
          <button type="button" aria-label={t("library.projectMedia")} aria-pressed={library?.panel === true}
            onClick={() => { setRail(undefined); setLibrary(library?.panel ? undefined : { panel: true }); }}>
            <Images size={19}/><span>{t("library.projectMedia")}</span>
          </button>
          <button type="button" aria-label={t("board.import")} disabled={importing || busy} onClick={() => fileInput.current?.click()}>
            <Upload size={19}/><span>{t("board.import")}</span>
          </button>
          <input ref={fileInput} type="file" accept="image/*,video/*,audio/*" multiple hidden onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            void importFiles(files);
          }}/>
        </nav>
        {library && !library.panel && <MediaPicker catalog={catalog} disabled={busy} usedMedia={usedMedia}
          confirmLabel={t("library.addToCanvas")} close={() => setLibrary(undefined)} onConfirm={placeMedia}/>}
        <AnimatePresence>{library?.panel && <motion.aside key="media" aria-label={t("library.projectMedia")}
          className="graph-library graph-media-library nowheel" style={{ transformOrigin: "0% 50%" }} {...popupMotion(reduced, .92)}>
          <MediaPicker panel dragType={mediaDragType} catalog={catalog} disabled={busy || !surfaceReady} usedMedia={usedMedia}
            onImportFiles={(files, folder) => importFiles(files, undefined, folder)}
            confirmLabel={t("library.addToCanvas")} close={() => setLibrary(undefined)} onConfirm={placeMedia}/>
        </motion.aside>}
        {rail && <motion.aside key="models" className="graph-library graph-model-library nowheel" style={{ transformOrigin: "0% 50%" }} {...popupMotion(reduced, .92)}>
          <div className="graph-library-heading">
            <strong>{railTitle}</strong>
            <span className="canvas-media-count">{railModels.length}</span>
            <IconButton label={t("common.close")} onClick={() => setRail(undefined)}><X size={15}/></IconButton>
          </div>
          <div className="graph-catalog-panel">
            <div className="graph-catalog-search">
              <label className="canvas-search-field">
                <Search size={14} aria-hidden="true"/>
                <input autoFocus value={query} onChange={event => setQuery(event.target.value)}
                  aria-label={t("modelPicker.searchPlaceholder")} placeholder={t("modelPicker.searchPlaceholder")}/>
                {query && <button type="button" className="canvas-search-clear" aria-label={t("common.clearSearch")}
                  onClick={() => setQuery("")}><X size={12}/></button>}
              </label>
            </div>
            <div className="graph-catalog">{filtered.map(model => {
              const tag = protocolTag(model.protocol);
              const ModelIcon = tag ? modelIcon(model) : undefined;
              return <button type="button" disabled={busy} key={model.id}
                draggable onDragStart={event => event.dataTransfer.setData(modelDragType, model.id)}
                onClick={() => create(recipeSpec(model), centre(), { centered: true })}>
                {ModelIcon && <ModelIcon size={14} className="canvas-catalog-icon" aria-hidden="true"/>}
                <span className="canvas-catalog-title"><strong>{model.title}</strong></span>
                {tag && <span className="canvas-catalog-tag">{tag}</span>}
                <Plus size={15}/>
              </button>;
            })}
              {!filtered.length && <p className="library-empty">{t("board.noMatches")}</p>}
            </div>
          </div>
        </motion.aside>}</AnimatePresence>
        <div className="graph-surface" ref={stageHostRef} onDragOver={event => { if (event.dataTransfer.types.some(type => type === modelDragType || type === mediaDragType || type === "Files")) event.preventDefault(); }} onDrop={dropOnCanvas}>
          <AnimatePresence>{tracing && <motion.div className="graph-navigation" {...enterMotion(reduced)}>
            <IconButton label={t("board.allObjects")} onClick={() => setTrace(undefined)}><ArrowLeft size={15}/></IconButton>
            <span className="graph-trace-title"><GitBranch size={14}/>{nodeTitle(byId.get(trace!)!, catalog.models)}</span>
          </motion.div>}</AnimatePresence>
          <CanvasStage
            ref={stageHandleRef}
            active={active}
            camera={camera}
            scene={scene}
            picked={picked}
            revision={revision}
            busy={busy}
            hand={hand}
            pick={Boolean(pick)}
            snap={snap}
            adjusting={layoutPhase === "adjusting"}
            connecting={connecting}
            freshIds={freshIds}
            renamingNode={renamingNode}
            pendingConnection={pendingConnection}
            canConnectNodes={canConnectNodes}
            onEffect={handleStageEffect}
            onAspectUrl={handleAspectUrl}
            onDurationUrl={handleDurationUrl}
            onErrorUrl={handleErrorUrl}
            onRecoveredUrl={handleRecoveredUrl}
            onAspectNode={recordAspectForNode}
            onErrorNode={handleErrorNode}
            onStopRename={handleStopRename}
            onToggleHistory={handleToggleHistory}
            onOpenLightbox={handleOpenLightbox}
            onOpenContextMenu={handleOpenContextMenu}
            onReplaceMedia={handleReplaceMedia}
            onRetry={handleRetry}
            onCancelRun={handleCancelRun}
            onDisconnectEdge={handleDisconnectEdge}
            onStepHistory={handleStepHistory}
          />
          <div className="graph-navigation-controls">
            <IconButton label={tool === "select" ? t("board.switchToHand") : t("board.switchToSelect")}
              aria-pressed={tool === "hand"} onClick={() => setTool(tool === "select" ? "hand" : "select")}>
              {tool === "select" ? <MousePointer2 size={16}/> : <Hand size={16}/>}
            </IconButton>
            <span className="graph-dock-divider" aria-hidden="true"/>
            <ZoomControl label={t("zoom.viewOptions")} commands={zoomCommands} onZoomTo={percent => view.zoomTo(percent / 100)}
              snap={{ label: t("zoom.snapToObjects"), checked: snap, onCheckedChange: setSnap }}/>
          </div>
        </div>
        <AnimatePresence>{pick && <motion.div {...enterMotion(reduced)} className="graph-reference-picking" role="status">
          <MousePointer2 size={15}/><span>{t("board.selectReferenceBanner")}</span>
          <button type="button" className="button" onClick={() => setPick(undefined)}>{t("common.cancel")}</button>
        </motion.div>}</AnimatePresence>
        <AddNodeMenu menu={choices ? {
          x: choices.x, y: choices.y, title: choices.title, items: choices.items,
          onClose: () => { choices.cancelled?.(); setChoices(undefined); },
        } : menu ? {
          x: menu.x, y: menu.y,
          title: categories.find(item => item.id === menu.category)?.label ?? (menu.connector ? t("board.addNode") : t("board.newNode")),
          items: menuItems, empty: t("board.nothingToAdd"), onClose: () => setMenu(undefined),
        } : undefined}/>

        {/* History strip beside the selected node */}
        <AnimatePresence>{!pick && !connecting && historyTarget && "recipe" in historyTarget && selectedIds.length <= 1 && (
          <NodeSidePanel key={`history-${historyTarget.id}`} nodeId={historyTarget.id} suspended={layoutPhase !== undefined}>
            <NodeHistoryStrip node={historyTarget} catalog={catalog} document={board} entries={(entries[historyTarget.id] ?? emptyHistory).runs}
              files={(entries[historyTarget.id] ?? emptyHistory).files} defaultAspect={aspectOf(historyTarget)}
              revision={revision} busy={busy} refresh={refreshRuns}
              close={() => setHistoryNode(undefined)}
              onRetry={() => void retryNode(historyTarget)}
              onOpenLightbox={key => setLightbox({ nodeId: historyTarget.id, ...(key ? { initialKey: key } : {}) })}/>
          </NodeSidePanel>
        )}</AnimatePresence>

        {/* Composer below the selected recipe node */}
        <AnimatePresence>{!pick && !connecting && object && "recipe" in object && selectedIds.length <= 1 && <Composer key={object.id}
          node={object} catalog={catalog} board={board} revision={revision} refresh={refreshRuns} busy={busy}
          suspended={layoutPhase !== undefined} sidePanelOpen={historyNode === object.id} close={() => setInspecting(undefined)} locate={focus} pick={setPick}/>}</AnimatePresence>

        {replacingMedia && <MediaPicker catalog={catalog} limit={1} disabled={busy} usedMedia={usedMedia}
          confirmLabel={t("node.replaceMedia")} close={() => setReplacingMedia(undefined)}
          onConfirm={async items => {
            const choice = items[0];
            if (!choice) return;
            await session.operate({ kind: "node.set-media", node: replacingMedia, media: choice.reference, expectedRevision: revision });
            setReplacingMedia(undefined);
          }}/>}
      </div>

      <AnimatePresence>{lightboxNode && <MediaLightbox key={lightboxNode.id} node={lightboxNode} catalog={catalog} document={board}
        files={(entries[lightboxNode.id] ?? emptyHistory).files} defaultAspect={aspectOf(lightboxNode)}
        initialKey={lightbox?.initialKey} revision={revision} busy={busy} close={() => setLightbox(undefined)}/>}</AnimatePresence>
      {removing && <RemoveObjectsDialog ids={removing} board={board} catalog={catalog} revision={revision} busy={busy}
        close={() => setRemoving(undefined)} onRemoved={() => { clear(); setRemoving(undefined); }}/>}
    </section>
  </CanvasCameraContext.Provider>;
}
