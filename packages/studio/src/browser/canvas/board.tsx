import {
  applyNodeChanges, ReactFlow, ReactFlowProvider, SelectionMode, useNodesInitialized, ViewportPortal,
  type NodeChange, type ReactFlowInstance, type Viewport, type XYPosition,
} from "@xyflow/react";
import { AnimatePresence, motion, useReducedMotion } from "motion/react";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type DragEvent, type MouseEvent as ReactMouseEvent } from "react";
import {
  ArrowLeft, ArrowLeftRight, BringToFront, CircleOff, ClipboardPaste, Copy, Expand, GitBranch, Hand, History, Images, Maximize, MousePointer2, Pencil, Plus, Search, SendToBack, Trash2, Unlink, Upload, X,
} from "lucide-react";
import type { CanvasCommand, CanvasDocument, CanvasNode, CanvasPlacement, CanvasValue } from "@hypit/canvas";
import type { CanvasStudioObservation } from "@hypit/canvas/session/protocol";
import { ArrivalLayer, announceArrival } from "./ArrivalLayer.js";
import { ConnectionPreview, ConnectionPreviewContext, PendingConnection, ReferenceEdge, type ReferenceCanvasEdge } from "./CanvasEdges.js";
import { AddNodeMenu, CanvasDots, CanvasZoom, SnapGuides, type AddNodeItem } from "./CanvasOverlays.js";
import { Composer, referenceCommands, type PickTarget } from "./Composer.js";
import { mediaUsedOnCanvas } from "./libraryMedia.js";
import { MediaPicker, type MediaChoice } from "./MediaPicker.js";
import { NodeSidePanel } from "./NodePanel.js";
import { ConnectorMenuContext, ObjectNode, type ObjectCanvasNode } from "./ObjectNode.js";
import { activePhases, emptyHistory, MediaLightbox, NodeHistoryStrip, useRunEntries } from "./RunHistory.js";
import { RemoveObjectsDialog } from "./RemoveObjectsDialog.js";
import { ZoomControl, type ZoomCommand } from "./ZoomControl.js";
import { ReceivingMotion, confirmConnection, rejectConnection, settleSurface } from "./connectionMotion.js";
import type { ConnectorSide } from "./connectorGlyph.js";
import { enterMotion, popupMotion } from "./motion.js";
import { cardSize, pasteOffset, placeAround, placeFrom, placeLeftOf, placeRightOf, placeRightward, type Box as Area } from "./placement.js";
import { cardIcon, categories, fieldLabel, mediaName, modelCategory, type Category } from "./presentation.js";
import { cancel, commit, currentSelection, editHistory, importMedia, invoke, notify, observe, quote, refresh, report, requestedTarget, selectionIs, type Recipe } from "./session.js";
import { resolveSnap, type SnapGuide, type SnapState } from "./snapping.js";
import { IconButton, t } from "./ui.js";
import { maxZoom, minZoom, viewportCommands, zoomAround, zoomStep, type Rect } from "./viewport.js";
import {
  activeFields, audioCardSize, connect, disconnect, nodeAudioCaption, nodeMediaMissing, nodeMediaSpec, nodeSize, nodeSpecHint, nodeTitle,
  outputsFor, resourceField, supplies, wires, type Catalog, type Wire,
} from "./wiring.js";
import "@xyflow/react/dist/style.css";
import "./canvas.css";

type FlowNode = ObjectCanvasNode;
type BoardProps = {
  board: CanvasDocument;
  revision: string;
  catalog: Catalog;
  busy: boolean;
  active?: boolean;
};

const nodeTypes = { object: ObjectNode };
const edgeTypes = { reference: ReferenceEdge };
const multiSelection = ["Meta", "Control", "Shift"];
const modelDragType = "application/x-hypit-canvas-model";
const mediaDragType = "application/x-hypit-canvas-media";

type BoardView = { viewport?: Viewport | undefined; snap?: boolean };
type Anchor = { id: string; side: ConnectorSide };
type CreationMenu = { category?: Category; x: number; y: number; at: XYPosition; connector?: Anchor; start?: XYPosition; centred?: boolean };
type ChoiceMenu = { x: number; y: number; title: string; items: AddNodeItem[]; cancelled?: (() => void) | undefined };
type LayoutGesture = {
  revision: string;
  positions: Map<string, XYPosition>;
};

const storageKey = (canvas: string) => "hypit:canvas:" + canvas;
function readView(canvas: string): BoardView {
  try { return JSON.parse(localStorage.getItem(storageKey(canvas)) ?? "{}") as BoardView; }
  catch { return {}; }
}
function persist(canvas: string, view: BoardView) {
  try { localStorage.setItem(storageKey(canvas), JSON.stringify(view)); } catch {}
}

const wireId = (wire: Wire) => JSON.stringify([wire.source.node, wire.source.output, wire.target, wire.input, wire.index]);
const newId = () => "card-" + crypto.randomUUID();
const rounded = ({ x, y }: XYPosition) => ({ x: Math.round(x * 100) / 100, y: Math.round(y * 100) / 100 });
const boxOf = (node: FlowNode) => ({ id: node.id, ...node.position, width: node.measured?.width ?? node.width ?? cardSize.width,
  height: node.measured?.height ?? node.height ?? cardSize.height });
function bounds(boxes: Area[]): Area | undefined {
  if (!boxes.length) return;
  const x = Math.min(...boxes.map(box => box.x)), y = Math.min(...boxes.map(box => box.y));
  return { x, y, width: Math.max(...boxes.map(box => box.x + box.width)) - x, height: Math.max(...boxes.map(box => box.y + box.height)) - y };
}

function modelFor(node: Recipe, catalog: Catalog) { return catalog.models.find(model => model.id === node.recipe.model); }
function inputsFor(node: CanvasNode, catalog: Catalog) {
  const model = "recipe" in node ? modelFor(node, catalog) : undefined;
  return model && "recipe" in node ? activeFields(node, model).filter(resourceField) : [];
}
function linksFor(board: CanvasDocument, catalog: Catalog, source: CanvasNode, target: CanvasNode) {
  return outputsFor(source).flatMap(output => inputsFor(target, catalog).flatMap(field => {
    const command = connect(board, catalog, { source: source.id, sourceHandle: output, target: target.id, targetHandle: field.name });
    return command === undefined ? [] : [{ label: fieldLabel(field.name), detail: fieldLabel(output), command }];
  }));
}

function upstream(root: string, links: Wire[]) {
  const nodes = new Set([root]), edges = new Set<string>(), queue = [root];
  for (const target of queue) for (const wire of links) {
    if (wire.target !== target) continue;
    edges.add(wireId(wire));
    if (nodes.has(wire.source.node)) continue;
    nodes.add(wire.source.node); queue.push(wire.source.node);
  }
  return { nodes, edges };
}

function aspectIdentity(node: CanvasNode, board: CanvasDocument) {
  if (!("recipe" in node)) return `media:${node.media.path}`;
  const selected = currentSelection(board.results[node.id]?.current);
  return selected ? `res:${selected.address.environment}/${selected.address.invocation}/${selected.output}/${selected.resource}` : undefined;
}

export function CanvasBoard(props: BoardProps) {
  return <ReactFlowProvider><Canvas {...props}/></ReactFlowProvider>;
}

function Canvas({ board, catalog, revision, busy, active = true }: BoardProps) {
  const reduced = useReducedMotion();
  const activeRef = useRef(active);
  activeRef.current = active;
  const [initial] = useState(() => readView(board.id));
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
  const [guides, setGuides] = useState<SnapGuide[]>([]);
  const [nodes, setNodes] = useState<FlowNode[]>([]);
  const [flowReady, setFlowReady] = useState(false);
  const [isFramed, setIsFramed] = useState(() => Boolean(initial.viewport) || board.nodes.length === 0);
  const [locating, setLocating] = useState<{ ids: string[]; fresh?: boolean; origin?: Rect | undefined; first?: boolean }>();
  const flow = useRef<ReactFlowInstance<FlowNode, ReferenceCanvasEdge> | null>(null);
  const stage = useRef<HTMLDivElement>(null);
  const section = useRef<HTMLElement>(null);
  const viewport = useRef(initial.viewport);
  const saveViewport = useRef(0);
  const layoutGesture = useRef<LayoutGesture | undefined>(undefined);
  const pendingLayouts = useRef<Map<string, { token: number; patch: Partial<CanvasPlacement> }>>(new Map());
  const pendingLayoutSeq = useRef(0);
  const [pendingLayoutTick, setPendingLayoutTick] = useState(0);
  const freshTimer = useRef(0);
  const snapState = useRef<SnapState>({});
  const bypassSnap = useRef(false);
  const connection = useRef<{ anchor: Anchor; point: XYPosition; start: XYPosition; revision: string } | undefined>(undefined);
  const receiving = useRef(new ReceivingMotion());
  const clipboard = useRef<{ nodes: CanvasNode[]; layouts: CanvasDocument["layout"] } | undefined>(undefined);
  const framed = useRef(Boolean(initial.viewport) || board.nodes.length === 0);
  const view = useMemo(() => viewportCommands(() => flow.current, () => stage.current), []);
  const initialized = useNodesInitialized();
  const links = useMemo(() => wires(board), [board]);
  const usedMedia = useMemo(() => mediaUsedOnCanvas(board), [board]);
  const tracing = trace && board.nodes.some(node => node.id === trace) ? upstream(trace, links) : undefined;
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
  const { entries, refresh: refreshRuns } = useRunEntries(board, inspecting ?? historyNode ?? lightbox?.nodeId);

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
    void observe({ kind: "connection-models", node: anchor.id, side: anchor.side }).then(value => {
      if (live && value.kind === "connection-models") setConnectionCatalog({ key: catalogKey, models: value.models });
    }).catch(error => {
      if (live) { setConnectionCatalog({ key: catalogKey, models: [] }); report(error); }
    });
    return () => { live = false; };
  }, [catalogKey]);

  function storeView(nextViewport = viewport.current) {
    persist(board.id, { viewport: nextViewport, snap });
  }
  useEffect(() => {
    storeView();
    const flush = () => { window.clearTimeout(saveViewport.current); storeView(flow.current?.getViewport() ?? viewport.current); };
    window.addEventListener("pagehide", flush);
    return () => { window.clearTimeout(saveViewport.current); window.removeEventListener("pagehide", flush); };
  }, [board.id, snap]);

  function mayPick(node: CanvasNode) {
    if (!pick || node.id === pick.node) return false;
    const target = pickTarget(pick);
    return target !== undefined && outputsFor(node).some(output => supplies(node, output, target.field, catalog));
  }

  function pickTarget(pick: PickTarget) {
    const node = byId.get(pick.node);
    if (!node || !("recipe" in node)) return undefined;
    const field = inputsFor(node, catalog).find(field => field.name === pick.field);
    return field && { node, field };
  }

  /** Retry through the node's chosen target, or the Host default: the Environment and Endpoint of its latest run. */
  async function retryNode(node: Recipe) {
    if (busy) return;
    try {
      const receipt = await quote({ node: node.id, ...requestedTarget(node.id) });
      if (receipt.needs.length > 0 || receipt.target === undefined) {
        focus(node.id);
        notify(receipt.needs[0]?.message ?? t("Complete required inputs before retrying.", "请先补全必填输入后再重试。"), true);
        return;
      }
      const result = await invoke({ node: node.id, environment: receipt.target.environment,
        endpoint: receipt.target.endpoint, expectedRevision: receipt.revision });
      if (result.admission !== "accepted") notify("issue" in result ? result.issue : fieldLabel(result.admission), true);
      refreshRuns();
    } catch (error) { report(error); }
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
    const commands: CanvasCommand[] = valid.map(node => ({ kind: "node.remove", node }));
    void commit(commands, revision).then(() => {
      clear();
      notify(valid.length === 1 ? t("Node deleted. Undo with Ctrl/Cmd+Z", "已删除节点，可按 ⌘Z 撤销")
        : t(`Deleted ${valid.length} nodes. Undo with Ctrl/Cmd+Z`, `已删除 ${valid.length} 个节点，可按 ⌘Z 撤销`));
    }).catch(() => {});
  }

  function disconnectWire(targetWire: Wire) {
    const command = disconnect(board, targetWire);
    if (!command || busy) return;
    setWire(undefined);
    void commit([command], revision).catch(() => {});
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
        title: t(`${picked.length} selected`, `已选中 ${picked.length} 个节点`),
        items: [
          { key: "copy", label: t("Copy", "复制"), shortcut: modifier + " C", icon: Copy, run: () => { copy(picked); setChoices(undefined); } },
          { key: "front", label: t("Bring to front", "置于顶层"), shortcut: "]", icon: BringToFront, separatorBefore: true, run: () => { bringToFront(picked); setChoices(undefined); } },
          { key: "back", label: t("Send to back", "置于底层"), shortcut: "[", icon: SendToBack, run: () => { sendToBack(picked); setChoices(undefined); } },
          { key: "delete", label: t("Delete", "删除"), shortcut: "⌫", icon: Trash2, danger: true, separatorBefore: true, run: () => { setChoices(undefined); removeNodes(picked); } },
        ],
      });
      return;
    }
    const isRecipe = "recipe" in node;
    const history = entries[node.id] ?? emptyHistory;
    const hasPreview = !isRecipe || history.files.length > 0 || currentSelection(board.results[node.id]?.current) !== undefined;
    const layout = board.layout[node.id];
    const hasManualSize = layout?.width !== undefined || layout?.height !== undefined;
    const items: AddNodeItem[] = [
      ...(hasPreview ? [{ key: "preview", label: t("Preview", "大图预览"), icon: Expand, run: () => { setChoices(undefined); setLightbox({ nodeId: node.id }); } }] : []),
      ...(!isRecipe ? [{ key: "replace-media", label: t("Replace media", "替换素材"), icon: ArrowLeftRight, run: () => {
        setChoices(undefined); setReplacingMedia(node.id);
      } }] : []),
      ...(isRecipe ? [{ key: "history", label: t("Generation history", "生成历史"), icon: History, run: () => {
        setChoices(undefined); setPicked([node.id]); bringToFront([node.id]); setWire(undefined); setHistoryNode(node.id);
      } }] : []),
      ...(isRecipe && currentSelection(board.results[node.id]?.current) !== undefined ? [{ key: "clear-result", label: t("Clear selected output", "清空当前选用"), icon: CircleOff, run: () => {
        setChoices(undefined);
        void commit([{ kind: "result.clear", node: node.id }], revision).catch(() => {});
      } }] : []),
      { key: "rename", label: t("Rename", "重命名"), icon: Pencil, run: () => {
        setChoices(undefined); setPicked([node.id]); bringToFront([node.id]); setWire(undefined); setRenamingNode(node.id);
      } },
      { key: "copy", label: t("Copy", "复制"), shortcut: modifier + " C", icon: Copy, run: () => { copy([node.id]); setChoices(undefined); } },
      { key: "trace", label: t("Trace upstream", "上游溯源"), icon: GitBranch, separatorBefore: true, run: () => { setChoices(undefined); traceInputs(node.id); } },
      { key: "front", label: t("Bring to front", "置于顶层"), shortcut: "]", icon: BringToFront, separatorBefore: true, run: () => { bringToFront([node.id]); setChoices(undefined); } },
      { key: "back", label: t("Send to back", "置于底层"), shortcut: "[", icon: SendToBack, run: () => { sendToBack([node.id]); setChoices(undefined); } },
      ...(hasManualSize ? [{ key: "reset-size", label: t("Reset default size", "重置默认大小"), icon: Maximize, run: () => {
        setChoices(undefined);
        void commit([{ kind: "node.resize", node: node.id }], revision).catch(() => {});
      } }] : []),
      { key: "delete", label: t("Delete", "删除"), shortcut: "⌫", icon: Trash2, danger: true, separatorBefore: true, run: () => {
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
        ...(sourceNode ? [{ key: "source", label: t("Locate upstream", "定位上游") + " / " + nodeTitle(sourceNode, catalog.models), icon: GitBranch,
          run: () => { setChoices(undefined); focus(sourceNode.id); } }] : []),
        ...(targetNode ? [{ key: "target", label: t("Locate downstream", "定位下游") + " / " + nodeTitle(targetNode, catalog.models), icon: GitBranch,
          run: () => { setChoices(undefined); focus(targetNode.id); } }] : []),
        { key: "disconnect", label: t("Disconnect", "断开连线"), shortcut: "⌫", icon: Unlink, danger: true, separatorBefore: true,
          run: () => { setChoices(undefined); disconnectWire(targetWire); } },
      ],
    });
  }

  useLayoutEffect(() => {
    const gesture = layoutGesture.current;
    if (gesture) return;
    const cards = board.nodes.map<ObjectCanvasNode>(node => {
      const saved = board.layout[node.id]!;
      const pendingPatch = pendingLayouts.current.get(node.id)?.patch;
      const position = pendingPatch ? { ...saved, ...pendingPatch } : saved;
      const aspectKey = aspectIdentity(node, board);
      const size = nodeSize(node, catalog, aspectKey ? aspects[aspectKey] : undefined, board);
      const isAudio = "recipe" in node
        ? node.media === "audio"
        : size.width === audioCardSize.width && size.height === audioCardSize.height;
      const idealAspect = size.width / size.height;
      const width = isAudio ? audioCardSize.width
        : position.width !== undefined ? Math.max(160, Math.round(position.width)) : size.width;
      const height = isAudio ? audioCardSize.height
        : position.width !== undefined ? Math.max(96, Math.round(width / idealAspect)) : size.height;
      const history = entries[node.id] ?? emptyHistory;
      const current = board.results[node.id]?.current;
      const run = current?.kind === "invocation" ? history.runs.find(item => item.address.environment === current.address.environment
        && item.address.invocation === current.address.invocation) : undefined;
      const selection = currentSelection(current);
      const backgroundRunning = current?.kind !== "invocation" && history.runs.some(item => activePhases.has(item.phase));
      return {
        id: node.id, type: "object", position: { x: position.x, y: position.y }, selected: picked.includes(node.id),
        width, height, zIndex: zIndexMap.get(node.id) ?? 1,
        ariaLabel: nodeTitle(node, catalog.models),
        className: [trace === node.id ? "graph-trace-terminal" : tracing?.nodes.has(node.id) ? "graph-trace-member" : tracing ? "graph-trace-ghost" : "",
          pick ? mayPick(node) ? "graph-pick-eligible" : "graph-pick-ineligible" : ""].join(" "),
        data: {
          node, catalog, run, runsCount: history.runs.length, backgroundRunning, files: history.files, selection,
          specHint: nodeSpecHint(node, catalog),
          mediaSpec: nodeMediaSpec(node, catalog),
          audioCaption: nodeAudioCaption(node, catalog),
          mediaMissing: nodeMediaMissing(node, catalog),
          awaiting: current?.kind === "invocation" && (!run || run.phase === "complete"),
          singleSelected: picked.length === 1 && picked[0] === node.id && !pick,
          historyOpen: historyNode === node.id,
          fresh: freshIds.has(node.id),
          renaming: renamingNode === node.id,
          revision, busy,
          accepts: inputsFor(node, catalog).length > 0,
          supplies: outputsFor(node).length > 0,
          onAspect: ratio => {
            if (!aspectKey || !Number.isFinite(ratio) || ratio <= 0) return;
            setAspects(previous => Math.abs((previous[aspectKey] ?? 0) - ratio) < 0.01 ? previous : { ...previous, [aspectKey]: ratio });
          },
          onPress: () => {
            if (hand || pick) return;
            if (picked.length > 1 && picked.includes(node.id)) bringToFront(picked);
            else bringToFront([node.id]);
          },
          onStartRename: () => { setPicked([node.id]); bringToFront([node.id]); setWire(undefined); setRenamingNode(node.id); },
          onStopRename: () => setRenamingNode(currentId => currentId === node.id ? undefined : currentId),
          onToggleHistory: () => {
            setWire(undefined);
            setPicked([node.id]);
            bringToFront([node.id]);
            setHistoryNode(currentId => currentId === node.id ? undefined : node.id);
          },
          onOpenLightbox: () => setLightbox({ nodeId: node.id }),
          onOpenContextMenu: (x, y) => openNodeMenu(node, x, y),
          ...(!("recipe" in node) ? { onReplaceMedia: () => setReplacingMedia(node.id) } : {}),
          ...("recipe" in node ? { onRetry: () => void retryNode(node) } : {}),
          ...(run !== undefined && activePhases.has(run.phase) ? { onCancelRun: () => void cancel(node.id, run.address).then(refreshRuns).catch(report) } : {}),
          resizeStart: beginLayout,
          resizeFinish: ({ width: nextWidth }) => finishLayout(nextWidth === undefined
            ? [] : [{
              kind: "node.resize",
              node: node.id,
              width: Math.max(160, Math.round(nextWidth)),
              height: Math.max(96, Math.round(Math.max(160, nextWidth) / idealAspect)),
            }]),
        },
      };
    });
    setNodes(current => {
      const previous = new Map(current.map(card => [card.id, card]));
      return cards.map(card => {
        const rendered = previous.get(card.id);
        if (rendered?.measured && rendered.width === card.width && rendered.height === card.height) {
          return { ...card, measured: rendered.measured };
        }
        return card;
      });
    });
  }, [board, catalog, revision, busy, trace, pick, entries, picked, layoutPhase, historyNode, renamingNode, aspects, zIndexMap, freshIds, pendingLayoutTick]);

  const hasFocus = picked.length > 0 || wire !== undefined;
  // Several wires can join the same pair of cards; each takes its own lane so they stay apart and clickable.
  const lanes = new Map<string, number>();
  for (const link of links) {
    const pair = `${link.source.node}→${link.target}`;
    lanes.set(pair, (lanes.get(pair) ?? 0) + 1);
  }
  const laneOf = new Map<string, number>();
  const edges: ReferenceCanvasEdge[] = links.map(link => {
    const id = wireId(link);
    const pair = `${link.source.node}→${link.target}`;
    const lane = laneOf.get(pair) ?? 0;
    laneOf.set(pair, lane + 1);
    const lanesIn = lanes.get(pair) ?? 1;
    const endpointActive = picked.includes(link.source.node) || picked.includes(link.target) || Boolean(tracing?.edges.has(id));
    const isSelected = wire === id;
    return {
      id, source: link.source.node, target: link.target, type: "reference", selected: isSelected,
      sourceHandle: "out", targetHandle: "in",
      ariaLabel: fieldLabel(link.source.output) + " → " + fieldLabel(link.input),
      data: {
        endpointActive,
        dimmed: hasFocus && !endpointActive && !isSelected,
        ...(lanesIn > 1 ? { lane, lanes: lanesIn } : {}),
        disconnect: () => disconnectWire(link),
      },
      className: tracing ? tracing.edges.has(id) ? "graph-trace-edge" : "graph-trace-ghost" : "",
    };
  });

  useEffect(() => {
    if (!flowReady || !initialized) return;
    if (locating) {
      const single = locating.ids.length === 1 ? byId.get(locating.ids[0]!) : undefined;
      const bottomReserve = single && "recipe" in single ? 220 : 0;
      const move = locating.fresh
        ? view.reveal(locating.ids, locating.origin, locating.first, bottomReserve)
        : view.locate(locating.ids, bottomReserve);
      if (move || view.rect(locating.ids)) {
        setLocating(undefined);
        if (locating.fresh) announceArrival(locating.ids[0]!);
      }
    } else if (!framed.current && nodes.length) {
      framed.current = true;
      view.fit(nodes.map(node => node.id), true);
      setIsFramed(true);
    }
  }, [flowReady, initialized, locating, nodes, view, byId]);

  useEffect(() => {
    const area = stage.current;
    if (!area) return;
    let frame = 0;
    let next: Viewport | undefined;
    const wheel = (event: WheelEvent) => {
      const target = event.target as Element;
      if (!target.closest(".react-flow__renderer")) return;
      const zooming = event.metaKey || event.ctrlKey;
      if (target.closest(".nowheel")) {
        if (zooming) event.preventDefault();
        return;
      }
      event.preventDefault();
      if (connection.current || layoutGesture.current) return;
      const current = next ?? flow.current?.getViewport();
      if (!current) return;
      const surface = area.getBoundingClientRect();
      const dx = event.deltaX * (event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? surface.width : 1);
      const dy = event.deltaY * (event.deltaMode === 1 ? 20 : event.deltaMode === 2 ? surface.height : 1);
      const pinchFactor = Math.exp(-Math.max(-45, Math.min(45, dy)) * 0.0065);
      next = zooming ? zoomAround(current, { x: event.clientX - surface.left, y: event.clientY - surface.top },
        current.zoom * pinchFactor) : event.shiftKey && dx === 0
        ? { ...current, x: current.x - dy } : { ...current, x: current.x - dx, y: current.y - dy };
      if (frame) return;
      frame = requestAnimationFrame(() => {
        frame = 0;
        if (next) void flow.current?.setViewport(next);
        next = undefined;
      });
    };
    area.addEventListener("wheel", wheel, { capture: true, passive: false });
    return () => { area.removeEventListener("wheel", wheel, { capture: true }); cancelAnimationFrame(frame); };
  }, []);
  useEffect(() => () => receiving.current.cancel(), []);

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
    setTrace(id); setLocating({ ids: [id] });
  }
  function clear() { setPicked([]); setInspecting(undefined); setHistoryNode(undefined); setRenamingNode(undefined); setWire(undefined); }

  function positions(changes: NodeChange<FlowNode>[]) {
    const selections = changes.filter(change => change.type === "select");
    if (selections.length && !pick) {
      const current = new Set(picked);
      for (const change of selections) {
        if (!byId.has(change.id)) continue;
        if (change.selected) current.add(change.id); else current.delete(change.id);
      }
      const next = [...current];
      if (next.length !== picked.length || next.some(id => !picked.includes(id))) {
        setPicked(next);
        if (next.length !== 1 || next[0] !== inspecting) setInspecting(undefined);
        if (next.length !== 1 || next[0] !== historyNode) setHistoryNode(undefined);
        if (next.length > 0) setWire(undefined);
      }
    }
    const gesture = layoutGesture.current;
    const moves = changes.flatMap(change => change.type === "position" && change.dragging && change.position ? [change] : []);
    let next = changes;
    if (moves.length) {
      const moving = new Set(moves.map(item => item.id));
      const subjects = moves.flatMap(change => {
        const node = nodes.find(item => item.id === change.id);
        return node ? [{ ...boxOf(node), ...change.position! }] : [];
      });
      const result = snap && !bypassSnap.current ? resolveSnap(subjects,
        nodes.filter(node => !moving.has(node.id)).map(boxOf),
        flow.current?.getViewport().zoom ?? 1, snapState.current) : undefined;
      snapState.current = result?.state ?? {}; setGuides(result?.guides ?? []);
      next = changes.map(change => {
        if (change.type !== "position" || !change.position || !moving.has(change.id)) return change;
        const position = { x: change.position.x + (result?.offset.x ?? 0), y: change.position.y + (result?.offset.y ?? 0) };
        gesture?.positions.set(change.id, position);
        return { ...change, position };
      });
    } else if (gesture?.positions.size) {
      next = changes.map(change => change.type === "position" && change.position && gesture.positions.has(change.id)
        ? { ...change, position: gesture.positions.get(change.id)! } : change);
    }
    setNodes(current => applyNodeChanges(next, current));
  }

  function beginLayout() {
    if (layoutGesture.current) return;
    layoutGesture.current = { revision, positions: new Map() };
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
  function finishLayout(commands: Extract<CanvasCommand, { kind: "node.move" | "node.resize" }>[]) {
    const gesture = layoutGesture.current;
    if (!gesture) return;
    snapState.current = {}; setGuides([]);
    layoutGesture.current = undefined;
    setLayoutPhase(undefined);
    if (!commands.length) return;
    const token = ++pendingLayoutSeq.current;
    for (const command of commands) {
      const prev = pendingLayouts.current.get(command.node)?.patch;
      const patch = command.kind === "node.move"
        ? { ...prev, x: command.x, y: command.y }
        : command.width === undefined ? { ...prev } : { ...prev, width: command.width, height: command.height! };
      pendingLayouts.current.set(command.node, { token, patch });
    }
    setPendingLayoutTick(n => n + 1);
    void commit(commands, undefined, { quiet: true }).catch(() => {}).finally(() => {
      let cleared = false;
      for (const command of commands) {
        if (pendingLayouts.current.get(command.node)?.token === token) {
          pendingLayouts.current.delete(command.node);
          cleared = true;
        }
      }
      if (cleared) setPendingLayoutTick(n => n + 1);
    });
  }
  function finishMove(changed: FlowNode[]) {
    finishLayout(changed.flatMap(node => {
      const old = board.layout[node.id];
      const position = rounded(layoutGesture.current?.positions.get(node.id) ?? node.position);
      return !old || old.x === position.x && old.y === position.y ? [] : [{ kind: "node.move", node: node.id, ...position }];
    }));
  }
  const pointOf = (x: number, y: number) => flow.current?.screenToFlowPosition({ x, y }) ?? { x, y };
  const obstacles = () => nodes.map(boxOf);
  const centre = () => {
    const rectangle = stage.current?.getBoundingClientRect();
    return rectangle ? pointOf(rectangle.left + rectangle.width / 2, rectangle.top + rectangle.height / 2) : { x: 160, y: 160 };
  };
  const selectedIds = picked.filter(id => byId.has(id));

  const recipeNode = (model: Catalog["models"][number], mode?: string): Recipe => ({
    id: newId(), media: model.media, recipe: { model: model.id, inputs: mode === undefined ? {} : { mode: { value: mode } } },
  });
  function candidateMedia() {
    return catalog.media.entries.flatMap(entry => entry.state !== "available" ? [] : [{
      node: { id: newId(), media: entry.reference } satisfies CanvasNode, label: mediaName(entry.reference.path), detail: entry.mediaType,
    }]);
  }
  function create(node: CanvasNode, at: XYPosition, options: { centered?: boolean; anchor?: Anchor; command?: CanvasCommand } = {}) {
    const source = options.anchor && view.rect([options.anchor.id]);
    const before = options.anchor?.side === "target", others = obstacles(), size = nodeSize(node, catalog);
    const placement = options.centered ? placeAround(at, size, others)
      : source && menu?.centred ? before ? placeLeftOf(source, size, others) : placeRightOf(source, size, others)
      : options.anchor?.side === "source" ? placeRightward(at, size, others) : placeFrom({ ...at, ...size }, others, before);
    const origin = view.origin(), first = !board.nodes.length;
    const commands: CanvasCommand[] = [{ kind: "node.add", node, placement: rounded(placement) }];
    if (options.command) commands.push(options.command);
    setMenu(undefined); setChoices(undefined);
    void commit(commands, revision).then(() => {
      setRail(undefined); setTrace(undefined); setPicked([node.id]); bringToFront([node.id]); markFresh([node.id]);
      setInspecting("recipe" in node ? node.id : undefined); setHistoryNode(undefined);
      setLocating({ ids: [node.id], fresh: true, origin, first });
    }).catch(() => {});
  }

  function chooseOnCanvas(node: CanvasNode) {
    if (!pick || !mayPick(node)) return;
    const target = pickTarget(pick);
    if (!target) return;
    const { node: recipe, field } = target;
    const options = outputsFor(node).filter(output => supplies(node, output, field, catalog));
    const apply = (output: string) => {
      void commit(referenceCommands(recipe, field, { from: { node: node.id, output } }, pick.index), revision)
        .then(() => { setPick(undefined); setChoices(undefined); focus(recipe.id); }).catch(() => {});
    };
    if (options.length === 1) { apply(options[0]!); return; }
    const rect = view.rect([node.id]);
    const anchor = rect && flow.current?.flowToScreenPosition({ x: rect.x + rect.width, y: rect.y });
    setChoices({ x: anchor?.x ?? 100, y: anchor?.y ?? 100, title: t("Choose output", "选择输出"),
      items: options.map(output => ({ key: output, label: fieldLabel(output), icon: GitBranch, run: () => apply(output) })) });
  }

  function connectionOptions(anchor: Anchor, other: CanvasNode, document = board) {
    const start = byId.get(anchor.id);
    if (!start || start.id === other.id) return [];
    return linksFor(document, catalog, anchor.side === "source" ? start : other, anchor.side === "source" ? other : start);
  }
  function cardUnder(x: number, y: number) {
    const surface = document.elementsFromPoint(x, y).map(element => element.closest<HTMLElement>("[data-graph-node]")).find(Boolean);
    const node = surface && byId.get(surface.dataset.graphNode ?? "");
    return node && surface ? { node, surface } : undefined;
  }
  function previewEnd(x: number, y: number) {
    const current = connection.current, screen = flow.current?.flowToScreenPosition({ x, y });
    if (!current || !screen) return { x, y };
    const target = cardUnder(screen.x, screen.y);
    const valid = target && connectionOptions(current.anchor, target.node).length > 0;
    receiving.current.track(target && target.node.id !== current.anchor.id ? target.surface : null, screen.x, screen.y, !!valid);
    if (!valid) return { x, y };
    const rectangle = view.rect([target.node.id]);
    if (!rectangle) return { x, y };
    return { x: x * .62 + (rectangle.x + (current.anchor.side === "source" ? 0 : rectangle.width)) * .38,
      y: y * .62 + (rectangle.y + rectangle.height / 2) * .38 };
  }
  function startConnector(event: MouseEvent | TouchEvent, anchor: Anchor) {
    const point = "touches" in event ? event.touches[0] : event;
    const rectangle = view.rect([anchor.id]);
    if (!point || !rectangle || busy || pick) return;
    connection.current = { anchor, point: { x: point.clientX, y: point.clientY }, revision,
      start: { x: rectangle.x + (anchor.side === "source" ? rectangle.width : 0), y: rectangle.y + rectangle.height / 2 } };
    setConnecting(true);
  }
  function openConnector(id: string, side: ConnectorSide, x: number, y: number) {
    if (busy || pick || hand) return;
    const rectangle = view.rect([id]);
    if (!rectangle) return;
    setMenu({ x, y, at: pointOf(x, y), connector: { id, side }, centred: true,
      start: { x: rectangle.x + (side === "source" ? rectangle.width : 0), y: rectangle.y + rectangle.height / 2 } });
  }
  function endConnector(event: MouseEvent | TouchEvent) {
    const current = connection.current;
    connection.current = undefined;
    setConnecting(false);
    const released = receiving.current.release();
    const point = "changedTouches" in event ? event.changedTouches[0] : event;
    if (!current || !point || Math.hypot(point.clientX - current.point.x, point.clientY - current.point.y) <= 4) {
      if (released) settleSurface(released.surface, released.transform);
      return;
    }
    const x = point.clientX, y = point.clientY;
    const target = cardUnder(x, y);
    if (!target && document.elementFromPoint(x, y)?.classList.contains("react-flow__pane")) {
      setMenu({ x, y, at: pointOf(x, y), connector: current.anchor, start: current.start });
      if (released) settleSurface(released.surface, released.transform);
      return;
    }
    const options = target ? connectionOptions(current.anchor, target.node) : [];
    const apply = (command: CanvasCommand) => {
      setChoices(undefined);
      void commit([command], current.revision).then(() => { if (target) confirmConnection(target.surface, released?.transform); })
        .catch(() => { if (target) rejectConnection(target.surface, released?.transform); });
    };
    if (!options.length) {
      if (target) rejectConnection(target.surface, released?.transform);
      else if (released) settleSurface(released.surface, released.transform);
      return;
    }
    if (options.length === 1) { apply(options[0]!.command); return; }
    setChoices({ x, y, title: t("Connect to", "连接到"),
      items: options.map(({ label, detail, command }, index) => ({ key: String(index), label, detail, icon: GitBranch, run: () => apply(command) })),
      cancelled: released ? () => settleSurface(released.surface, released.transform) : undefined });
  }
  function openPane(event: ReactMouseEvent | MouseEvent) {
    if (busy || pick || hand || !(event.target as Element).classList.contains("react-flow__pane")) return;
    event.preventDefault();
    setChoices(undefined);
    setMenu({ x: event.clientX, y: event.clientY, at: pointOf(event.clientX, event.clientY) });
  }

  const assets = candidateMedia();
  const modelsFor = (category: Category) => catalog.palette.filter(model => model.media === category);
  const creationModels = menu ? catalog.palette.flatMap(model => {
    const anchor = menu.connector;
    if (!anchor) return [{ model, links: [] as AddNodeItem[] }];
    const choices = connectionCatalog?.key === catalogKey
      ? connectionCatalog?.models.find(item => item.model === model.id)?.connections ?? [] : [];
    const links = choices.flatMap(option => {
      const mode = "mode" in option ? option.mode : undefined;
      const node = recipeNode(model, mode);
      const start = byId.get(anchor.id);
      if (!start) return [];
      const [source, target] = anchor.side === "source" ? [start, node] : [node, start];
      const command = connect({ ...board, nodes: [...board.nodes, node] }, catalog,
        { source: source.id, sourceHandle: option.output, target: target.id, targetHandle: option.input });
      return command === undefined ? [] : [{
        key: JSON.stringify([mode, option.input, option.output]),
        label: [mode && fieldLabel(mode), fieldLabel(option.input)].filter(Boolean).join(" / "),
        detail: fieldLabel(option.output), icon: GitBranch,
        run: () => create(node, menu.at, { anchor, command }),
      }];
    });
    return links.length ? [{ model, links }] : [];
  }) : [];

  const modifier = /Mac|iPhone|iPad/u.test(navigator.platform) ? "⌘" : "Ctrl";
  const menuItems: AddNodeItem[] = !menu ? [] : menu.category ? [
    { key: "categories", label: t("Back", "返回"), icon: ArrowLeft, run: () => {
      const { category: _category, ...parent } = menu;
      setMenu(parent);
    } },
    ...creationModels.filter(({ model }) => model.media === menu.category).map(({ model, links }) => ({
      key: model.id, label: model.title, icon: modelCategory(model)!.icon, run: () => {
        if (!menu.connector) create(recipeNode(model), menu.at);
        else if (links.length === 1) links[0]!.run();
        else setChoices({ x: menu.x, y: menu.y, title: t("Choose input", "选择输入"), items: links,
          cancelled: () => setMenu(undefined) });
      },
    })),
  ] : [
    ...categories.map(item => ({
      key: item.id, label: item.label, icon: item.icon, disabled: !creationModels.some(({ model }) => model.media === item.id),
      run: () => setMenu({ ...menu, category: item.id }),
    })),
    ...(!menu.connector ? [
      { key: "media", label: t("Choose from library", "从素材库选择"), icon: Images, separatorBefore: true,
        run: () => { setRail(undefined); setLibrary({ at: menu.at }); setMenu(undefined); } },
      ...(clipboard.current ? [{ key: "paste", label: t("Paste here", "粘贴到此处"), shortcut: modifier + " V", icon: ClipboardPaste,
        run: () => { setMenu(undefined); paste(menu.at); } }] : []),
    ] : assets.flatMap(({ node, label, detail }, index) => {
      const anchor = menu.connector;
      const item = { key: node.media.path, label, detail, icon: cardIcon(node, catalog), separatorBefore: index === 0 };
      if (!anchor) return [{ ...item, run: () => create(node, menu.at) }];
      return connectionOptions(anchor, node, { ...board, nodes: [...board.nodes, node] }).map(({ command, label: input }, position) => ({
        ...item, key: item.key + "/" + position, label: label + " / " + input, run: () => create(node, menu.at, { anchor, command }),
      }));
    })),
  ];

  async function placeMedia(items: MediaChoice[]) {
    const occupied = obstacles(), at = library?.at ?? centre(), origin = view.origin();
    const commands: CanvasCommand[] = [];
    const ids: string[] = [];
    for (const item of items) {
      const existing = board.nodes.find(node => !("recipe" in node) && node.media.path === item.reference.path);
      if (existing) { ids.push(existing.id); continue; }
      const node = { id: newId(), media: item.reference };
      const size = nodeSize(node, catalog);
      const placement = placeAround(at, size, occupied);
      occupied.push({ ...placement, ...size, id: node.id });
      commands.push({ kind: "node.add", node, placement: rounded(placement) });
      ids.push(node.id);
    }
    await commit(commands, revision);
    setPicked(ids); bringToFront(ids); if (commands.length > 0) markFresh(ids); setInspecting(undefined); setTrace(undefined);
    setLocating({ ids, fresh: commands.length > 0, origin, first: !board.nodes.length });
  }

  async function importFiles(files: readonly File[], at?: XYPosition, folder?: string | null) {
    if (!files.length || importing) return;
    setImporting(true);
    const entries = await Promise.allSettled(files.map(file => importMedia(file, folder)));
    try {
      const failures = entries.flatMap(item => item.status === "rejected" ? [String(item.reason)] : []);
      const references = entries.flatMap(item => item.status === "fulfilled" ? [item.value] : []);
      if (at && references.length) {
        const occupied = obstacles();
        const commands: CanvasCommand[] = references.map((media, index) => {
          const node = { id: newId(), media };
          const placement = placeFrom({ ...at, x: at.x + index * 24, y: at.y + index * 24, ...nodeSize(node, catalog) }, occupied);
          occupied.push({ ...placement, id: media.path });
          return { kind: "node.add", node, placement: rounded(placement) };
        });
        await commit(commands);
        const ids = commands.flatMap(command => command.kind === "node.add" ? [command.node.id] : []);
        setPicked(ids); bringToFront(ids); markFresh(ids); setInspecting(undefined); setLocating({ ids, fresh: true, origin: view.origin() });
      }
      await refresh();
      setRail(undefined); if (!at) setLibrary({ panel: true }); setQuery("");
      if (failures.length) notify(failures.join("\n"), true);
    } catch (error) { report(error); }
    finally { setImporting(false); }
  }

  function dropOnCanvas(event: DragEvent<HTMLDivElement>) {
    const model = catalog.palette.find(item => item.id === event.dataTransfer.getData(modelDragType));
    if (model && !busy) {
      event.preventDefault();
      create(recipeNode(model), pointOf(event.clientX, event.clientY));
      return;
    }
    if (event.dataTransfer.files.length && !busy && !importing) {
      event.preventDefault();
      void importFiles(Array.from(event.dataTransfer.files), pointOf(event.clientX, event.clientY));
      return;
    }
    const path = event.dataTransfer.getData(mediaDragType);
    if (!path || busy || !assets.some(asset => asset.node.media.path === path)) return;
    event.preventDefault();
    const existing = board.nodes.find(node => !("recipe" in node) && node.media.path === path);
    const point = pointOf(event.clientX, event.clientY);
    if (existing) void commit([{ kind: "node.move", node: existing.id, ...rounded(point) }], revision).then(() => focus(existing.id)).catch(() => {});
    else create({ id: newId(), media: { path } }, point);
  }

  function copy(ids = selectedIds) {
    if (!ids.length) return;
    clipboard.current = { nodes: board.nodes.filter(node => ids.includes(node.id)), layouts: board.layout };
  }
  function paste(at?: XYPosition) {
    const source = clipboard.current;
    if (!source || busy) return;
    const copies = new Map(source.nodes.map(node => [node.id, newId()]));
    const frame = bounds(source.nodes.map(node => ({ ...nodeSize(node, catalog), ...source.layouts[node.id]! })));
    if (!frame) return;
    const offset = at ? { x: at.x - frame.x, y: at.y - frame.y } : pasteOffset(frame, obstacles());
    const origin = view.origin();
    const commands: CanvasCommand[] = source.nodes.map(node => {
      const id = copies.get(node.id)!;
      const placement = source.layouts[node.id]!;
      const copyNode: CanvasNode = !("recipe" in node) ? { ...node, id } : { ...node, id,
        recipe: { ...node.recipe, inputs: Object.fromEntries(Object.entries(node.recipe.inputs).map(([field, binding]) => {
          const remap = (value: CanvasValue) =>
            "from" in value ? { ...value, from: { ...value.from, node: copies.get(value.from.node) ?? value.from.node } } : value;
          return [field, "items" in binding ? { items: binding.items.map(remap) } : remap(binding)];
        })) } };
      return { kind: "node.add", node: copyNode, placement: { ...placement, ...rounded({ x: placement.x + offset.x, y: placement.y + offset.y }) } };
    });
    void commit(commands, revision).then(() => {
      const ids = [...copies.values()];
      const sole = ids.length === 1 ? source.nodes[0] : undefined;
      setPicked(ids); bringToFront(ids); markFresh(ids);
      setInspecting(sole && "recipe" in sole ? ids[0] : undefined);
      setWire(undefined); setHistoryNode(undefined); setRenamingNode(undefined);
      setLocating({ ids, origin, fresh: true });
    }).catch(() => {});
  }

  const visibleIds = nodes.map(node => node.id);
  const zoomCommands: ZoomCommand[] = [
    { id: "in", label: t("Zoom in", "放大视图"), shortcut: modifier + " +", run: () => view.zoomBy(zoomStep) },
    { id: "out", label: t("Zoom out", "缩小视图"), shortcut: modifier + " -", run: () => view.zoomBy(1 / zoomStep) },
    { id: "fit", label: t("Fit canvas", "适配画布"), shortcut: "⇧ 1", disabled: !visibleIds.length, run: () => view.fit(visibleIds) },
    { id: "selected", label: t("Zoom to selection", "缩放至选中项"), shortcut: "⇧ 2", disabled: !selectedIds.length, run: () => view.fit(selectedIds) },
    ...[50, 100, 200].map(percent => ({ id: String(percent), label: t("Zoom to", "缩放至") + ` ${percent}%`,
      shortcut: percent === 100 ? modifier + " 1" : "", separatorBefore: percent === 50, run: () => view.zoomTo(percent / 100) })),
  ];

  const keyHandler = useRef<(event: KeyboardEvent) => void>(() => {});
  keyHandler.current = (event: KeyboardEvent) => {
    bypassSnap.current = event.altKey;
    if (event.defaultPrevented || (event.target as Element | null)?.closest("input, textarea, [contenteditable], [role=menu], [role=listbox], dialog")) return;
    const meta = event.metaKey || event.ctrlKey, key = event.key.toLowerCase();
    if (event.code === "Space" && !meta && !menu && !choices && !removing && !lightbox
      && !(event.target as Element | null)?.closest("button, a, [role=button]") && !layoutGesture.current && !connection.current) {
      event.preventDefault();
      setSpacePan(true);
      return;
    }
    const run = (id: string) => { const action = zoomCommands.find(command => command.id === id); if (action && !action.disabled) { event.preventDefault(); action.run(); } };
    if (key === "escape") {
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
    if (meta && key === "z") { event.preventDefault(); void editHistory(event.shiftKey ? "redo" : "undo").catch(() => {}); }
    if (meta && key === "y") { event.preventDefault(); void editHistory("redo").catch(() => {}); }
    if (meta && key === "c" && selectedIds.length) { event.preventDefault(); copy(); }
    if (meta && key === "v" && clipboard.current) { event.preventDefault(); paste(); }
    if (meta && key === "a") {
      event.preventDefault();
      setPicked(nodes.map(node => node.id));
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
          const current = currentSelection(board.results[targetNode.id]?.current);
          const activeIndex = current ? files.findIndex(item => selectionIs(current, item.selection)) : -1;
          const delta = event.key === "ArrowLeft" ? -1 : 1;
          const nextIndex = activeIndex < 0 ? 0 : (activeIndex + delta + files.length) % files.length;
          const nextFile = files[nextIndex];
          if (nextFile) void commit([{ kind: "result.select", node: targetNode.id, selection: nextFile.selection }], revision).catch(() => {});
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
      bypassSnap.current = event.altKey;
      if (event.code === "Space") setSpacePan(false);
    };
    const blur = () => { bypassSnap.current = false; setSpacePan(false); };
    const onPaste = (event: ClipboardEvent) => {
      if (!activeRef.current) return;
      pasteHandler.current(event);
    };
    window.addEventListener("keydown", keydown);
    window.addEventListener("keyup", keyup);
    window.addEventListener("blur", blur);
    window.addEventListener("paste", onPaste);
    return () => {
      window.removeEventListener("keydown", keydown);
      window.removeEventListener("keyup", keyup);
      window.removeEventListener("blur", blur);
      window.removeEventListener("paste", onPaste);
    };
  }, []);

  const railTitle = categories.find(item => item.id === rail)?.label;
  const railModels = rail ? modelsFor(rail) : [];
  const filtered = railModels.filter(model => model.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
  const toggleRail = (next: Category) => { setLibrary(undefined); setRail(rail === next ? undefined : next); setQuery(""); };
  const lightboxNode = lightbox ? byId.get(lightbox.nodeId) : undefined;
  const historyTarget = historyNode ? byId.get(historyNode) : undefined;
  const aspectOf = (targetNode?: CanvasNode) => {
    if (!targetNode) return undefined;
    const key = aspectIdentity(targetNode, board);
    const size = nodeSize(targetNode, catalog, key ? aspects[key] : undefined, board);
    return size.width > 0 && size.height > 0 ? size.width / size.height : undefined;
  };

  return <ConnectorMenuContext.Provider value={openConnector}><ConnectionPreviewContext.Provider value={previewEnd}>
    <section ref={section} className={`generation-canvas${isFramed ? " is-framed" : ""}${pick ? " picking-reference" : ""}${connecting ? " is-connecting" : ""}${layoutPhase === "adjusting" ? " is-adjusting-layout" : ""}`}
      aria-label={t("Generation canvas", "生成画布")}>
      <CanvasZoom target={section}/>
      <div className="graph-body">
        <nav className="graph-create-rail" aria-label={t("Create and media", "创建与素材")}>
          {categories.map(item => <button type="button" key={item.id} disabled={busy || !flowReady || modelsFor(item.id).length === 0}
            aria-label={t("Add", "添加") + " " + item.label}
            title={modelsFor(item.id).length ? item.label : t("No model selected in this project", "项目未选用此类模型")}
            aria-pressed={rail === item.id} onClick={() => toggleRail(item.id)}>
            <item.icon size={19}/><span>{item.label}</span>
          </button>)}
          <div className="graph-rail-divider"/>
          <button type="button" aria-label={t("Project media", "项目素材")} aria-pressed={library?.panel === true}
            onClick={() => { setRail(undefined); setLibrary(library?.panel ? undefined : { panel: true }); }}>
            <Images size={19}/><span>{t("Project media", "项目素材")}</span>
          </button>
          <button type="button" aria-label={t("Import", "导入")} disabled={importing || busy} onClick={() => fileInput.current?.click()}>
            <Upload size={19}/><span>{t("Import", "导入")}</span>
          </button>
          <input ref={fileInput} type="file" accept="image/*,video/*,audio/*" multiple hidden onChange={event => {
            const files = Array.from(event.currentTarget.files ?? []);
            event.currentTarget.value = "";
            void importFiles(files);
          }}/>
        </nav>
        {library && !library.panel && <MediaPicker catalog={catalog} disabled={busy} usedMedia={usedMedia}
          confirmLabel={t("Add to canvas", "添加到画布")} close={() => setLibrary(undefined)} onConfirm={placeMedia}/>}
        <AnimatePresence>{library?.panel && <motion.aside key="media" aria-label={t("Project media", "项目素材")}
          className="graph-library graph-media-library nowheel" style={{ transformOrigin: "0% 50%" }} {...popupMotion(reduced, .92)}>
          <MediaPicker panel dragType={mediaDragType} catalog={catalog} disabled={busy || !flowReady} usedMedia={usedMedia}
            onImportFiles={(files, folder) => importFiles(files, undefined, folder)}
            confirmLabel={t("Add to canvas", "添加到画布")} close={() => setLibrary(undefined)} onConfirm={placeMedia}/>
        </motion.aside>}
        {rail && <motion.aside key="models" className="graph-library graph-model-library nowheel" style={{ transformOrigin: "0% 50%" }} {...popupMotion(reduced, .92)}>
          <div className="graph-library-heading">
            <strong>{railTitle}</strong>
            <span className="canvas-media-count">{railModels.length}</span>
            <IconButton label={t("Close", "关闭")} onClick={() => setRail(undefined)}><X size={15}/></IconButton>
          </div>
          <div className="graph-catalog-panel">
            <div className="graph-catalog-search">
              <label className="canvas-search-field">
                <Search size={14} aria-hidden="true"/>
                <input autoFocus value={query} onChange={event => setQuery(event.target.value)}
                  aria-label={t("Search model name", "搜索模型名")} placeholder={t("Search model name", "搜索模型名")}/>
                {query && <button type="button" className="canvas-search-clear" aria-label={t("Clear search", "清空搜索")}
                  onClick={() => setQuery("")}><X size={12}/></button>}
              </label>
            </div>
            <div className="graph-catalog">{filtered.map(model => <button type="button" disabled={busy} key={model.id}
              draggable onDragStart={event => event.dataTransfer.setData(modelDragType, model.id)}
              onClick={() => create(recipeNode(model), centre(), { centered: true })}>
              <span className="canvas-catalog-title"><strong>{model.title}</strong></span><Plus size={15}/>
            </button>)}
              {!filtered.length && <p className="library-empty">{t("No matches", "没有匹配项")}</p>}
            </div>
          </div>
        </motion.aside>}</AnimatePresence>
        <div className="graph-surface" ref={stage} onDragOver={event => { if (event.dataTransfer.types.some(type => type === modelDragType || type === mediaDragType || type === "Files")) event.preventDefault(); }} onDrop={dropOnCanvas}>
          <AnimatePresence>{tracing && <motion.div className="graph-navigation" {...enterMotion(reduced)}>
            <IconButton label={t("All objects", "全部对象")} onClick={() => setTrace(undefined)}><ArrowLeft size={15}/></IconButton>
            <span className="graph-trace-title"><GitBranch size={14}/>{nodeTitle(byId.get(trace!)!, catalog.models)}</span>
          </motion.div>}</AnimatePresence>
          <ReactFlow<FlowNode, ReferenceCanvasEdge>
            className={hand ? "graph-hand-tool" : undefined}
            proOptions={{ hideAttribution: true }}
            nodes={nodes} edges={edges} nodeTypes={nodeTypes} edgeTypes={edgeTypes} connectionLineComponent={ConnectionPreview}
            onInit={value => { flow.current = value; setFlowReady(true); }} defaultViewport={initial.viewport ?? { x: 0, y: 0, zoom: 1 }}
            minZoom={minZoom} maxZoom={maxZoom} zoomOnScroll={false} zoomOnPinch
            zoomOnDoubleClick={false} zoomActivationKeyCode={null} panActivationKeyCode={null} autoPanOnNodeDrag={false}
            autoPanOnConnect={false} autoPanOnNodeFocus={false} elevateNodesOnSelect={false} selectionMode={SelectionMode.Partial}
            selectionKeyCode={hand || pick ? null : "Shift"} panOnDrag={hand ? [0, 1] : [1]} selectionOnDrag={!hand && !pick}
            elementsSelectable={!hand && !pick} multiSelectionKeyCode={multiSelection} deleteKeyCode={null}
            nodesDraggable={!pick && !hand} nodeDragThreshold={4} nodeClickDistance={4} paneClickDistance={4}
            nodesConnectable={!hand && !pick} connectOnClick={false} connectionRadius={0} onNodesChange={positions}
            onNodeDragStart={(_event, _node, dragged) => beginDrag(dragged.map(item => item.id))}
            onNodeDragStop={(_event, _node, changed) => finishMove(changed)}
            onNodeClick={(event, node) => {
              if (hand) return;
              if (pick) { chooseOnCanvas(node.data.node); return; }
              setWire(undefined);
              setTrace(undefined);
              if (!event.metaKey && !event.ctrlKey && !event.shiftKey) {
                setPicked([node.id]);
                bringToFront([node.id]);
                setInspecting("recipe" in node.data.node ? node.id : undefined);
                if (historyNode && historyNode !== node.id) setHistoryNode(undefined);
              }
            }}
            onNodeDoubleClick={(_event, node) => {
              if (pick || hand) return;
              const target = node.data.node;
              const hasMedia = !("recipe" in target) || (entries[target.id]?.files.length ?? 0) > 0
                || currentSelection(board.results[target.id]?.current) !== undefined;
              if (hasMedia) setLightbox({ nodeId: target.id });
            }}
            onNodeContextMenu={(event, node) => {
              event.preventDefault();
              if (!pick && !hand) openNodeMenu(node.data.node, event.clientX, event.clientY);
            }}
            onPaneContextMenu={openPane} onPaneClick={() => { if (!pick && !hand) { setTrace(undefined); clear(); } }}
            onMoveEnd={(_event, next) => {
              viewport.current = next;
              window.clearTimeout(saveViewport.current);
              saveViewport.current = window.setTimeout(() => storeView(), 150);
            }}
            onConnectStart={(event, { nodeId, handleType }) => { if (nodeId && handleType) startConnector(event, { id: nodeId, side: handleType }); }}
            onConnectEnd={endConnector}
            onEdgeClick={(event, edge) => {
              event.stopPropagation();
              if (pick || hand) return;
              setPicked([]); setInspecting(undefined); setHistoryNode(undefined); setWire(edge.id);
            }}
            onEdgeContextMenu={(event, edge) => {
              event.preventDefault();
              if (pick || hand) return;
              const link = links.find(item => wireId(item) === edge.id);
              if (link) { setWire(edge.id); openEdgeMenu(link, event.clientX, event.clientY); }
            }}>
            <CanvasDots/><ArrivalLayer/><SnapGuides guides={guides}/>
            {menu?.start && menu.connector && <ViewportPortal><PendingConnection from={menu.start} to={menu.at} side={menu.connector.side}/></ViewportPortal>}
          </ReactFlow>
          <div className="graph-navigation-controls">
            <IconButton label={tool === "select" ? t("Switch to hand tool", "切换到抓手工具") : t("Switch to select tool", "切换到选择工具")}
              aria-pressed={tool === "hand"} onClick={() => setTool(tool === "select" ? "hand" : "select")}>
              {tool === "select" ? <MousePointer2 size={16}/> : <Hand size={16}/>}
            </IconButton>
            <span className="graph-dock-divider" aria-hidden="true"/>
            <ZoomControl label={t("View options", "视图选项")} commands={zoomCommands} onZoomTo={percent => view.zoomTo(percent / 100)}
              snap={{ label: t("Snap to objects", "吸附到对象"), checked: snap, onCheckedChange: setSnap }}/>
          </div>
        </div>
        <AnimatePresence>{pick && <motion.div {...enterMotion(reduced)} className="graph-reference-picking" role="status">
          <MousePointer2 size={15}/><span>{t("Select a reference on the canvas", "选择画布上的参考素材")}</span>
          <button type="button" className="button" onClick={() => setPick(undefined)}>{t("Cancel", "取消")}</button>
        </motion.div>}</AnimatePresence>
        <AddNodeMenu menu={choices ? {
          x: choices.x, y: choices.y, title: choices.title, items: choices.items,
          onClose: () => { choices.cancelled?.(); setChoices(undefined); },
        } : menu ? {
          x: menu.x, y: menu.y,
          title: categories.find(item => item.id === menu.category)?.label ?? (menu.connector ? t("Add node", "添加节点") : t("New node", "新建节点")),
          items: menuItems, empty: t("Nothing to add", "没有可添加的项"), onClose: () => setMenu(undefined),
        } : undefined}/>

        {/* History strip beside the selected node */}
        <AnimatePresence>{!pick && !connecting && historyTarget && "recipe" in historyTarget && selectedIds.length <= 1 && (
          <NodeSidePanel key={`history-${historyTarget.id}`} nodeId={historyTarget.id} suspended={layoutPhase !== undefined}>
            <NodeHistoryStrip node={historyTarget} document={board} entries={(entries[historyTarget.id] ?? emptyHistory).runs}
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
          confirmLabel={t("Replace media", "替换素材")} close={() => setReplacingMedia(undefined)}
          onConfirm={async items => {
            const choice = items[0];
            if (!choice) return;
            await commit([{ kind: "node.set-media", node: replacingMedia, media: choice.reference }], revision);
            setReplacingMedia(undefined);
          }}/>}
      </div>

      <AnimatePresence>{lightboxNode && <MediaLightbox key={lightboxNode.id} node={lightboxNode} catalog={catalog} document={board}
        files={(entries[lightboxNode.id] ?? emptyHistory).files} defaultAspect={aspectOf(lightboxNode)}
        initialKey={lightbox?.initialKey} revision={revision} busy={busy} close={() => setLightbox(undefined)}/>}</AnimatePresence>
      {removing && <RemoveObjectsDialog ids={removing} board={board} catalog={catalog} revision={revision} busy={busy}
        close={() => setRemoving(undefined)} onRemoved={() => { clear(); setRemoving(undefined); }}/>}
    </section>
  </ConnectionPreviewContext.Provider></ConnectorMenuContext.Provider>;
}
