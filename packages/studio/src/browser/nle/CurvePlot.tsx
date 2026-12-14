import { evaluateShapePreservingCurve, type NleInspectorCurve, type NleInspectorCurveEdit,
  type NleInspectorCurvePlot, type NleInspectorCurvePoint } from "@hypit/nle/surface";
import { readPictureSrgbColor } from "@hypit/picture-program";
import { RotateCcw, Trash2 } from "lucide-react";
import { useLayoutEffect, useRef, useState, type PointerEvent } from "react";
import { useInspectorGestureSubmissions, type InspectorGestureView } from "./inspector-gestures.js";
import { ColorSample } from "./ColorSample.js";
import { IconButton } from "./common.js";
import { useNleT } from "./i18n.js";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";

const clamp = (value: number, min = 0, max = 1) => Math.min(max, Math.max(min, value));
const position = (x: number, y: number) => ({ left: `${x * 100}%`, top: `${(1 - y) * 100}%` });
const hueSwatches = [
  ["inspector.curve.hue.red", "#F04343"],
  ["inspector.curve.hue.yellow", "#EBC623"],
  ["inspector.curve.hue.green", "#4ABE52"],
  ["inspector.curve.hue.cyan", "#39C6C8"],
  ["inspector.curve.hue.blue", "#428CF1"],
  ["inspector.curve.hue.purple", "#905AE4"],
] as const;

export function CurveGrid() {
  return <path className="nle-curve-grid" d="M 0 0 H 1 V 1 H 0 Z M .25 0 V 1 M .5 0 V 1 M .75 0 V 1 M 0 .25 H 1 M 0 .5 H 1 M 0 .75 H 1"/>;
}

function plotY(curve: NleInspectorCurve, y: number): number {
  return clamp(curve.offset === undefined ? y : (1 + y / curve.offset.maximum) / 2);
}

function curvePath(curve: NleInspectorCurve, points = curve.points): string {
  const evaluate = evaluateShapePreservingCurve(points, curve.input === "hue");
  const path = [`M ${points[0]!.x} ${1 - plotY(curve, points[0]!.y)}`];
  for (let i = 1; i < points.length; i++) {
    const from = points[i - 1]!.x;
    const width = points[i]!.x - from;
    for (let sample = 1; sample <= 12; sample++) {
      const x = from + width * sample / 12;
      path.push(`L ${x} ${1 - plotY(curve, evaluate(x))}`);
    }
  }
  return path.join(" ");
}

type PointEdit = Extract<NleInspectorCurveEdit, { kind: "insert" | "move" }>;
function applyCurveEdit(curve: NleInspectorCurve, edit: NleInspectorCurveEdit): NleInspectorCurve["points"] {
  const points = curve.points;
  if (edit.kind === "reset") return curve.initialPoints;
  if (edit.kind === "remove") return points.filter(point => point.id !== edit.point);
  if (edit.kind === "move") {
    if (!points.some(point => point.id === edit.point)) return points;
    const joined = curve.input === "hue" && (edit.x === 0 || edit.x === 1);
    return points.map(point => point.id === edit.point ? { ...point, x: edit.x, y: edit.y }
      : joined && point.x === 1 - edit.x ? { ...point, y: edit.y } : point);
  }
  // An updated projection can arrive before the command receipt. Keep the same point in either case.
  if (points.some(point => point.id === edit.point)) return points;
  const right = points.findIndex(point => point.x > edit.x);
  if (right <= 0) return points;
  return [...points.slice(0, right), { id: edit.point, x: edit.x, y: edit.y }, ...points.slice(right)];
}

export function CurvePlot({ plot, onEdit, onPreview, ...view }: InspectorGestureView & {
  readonly plot: NleInspectorCurvePlot;
  readonly onPreview: (curve: string, edit: NleInspectorCurveEdit | undefined) => void;
  readonly onEdit: (curve: string, edit: NleInspectorCurveEdit) => Promise<number | undefined>;
}) {
  const t = useNleT();
  const [channel, setChannel] = useState(plot.curves[0]!.id);
  const { pending, editable, submit } = useInspectorGestureSubmissions(
    { ...view, disabled: view.disabled || plot.editable !== true },
    ({ curve, edit }: { curve: string; edit: NleInspectorCurveEdit }) => onEdit(curve, edit),
  );
  const curves = plot.curves.map(curve => pending.reduce((current, entry) =>
    entry.curve === curve.id ? { ...current, points: applyCurveEdit(current, entry.edit) } : current, curve));
  const active = curves.find(curve => curve.id === channel) ?? curves[0]!;
  if (plot.display === "stacked") return <div className="nle-inspector-control-stack">
    {curves.map(curve => <section key={curve.id} className="nle-inspector-control-block nle-curve-plot" aria-label={curve.label}>
      <CurveGraph active={curve} overlays={[]} minimumSpacing={plot.minimumSpacing} maximumPoints={plot.maximumPoints}
        editable={editable} editVersion={view.editVersion} onPreview={edit => onPreview(curve.id, edit)} onEdit={edit => submit({ curve: curve.id, edit })}/>
    </section>)}
  </div>;
  return <div className="nle-inspector-control-block nle-curve-plot" data-curve-channel={active.input}>
    <div className="nle-curve-channels" role="group" aria-label={t("inspector.curve.channelsAria")}>
      {plot.curves.map(curve => <button key={curve.id} type="button" className="nle-inspector-swatch"
        data-curve-channel={curve.input} title={t("inspector.curve.channel", { label: curve.label })} aria-label={t("inspector.curve.channel", { label: curve.label })}
        aria-pressed={curve.id === active.id} onClick={() => setChannel(curve.id)}><span/></button>)}
    </div>
    <CurveGraph key={active.id} active={active} overlays={curves.filter(curve => curve.id !== active.id)}
      minimumSpacing={plot.minimumSpacing} maximumPoints={plot.maximumPoints}
      editable={editable} editVersion={view.editVersion} onPreview={edit => onPreview(active.id, edit)} onEdit={edit => submit({ curve: active.id, edit })}/>
  </div>;
}

function CurveGraph({ active, overlays, minimumSpacing, maximumPoints, editable, editVersion, onPreview, onEdit }: {
  readonly active: NleInspectorCurve;
  readonly overlays: readonly NleInspectorCurve[];
  readonly minimumSpacing: number;
  readonly maximumPoints: number;
  readonly editable: boolean;
  readonly editVersion: number;
  readonly onPreview: (edit: NleInspectorCurveEdit | undefined) => void;
  readonly onEdit: (edit: NleInspectorCurveEdit) => void;
}) {
  const t = useNleT();
  const [selection, setSelection] = useState<string>();
  const [sample, setSample] = useState<number | "achromatic">();
  const [draft, setDraft] = useState<PointEdit>();
  const area = useRef<HTMLDivElement>(null);
  const cancelGesture = useRef<(() => void) | undefined>(undefined);
  const { points } = active;
  const sampleX = typeof sample === "number" ? sample : undefined;
  const lowY = active.offset === undefined ? 0 : -active.offset.maximum;
  const highY = active.offset?.maximum ?? 1;
  useLayoutEffect(() => () => cancelGesture.current?.(), [editVersion, editable]);

  const preview = (edit: PointEdit | undefined) => { setDraft(edit); onPreview(edit); };
  const displayed = draft === undefined ? points : applyCurveEdit(active, draft);
  const selected = points.find(point => point.id === selection);
  const canRemove = editable && selected !== undefined && selected.x > 0 && selected.x < 1;
  const canReset = points.length !== active.initialPoints.length || points.some((point, index) =>
    point.x !== active.initialPoints[index]!.x || point.y !== active.initialPoints[index]!.y);
  const pointAtSample = (x: number) => points.find(point => Math.abs(point.x - x) < minimumSpacing);
  const marker = sampleX === undefined || pointAtSample(sampleX) !== undefined ? undefined
    : { x: sampleX, y: clamp(evaluateShapePreservingCurve(points, active.input === "hue")(sampleX), lowY, highY) };
  const sampleColor = (color: string) => {
    const x = readPictureSrgbColor(color)[active.input];
    setSample(x ?? "achromatic");
    const point = x === undefined ? undefined : pointAtSample(x);
    setSelection(point?.id);
  };

  const start = (event: PointerEvent, point?: NleInspectorCurvePoint, location?: { x: number; y: number }) => {
    if (!editable || !event.isPrimary || event.button !== 0 || cancelGesture.current || area.current === null) return;
    const surface = area.current;
    const bounds = surface.getBoundingClientRect();
    if (bounds.width <= 0 || bounds.height <= 0) return;
    event.stopPropagation();
    if (point !== undefined) setSelection(point.id);

    const originX = event.clientX, originY = event.clientY;
    const initial = point ?? location ?? {
      x: clamp((originX - bounds.left) / bounds.width),
      y: lowY + (highY - lowY) * clamp(1 - (originY - bounds.top) / bounds.height),
    };
    const index = point === undefined ? -1 : points.findIndex(candidate => candidate.id === point.id);
    const endpoint = index === 0 || index === points.length - 1;
    const right = index >= 0 ? index + 1 : points.findIndex(candidate => candidate.x > Math.min(initial.x, 1 - minimumSpacing));
    const left = index >= 0 ? index - 1 : right - 1;
    const min = endpoint ? initial.x : points[left]!.x + minimumSpacing;
    const max = endpoint ? initial.x : points[right]!.x - minimumSpacing;
    if ((point === undefined && points.length >= maximumPoints) || min > max + 1e-12) return;
    event.preventDefault();
    blurPointerEditFocus(surface);
    const id = point?.id ?? crypto.randomUUID();
    const makeEdit = (next: globalThis.PointerEvent): PointEdit => {
      const x = clamp(initial.x + (next.clientX - originX) / bounds.width, min, Math.max(min, max));
      const y = clamp(initial.y - (next.clientY - originY) / bounds.height * (highY - lowY), lowY, highY);
      return { kind: point === undefined ? "insert" : "move", point: id, x, y };
    };
    const changedPosition = (next: globalThis.PointerEvent) => Math.hypot(next.clientX - originX, next.clientY - originY) >= 2;
    const creating = point === undefined && location === undefined;
    if (creating) preview(makeEdit(event.nativeEvent));
    cancelGesture.current = trackPointerGesture(surface, event.pointerId, {
      move: next => {
        preview(creating || changedPosition(next) ? makeEdit(next) : undefined);
      },
      release: next => {
        cancelGesture.current = undefined;
        if (!creating && !changedPosition(next)) {
          preview(undefined);
          return;
        }
        const edit = makeEdit(next);
        if (point !== undefined && edit.x === point.x && edit.y === point.y) {
          preview(undefined);
          return;
        }
        setDraft(undefined);
        setSelection(edit.point);
        setSample(undefined);
        onEdit(edit);
      },
      cancel: () => { cancelGesture.current = undefined; preview(undefined); },
    });
  };

  return <>
    {active.offset !== undefined && <h4 className="nle-inspector-control-title">{active.label}</h4>}
    <div className="nle-inspector-control-actions">
      <ColorSample label={t("inspector.curve.sampleTitle", { label: active.label })} confirmLabel={t("inspector.curve.sampleConfirm")} disabled={!editable}
        onSample={sampleColor}/>
      <IconButton label={t("inspector.curve.deletePoint")} disabled={!canRemove} onClick={() => {
        if (selected === undefined) return;
        setSelection(undefined);
        onEdit({ kind: "remove", point: selected.id });
      }}><Trash2 size={14}/></IconButton>
      <IconButton label={t("inspector.curve.reset", { label: active.label })} disabled={!editable || !canReset}
        onClick={() => { setSelection(undefined); setSample(undefined); onEdit({ kind: "reset" }); }}><RotateCcw size={14}/></IconButton>
    </div>
    {active.input === "hue" && <div className="nle-curve-hues" role="group" aria-label={t("inspector.curve.hueLocateAria")}>
      {hueSwatches.map(([colorKey, color]) => {
        const label = t("inspector.curve.locateHue", { color: t(colorKey) });
        return <button key={color} type="button" className="nle-inspector-swatch"
          title={label} aria-label={label} onClick={() => sampleColor(color)}>
          <span style={{ backgroundColor: color }}/>
        </button>;
      })}
    </div>}
    <div className="nle-curve-graph" data-input={active.offset === undefined ? undefined : active.input}>
      <div className="nle-curve-area" ref={area} data-editable={editable} onPointerDown={event => start(event)}>
        <svg className="nle-curve-lines" aria-hidden="true" viewBox="0 0 1 1" preserveAspectRatio="none">
          <CurveGrid/>
          {overlays.map(curve =>
            <path className="nle-curve-overlay" key={curve.id} data-curve-channel={curve.input} d={curvePath(curve)}/>)}
          <path className="nle-curve-active" d={curvePath(active, displayed)}/>
        </svg>
        {overlays.map(curve =>
          <div className="nle-curve-ghost-points" key={curve.id} data-curve-channel={curve.input} aria-hidden="true">
            {curve.points.map(point => <span key={point.id} style={position(point.x, plotY(curve, point.y))}/>)}
          </div>)}
        {sampleX !== undefined && <span className="nle-curve-sample-guide" style={{ left: `${sampleX * 100}%` }} aria-hidden="true"/>}
        {displayed.map((point, index) => <button type="button" className="nle-curve-point" key={point.id} style={position(point.x, plotY(active, point.y))}
          aria-label={t("inspector.curve.pointAria", {
            index: index + 1,
            x: point.x.toFixed(3),
            outputKind: active.offset === undefined ? t("inspector.curve.output") : t("inspector.curve.delta"),
            y: point.y.toFixed(3),
            unit: active.offset?.unit ?? "",
          })}
          aria-pressed={point.id === selected?.id} onPointerDown={event => start(event, point)}
          onClick={() => setSelection(point.id)}/>)}
        {marker !== undefined && <button type="button" className="nle-curve-point nle-curve-sample-point"
          style={position(marker.x, plotY(active, marker.y))}
          title={t("inspector.curve.samplePointTitle")} aria-label={t("inspector.curve.samplePointAria")} onPointerDown={event => start(event, undefined, marker)}/>}
      </div>
    </div>
    {active.offset !== undefined && active.input === "lightness" && <div className="nle-curve-axis">
      <span>{t("inspector.curve.dark")}</span><span>{t("inspector.curve.bright")}</span>
    </div>}
    {sample === "achromatic" && <p className="nle-curve-status" role="status">{t("inspector.curve.achromatic")}</p>}
  </>;
}
