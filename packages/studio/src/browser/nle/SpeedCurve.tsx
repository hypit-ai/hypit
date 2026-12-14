import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent } from "react";
import { Check, CircleAlert, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { projectNleRate, projectNleTime } from "@hypit/nle";
import {
  addRational, compareExactTemporalValues, exactTemporalRational, exactTemporalZero, multiplyRational,
  rational, subtractExactTemporalValues, subtractRational, type ExactTemporalValue, type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleStudioSpeedAvailability, NleStudioSpeedCurve, NleStudioSpeedEdit, NleStudioSpeedPoint } from "@hypit/nle/session/protocol";
import type { NleInspectorEditValue, NleInspectorSection } from "@hypit/nle/surface";
import { equalSpeed, materializeSpeedCurve, speedPointAt } from "@hypit/nle/session/shared";
import { studioPositionTime } from "@hypit/nle/session/shared";
import { useNleClient } from "./api.js";
import { IconButton } from "./common.js";
import { NumberField, RangeField, Row, Section, SelectField, Toggle } from "./controls.js";
import { CurveGrid } from "./CurvePlot.js";
import { useNleT } from "./i18n.js";
import { decimalParts, inspectorNumberFormat } from "./number-format.js";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";

const normalRate = { numerator: 1, denominator: 1 };
const rateRange = { minimum: 0.01, maximum: 100 };

type SpeedScope = Pick<NleStudioSpeedEdit, "composition" | "expectedProjectRevision" | "item">;
type EditSpeed = (edit: NleStudioSpeedEdit) => void;
type SpeedDraft = { readonly version: string } & (
  | { readonly kind: "rate"; readonly rate: TemporalRate }
  | { readonly kind: "curve"; readonly points: readonly NleStudioSpeedPoint[] }
);

function seconds(value: ExactTemporalValue): number {
  const { numerator, denominator } = exactTemporalRational(value);
  return Number(numerator) / Number(denominator);
}

function anchorKey(value: ExactTemporalValue): string {
  const { numerator, denominator } = exactTemporalRational(value);
  return `${numerator}/${denominator}`;
}

function rateNumber(rate: TemporalRate) {
  return rate.numerator / rate.denominator;
}

function speedRate(value: number, sign = 1): TemporalRate {
  const { digits, scale } = decimalParts(value * sign);
  return projectNleRate(rational(digits * 10n ** BigInt(Math.max(0, -scale)), 10n ** BigInt(Math.max(0, scale))));
}

function samePoints(left: readonly NleStudioSpeedPoint[], right: readonly NleStudioSpeedPoint[]) {
  return left.length === right.length && left.every((point, index) =>
    compareExactTemporalValues(point.source, right[index]!.source) === 0 && equalSpeed(point.rate, right[index]!.rate));
}

function SpeedProposal({ edit, duration, dragging, disabled, onEdit, onCancel }: {
  readonly edit: NleStudioSpeedEdit | undefined;
  readonly duration: number;
  readonly dragging: boolean;
  readonly disabled: boolean;
  readonly onEdit: EditSpeed;
  readonly onCancel: () => void;
}) {
  const t = useNleT();
  const client = useNleClient();
  const [check, setCheck] = useState<{ edit: NleStudioSpeedEdit; result: NleStudioSpeedAvailability }>();
  const checked = !dragging && edit !== undefined && check !== undefined
    && check.edit === edit && check.edit.expectedProjectRevision === edit.expectedProjectRevision
    ? check.result : undefined;
  useEffect(() => {
    if (edit === undefined || dragging || disabled) return;
    let stale = false;
    const timer = setTimeout(() => {
      void client.readTimelineSpeed(edit).then(result => {
        if (!stale) setCheck({ edit, result });
      }, error => {
        if (!stale) setCheck({ edit, result: { available: false, diagnostic: error instanceof Error ? error.message : String(error) } });
      });
    }, 120);
    return () => { stale = true; clearTimeout(timer); };
  }, [client, disabled, dragging, edit]);
  const diagnostic = checked?.available === false ? checked.diagnostic : undefined;
  const shownDuration = checked?.available === true ? seconds(checked.duration) : duration;
  const durationLabel = edit === undefined && !dragging ? t("inspector.speed.currentDuration") : t("inspector.speed.proposedDuration");
  return <div className="nle-speed-proposal">
    <div className="nle-speed-readout">
      <output className="nle-speed-anchor" aria-label={durationLabel} title={durationLabel}>
        {inspectorNumberFormat().display(shownDuration, 3)} s
      </output>
      <span className="nle-speed-diagnostic" role="status">
        {diagnostic !== undefined && <span role="img" aria-label={diagnostic} title={diagnostic}><CircleAlert size={14}/></span>}
      </span>
    </div>
    <div className="nle-inspector-control-actions">
      <IconButton label={t("inspector.speed.apply")} disabled={disabled || edit === undefined || !checked?.available}
        onClick={() => { if (edit !== undefined) onEdit(edit); }}><Check size={15}/></IconButton>
      <IconButton label={t("inspector.speed.cancel")} disabled={disabled || dragging || edit === undefined}
        onClick={onCancel}><X size={15}/></IconButton>
    </div>
  </div>;
}

export function SpeedInspector({
  rate,
  curve,
  canReverse,
  frame,
  editRate,
  scope,
  duration,
  editVersion,
  disabled,
  onEdit,
  timingSection,
  canPosterize = false,
  canReconstruct = false,
  timingDisabled = false,
  onTimingEdit,
}: {
  readonly rate: TemporalRate | undefined;
  readonly curve: NleStudioSpeedCurve | undefined;
  readonly canReverse: boolean;
  readonly frame: number;
  readonly editRate: TemporalRate;
  readonly scope: SpeedScope;
  readonly duration: number;
  readonly editVersion: number;
  readonly disabled: boolean;
  readonly onEdit: EditSpeed;
  readonly timingSection?: NleInspectorSection | undefined;
  readonly canPosterize?: boolean | undefined;
  readonly canReconstruct?: boolean | undefined;
  readonly timingDisabled?: boolean | undefined;
  readonly onTimingEdit?: ((section: string, field: string, value: NleInspectorEditValue) => Promise<void> | undefined) | undefined;
}) {
  const t = useNleT();
  const [draft, setDraft] = useState<SpeedDraft>();
  const [ratePreview, setRatePreview] = useState<{ version: string; rate: number }>();
  const [draggingCurve, setDraggingCurve] = useState(false);
  const { composition, expectedProjectRevision, item } = scope;
  const version = `${editVersion}:${expectedProjectRevision}`;
  const active = draft?.version === version ? draft : undefined;
  const draftRate = active?.kind === "rate" ? active.rate : undefined;
  const draftCurve = active?.kind === "curve" ? active.points : undefined;
  const previewRate = ratePreview?.version === version ? ratePreview.rate : undefined;
  const value = draftRate ?? rate;
  const setDraftRate = (rate: TemporalRate) => setDraft({ version, kind: "rate", rate });
  const setDraftCurve = (points: readonly NleStudioSpeedPoint[] | undefined) =>
    setDraft(points === undefined ? undefined : { version, kind: "curve", points });
  const draftTime = useMemo(() => {
    if (draftCurve === undefined) return undefined;
    try { return materializeSpeedCurve(draftCurve); }
    catch { return undefined; }
  }, [draftCurve]);
  const edit = useMemo((): NleStudioSpeedEdit | undefined => {
    if (rate !== undefined && draftRate !== undefined && !equalSpeed(draftRate, rate)) {
      return { composition, expectedProjectRevision, item, kind: "timeline.retime", rate: draftRate };
    }
    if (curve !== undefined && draftCurve !== undefined && !samePoints(draftCurve, curve.points)) {
      return { composition, expectedProjectRevision, item, kind: "timeline.speed-curve",
        points: draftCurve.map(({ source, rate }) => ({ source, rate })) };
    }
  }, [composition, curve, draftCurve, draftRate, expectedProjectRevision, item, rate]);
  const hasSpeed = rate !== undefined || curve !== undefined;
  const posterizeField = timingSection?.fields.find(field => field.id === "posterize");
  const reconstructionField = timingSection?.fields.find(field => field.id === "reconstruction");
  const showPosterize = posterizeField?.control === "select"
    && (canPosterize || hasSpeed || String(posterizeField.value ?? "") !== "");
  const showReconstruction = reconstructionField?.control === "select"
    && (canReconstruct || String(reconstructionField.value ?? "") !== "");
  if (!hasSpeed && !showPosterize && !showReconstruction) return null;
  const displayRate = previewRate ?? (value === undefined ? undefined : Math.abs(rateNumber(value)));
  const displayDuration = draftTime !== undefined ? seconds(draftTime.duration)
    : displayRate !== undefined && rate !== undefined ? duration * Math.abs(rateNumber(rate)) / displayRate : duration;
  const rateDisabled = disabled || draggingCurve || edit?.kind === "timeline.speed-curve";
  const curveEditor = curve === undefined ? undefined : <SpeedCurve curve={curve} frame={frame} editRate={editRate}
    version={version} disabled={disabled || previewRate !== undefined || edit?.kind === "timeline.retime"}
    draft={draftCurve} draftTime={draftTime} setDraft={setDraftCurve}
    onDragChange={setDraggingCurve}/>;
  const plain = curve?.points.length === 2 && equalSpeed(curve.points[0]!.rate, curve.points[1]!.rate);
  return <Section title={t("inspector.speed.section")}>
    {value !== undefined && <>
      <RangeField key={version} label={t("inspector.speed.rate")} unit="×" value={previewRate ?? Math.abs(rateNumber(value))} range={rateRange}
        step={0.01} slider={{ origin: 1 }} logarithmic disabled={rateDisabled}
        onPreview={speed => setRatePreview(speed === undefined ? undefined : { version, rate: speed })}
        onCommit={speed => {
          setRatePreview(undefined);
          if (speed !== Math.abs(rateNumber(value))) setDraftRate(speedRate(speed, value.numerator < 0 ? -1 : 1));
        }}/>
      {canReverse && <Row label={t("inspector.speed.reverse")}>
        <Toggle label={t("inspector.speed.reverse")} disabled={rateDisabled} checked={value.numerator < 0}
          onChange={reverse => setDraftRate({ numerator: (reverse ? -1 : 1) * Math.abs(value.numerator),
            denominator: value.denominator })}/>
      </Row>}
    </>}
    {curveEditor !== undefined && (rate === undefined ? curveEditor : <Section title={t("inspector.speed.curve")} defaultOpen={!plain} nested>{curveEditor}</Section>)}
    {hasSpeed && <SpeedProposal edit={edit} duration={displayDuration} dragging={draggingCurve || previewRate !== undefined}
      disabled={disabled} onEdit={onEdit} onCancel={() => setDraft(undefined)}/>}
    {showPosterize && timingSection !== undefined && posterizeField.control === "select" && <Row label={posterizeField.label}>
      <SelectField
        label={posterizeField.label}
        value={String(posterizeField.value ?? "")}
        disabled={disabled || timingDisabled || posterizeField.editable !== true}
        options={posterizeField.options ?? []}
        onChange={next => { void onTimingEdit?.(timingSection.id, posterizeField.id, next); }}
      />
    </Row>}
    {showReconstruction && timingSection !== undefined && reconstructionField.control === "select" && <Row label={reconstructionField.label}>
      <SelectField
        label={reconstructionField.label}
        value={String(reconstructionField.value ?? "")}
        disabled={disabled || timingDisabled || reconstructionField.editable !== true}
        options={reconstructionField.options ?? []}
        onChange={next => { void onTimingEdit?.(timingSection.id, reconstructionField.id, next); }}
      />
    </Row>}
  </Section>;
}

function boundSource(source: ExactTemporalValue, left: ExactTemporalValue, right: ExactTemporalValue) {
  const padding = multiplyRational(subtractRational(exactTemporalRational(right), exactTemporalRational(left)), rational(1n, 10_000n));
  const min = projectNleTime(addRational(exactTemporalRational(left), padding));
  const max = projectNleTime(subtractRational(exactTemporalRational(right), padding));
  const bounded = compareExactTemporalValues(source, min) < 0 ? min
    : compareExactTemporalValues(source, max) > 0 ? max : source;
  return compareExactTemporalValues(left, bounded) < 0 && compareExactTemporalValues(bounded, right) < 0 ? bounded : undefined;
}

function graphRate(speed: number) {
  return speedRate(Number(Math.max(rateRange.minimum, Math.min(rateRange.maximum, speed)).toFixed(3)));
}

function SpeedCurve({ curve, frame, editRate, version, disabled, draft, draftTime, setDraft, onDragChange }: {
  readonly curve: NleStudioSpeedCurve;
  readonly frame: number;
  readonly editRate: TemporalRate;
  readonly version: string;
  readonly disabled: boolean;
  readonly draft: readonly NleStudioSpeedPoint[] | undefined;
  readonly draftTime: ReturnType<typeof materializeSpeedCurve> | undefined;
  readonly setDraft: (points: readonly NleStudioSpeedPoint[] | undefined) => void;
  readonly onDragChange: (dragging: boolean) => void;
}) {
  const t = useNleT();
  const [selected, setSelected] = useState(0);
  const [dragMaximum, setDragMaximum] = useState<number>();
  const cancelDrag = useRef<() => void>(undefined);
  const axes = useRef<HTMLDivElement>(null);
  const points = draft ?? curve.points;
  const last = points.length - 1;
  const chosen = Math.min(selected, last);
  const current = points[chosen]!;
  const format = inspectorNumberFormat();
  useLayoutEffect(() => () => cancelDrag.current?.(), [version, disabled]);

  const addition = useMemo(() => {
    if (disabled || !Number.isFinite(frame)) return undefined;
    try {
      if (draft !== undefined && draftTime === undefined) return undefined;
      const projection = draftTime === undefined ? curve
        : { ...curve, points: points.map((point, index) => ({
          ...point, itemTime: index === 0 ? exactTemporalZero() : draftTime.time.pieces[index - 1]!.target.end,
        })) };
      const point = speedPointAt(projection, subtractExactTemporalValues(studioPositionTime(frame, editRate), curve.start));
      return point === undefined || points.some(({ source }) => compareExactTemporalValues(source, point.source) === 0)
        ? undefined : point;
    } catch {
      return undefined;
    }
  }, [curve, disabled, draft, draftTime, editRate, frame, points]);

  const { graph, nodes, maximum } = useMemo(() => {
    const first = points[0]!.source;
    const fromStart = (time: ExactTemporalValue) => {
      const { numerator, denominator } = subtractRational(exactTemporalRational(time), exactTemporalRational(first));
      return Number(numerator) / Number(denominator);
    };
    const span = fromStart(points.at(-1)!.source);
    const speeds = points.map(({ rate }) => rateNumber(rate));
    const maximum = dragMaximum ?? Math.max(2, ...curve.points.map(({ rate }) => rateNumber(rate) * 1.08), ...speeds);
    const y = (speed: number) => 1 - speed / maximum;
    const nodes = points.map((point, index) => ({
      x: fromStart(point.source) / span,
      y: y(speeds[index]!),
    }));
    // With source position on X, squared speed varies linearly inside a ramp.
    const graph = nodes.flatMap((right, index) => {
      if (index === 0) return [`M ${right.x} ${right.y}`];
      const left = nodes[index - 1]!, v0 = speeds[index - 1]!, v1 = speeds[index]!;
      return Array.from({ length: 12 }, (_, step) => {
        const u = (step + 1) / 12;
        return `L ${left.x + (right.x - left.x) * u} ${y(Math.sqrt((1 - u) * v0 * v0 + u * v1 * v1))}`;
      });
    }).join(" ");
    return { graph, nodes, maximum };
  }, [curve.points, dragMaximum, points]);

  function startDrag(event: PointerEvent<HTMLElement>, knot?: number) {
    if (disabled || event.button !== 0 || !event.isPrimary || cancelDrag.current || axes.current === null) return;
    const area = axes.current;
    const { left, top, width, height } = area.getBoundingClientRect();
    if (width <= 0 || height <= 0) return;
    const first = exactTemporalRational(points[0]!.source);
    const span = subtractRational(exactTemporalRational(points[last]!.source), first);
    const sourceDelta = (pixels: number) => {
      const fraction = Math.max(-1, Math.min(1, pixels / width));
      return multiplyRational(span, rational(BigInt(Math.round(fraction * 1_000_000)), 1_000_000n));
    };
    const startX = event.clientX, startY = event.clientY;
    let original = points;
    let index = knot;
    if (index === undefined) {
      const candidate = projectNleTime(addRational(first, sourceDelta(startX - left)));
      index = points.findIndex(point => compareExactTemporalValues(candidate, point.source) < 0);
      if (index <= 0) return;
      const source = boundSource(candidate, points[index - 1]!.source, points[index]!.source);
      if (source === undefined) return;
      const added = { source, rate: graphRate((1 - (startY - top) / height) * maximum) };
      original = [...points.slice(0, index), added, ...points.slice(index)];
    }

    const selectedIndex = index;
    const point = original[selectedIndex]!;
    const origin = exactTemporalRational(point.source);
    const move = (next: globalThis.PointerEvent) => {
      const dx = next.clientX - startX;
      const dy = startY - next.clientY;
      let source = point.source;
      if (selectedIndex > 0 && selectedIndex < original.length - 1 && Math.abs(dx) >= 2) {
        const candidate = projectNleTime(addRational(origin, sourceDelta(dx)));
        source = boundSource(candidate, original[selectedIndex - 1]!.source, original[selectedIndex + 1]!.source) ?? source;
      }
      const rate = Math.abs(dy) < 2 ? point.rate : graphRate(Math.min(maximum, rateNumber(point.rate) + dy / height * maximum));
      const unchanged = compareExactTemporalValues(source, point.source) === 0 && equalSpeed(rate, point.rate);
      if (unchanged) setDraft(knot === undefined ? original : draft);
      else setDraft(original.map((entry, i) => i === selectedIndex ? { source, rate } : entry));
    };
    event.stopPropagation();
    event.preventDefault();
    blurPointerEditFocus(area);
    const firstSelection = chosen;
    const finish = () => {
      cancelDrag.current = undefined;
      setDragMaximum(undefined);
      onDragChange(false);
    };
    cancelDrag.current = trackPointerGesture(area, event.pointerId, {
      move,
      release: next => { move(next); finish(); },
      cancel: () => { setDraft(draft); setSelected(firstSelection); finish(); },
    });
    if (knot === undefined) setDraft(original);
    setSelected(selectedIndex);
    setDragMaximum(maximum);
    onDragChange(true);
  }

  const atNormalSpeed = 1 - 1 / maximum;
  const canReset = last > 1 || points.some(point => !equalSpeed(point.rate, normalRate));
  return <>
    <div className="nle-inspector-control-block nle-curve-plot">
      <div className="nle-inspector-control-actions">
        <IconButton label={t("inspector.speed.addAtPlayhead")} disabled={addition === undefined || dragMaximum !== undefined}
          onClick={() => {
            if (addition === undefined) return;
            const index = points.findIndex(point => compareExactTemporalValues(point.source, addition.source) > 0);
            if (index <= 0) return;
            setDraft([...points.slice(0, index), addition, ...points.slice(index)]);
            setSelected(index);
          }}><Plus size={14}/></IconButton>
        <IconButton label={t("inspector.curve.deletePoint")} disabled={disabled || dragMaximum !== undefined || chosen === 0 || chosen === last}
          onClick={() => { setDraft(points.filter((_, index) => index !== chosen)); setSelected(chosen - 1); }}>
          <Trash2 size={14}/></IconButton>
        <IconButton label={t("inspector.speed.reset1x")} disabled={disabled || dragMaximum !== undefined || !canReset}
          onClick={() => {
            setDraft([points[0]!, points[last]!].map(({ source }) => ({ source, rate: normalRate })));
            setSelected(0);
          }}><RotateCcw size={14}/></IconButton>
      </div>
      <div className="nle-curve-graph" role="group" aria-label={t("inspector.speed.graphAria")}>
        <div ref={axes} className="nle-curve-area" data-editable={!disabled} onPointerDown={event => startDrag(event)}>
          <svg className="nle-curve-lines" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
            <CurveGrid/>
            <path className="nle-speed-reference" d={`M 0 ${atNormalSpeed} H 1`}/>
            <path className="nle-curve-active" d={graph}/>
          </svg>
          <span className="nle-speed-reference-label" style={{ top: `${atNormalSpeed * 100}%` }} aria-hidden="true">1×</span>
          {nodes.map(({ x, y }, index) => <button key={index} type="button" className="nle-curve-point"
            style={{ left: `${x * 100}%`, top: `${y * 100}%` }} aria-pressed={index === chosen} disabled={disabled}
            aria-label={t("inspector.speed.pointAria", {
              index: index + 1,
              source: format.display(seconds(points[index]!.source), 3),
              rate: format.display(rateNumber(points[index]!.rate), 4),
            })}
            onClick={() => setSelected(index)} onPointerDown={event => startDrag(event, index)}/>)}
        </div>
      </div>
      <div className="nle-curve-axis"><span>{format.display(seconds(points[0]!.source), 3)} s</span>
        <span>{t("inspector.speed.sourceTime")}</span><span>{format.display(seconds(points[last]!.source), 3)} s</span></div>
    </div>
    <Row label={t("inspector.speed.point")}>
      <span className="nle-speed-anchor">{format.display(seconds(current.source), 3)} s</span>
      <NumberField key={`${version}:${anchorKey(current.source)}`} label={t("inspector.speed.pointRate")} unit="×" value={rateNumber(current.rate)}
        min={rateRange.minimum} max={rateRange.maximum} step={0.01} disabled={disabled || dragMaximum !== undefined} onCommit={speed => setDraft(points.map((point, index) =>
          index === chosen ? { ...point, rate: speedRate(speed) } : point))}/>
    </Row>
  </>;
}
