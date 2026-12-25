import { useMemo, useState } from "react";
import { RotateCcw } from "lucide-react";
import { projectNleRate } from "@hypit/nle";
import {
  compareExactTemporalValues, exactTemporalRational, exactTemporalZero,
  rational, rationalToNumber, subtractExactTemporalValues, subtractRational, type ExactTemporalValue, type TemporalRate,
} from "@hypit/temporal/algebra";
import type { NleStudioSpeedCurve, NleStudioSpeedEdit } from "@hypit/nle/session/protocol";
import type { NleInspectorEditValue, NleInspectorSection } from "@hypit/nle/surface";
import { equalSpeed, speedPointAt, studioPositionTime } from "@hypit/nle/session/shared";
import { IconButton } from "./common.js";
import { RangeField, Row, Section, SelectField, Toggle } from "./controls.js";
import { CurveGrid } from "./CurvePlot.js";
import { useNleT } from "./i18n.js";
import { decimalParts, inspectorNumberFormat } from "./number-format.js";

const normalRate: TemporalRate = { numerator: 1, denominator: 1 };
const rateRange = { minimum: 0.01, maximum: 100 };

type SpeedScope = Pick<NleStudioSpeedEdit, "composition" | "expectedRevision" | "item">;
type EditSpeed = (edit: NleStudioSpeedEdit) => Promise<void> | void;

function seconds(value: ExactTemporalValue): number {
  return rationalToNumber(exactTemporalRational(value));
}

function rateNumber(rate: TemporalRate): number {
  return rate.numerator / rate.denominator;
}

function speedRate(value: number, sign = 1): TemporalRate {
  const { digits, scale } = decimalParts(value * sign);
  return projectNleRate(rational(digits * 10n ** BigInt(Math.max(0, -scale)), 10n ** BigInt(Math.max(0, scale))));
}

function isPlainCurve(curve: NleStudioSpeedCurve): boolean {
  return curve.points.length === 2 && equalSpeed(curve.points[0]!.rate, curve.points[1]!.rate);
}

function sampleCurveAtPlayhead(curve: NleStudioSpeedCurve, frame: number, editRate: TemporalRate) {
  if (!Number.isFinite(frame)) return undefined;
  const first = curve.points[0];
  const last = curve.points.at(-1);
  if (first === undefined || last === undefined) return undefined;
  try {
    const itemTime = subtractExactTemporalValues(studioPositionTime(frame, editRate), curve.start);
    if (compareExactTemporalValues(itemTime, exactTemporalZero()) < 0
      || compareExactTemporalValues(itemTime, last.itemTime) > 0) return undefined;
    if (compareExactTemporalValues(itemTime, exactTemporalZero()) === 0) return first;
    if (compareExactTemporalValues(itemTime, last.itemTime) === 0) return last;
    return speedPointAt(curve, itemTime);
  } catch {
    return undefined;
  }
}

function SpeedCurveReadout({ curve, frame, editRate }: {
  readonly curve: NleStudioSpeedCurve;
  readonly frame: number;
  readonly editRate: TemporalRate;
}) {
  const t = useNleT();
  const format = inspectorNumberFormat();
  const { points } = curve;

  const { graph, nodes, maximum, fromStart, span, minSpeed, maxSpeed } = useMemo(() => {
    if (points.length === 0) {
      return {
        graph: "",
        nodes: [] as { x: number; y: number }[],
        maximum: 2,
        fromStart: () => 0,
        span: 0,
        minSpeed: 1,
        maxSpeed: 1,
      };
    }
    const first = points[0]!.source;
    const offset = (time: ExactTemporalValue) =>
      rationalToNumber(subtractRational(exactTemporalRational(time), exactTemporalRational(first)));
    const totalSpan = offset(points.at(-1)!.source);
    const speeds = points.map(({ rate }) => rateNumber(rate));
    const min = Math.min(...speeds);
    const max = Math.max(...speeds);
    const top = Math.max(2, max * 1.08);
    const y = (speed: number) => 1 - speed / top;
    const plotted = points.map((point, index) => ({
      x: totalSpan > 0 ? offset(point.source) / totalSpan : 0,
      y: y(speeds[index]!),
    }));
    // With source position on X, squared speed varies linearly inside a ramp.
    const path = plotted.flatMap((right, index) => {
      if (index === 0) return [`M ${right.x} ${right.y}`];
      const left = plotted[index - 1]!, v0 = speeds[index - 1]!, v1 = speeds[index]!;
      return Array.from({ length: 12 }, (_, step) => {
        const u = (step + 1) / 12;
        return `L ${left.x + (right.x - left.x) * u} ${y(Math.sqrt((1 - u) * v0 * v0 + u * v1 * v1))}`;
      });
    }).join(" ");
    return { graph: path, nodes: plotted, maximum: top, fromStart: offset, span: totalSpan, minSpeed: min, maxSpeed: max };
  }, [points]);

  const playheadSample = useMemo(() => sampleCurveAtPlayhead(curve, frame, editRate), [curve, editRate, frame]);
  const playheadMarker = useMemo(() => {
    if (playheadSample === undefined || span <= 0) return undefined;
    const speed = rateNumber(playheadSample.rate);
    return {
      x: Math.min(1, Math.max(0, fromStart(playheadSample.source) / span)),
      y: Math.min(1, Math.max(0, 1 - speed / maximum)),
      speed,
    };
  }, [fromStart, maximum, playheadSample, span]);

  if (points.length === 0) return null;

  const atNormalSpeed = 1 - 1 / maximum;
  const speedSummary = playheadMarker !== undefined
    ? `${format.display(playheadMarker.speed, 2)}×`
    : `${format.display(minSpeed, 2)}–${format.display(maxSpeed, 2)}×`;

  return <div className="nle-inspector-control-block nle-curve-plot">
    <div className="nle-speed-curve-header">
      <span className="nle-speed-anchor">{t("inspector.speed.curve")}</span>
      <output className="nle-speed-anchor">{speedSummary}</output>
    </div>
    <div className="nle-curve-graph" role="img" aria-label={t("inspector.speed.graphAria")}>
      <div className="nle-curve-area">
        <svg className="nle-curve-lines" viewBox="0 0 1 1" preserveAspectRatio="none" aria-hidden="true">
          <CurveGrid/>
          <path className="nle-speed-reference" d={`M 0 ${atNormalSpeed} H 1`}/>
          <path className="nle-curve-active" d={graph}/>
        </svg>
        <span className="nle-speed-reference-label" style={{ top: `${atNormalSpeed * 100}%` }} aria-hidden="true">1×</span>
        <div className="nle-curve-ghost-points" aria-hidden="true">
          {nodes.map(({ x, y }, index) => <span key={index} style={{ left: `${x * 100}%`, top: `${y * 100}%` }}/>)}
        </div>
        {playheadMarker !== undefined && <>
          <span className="nle-curve-sample-guide" style={{ left: `${playheadMarker.x * 100}%` }} aria-hidden="true"/>
          <span className="nle-curve-point nle-curve-sample-point" style={{ left: `${playheadMarker.x * 100}%`, top: `${playheadMarker.y * 100}%` }} aria-hidden="true"/>
        </>}
      </div>
    </div>
    <div className="nle-curve-axis">
      <span>{format.display(seconds(points[0]!.source), 3)} s</span>
      <span>{t("inspector.speed.sourceTime")}</span>
      <span>{format.display(seconds(points.at(-1)!.source), 3)} s</span>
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
  const [ratePreview, setRatePreview] = useState<{ version: string; rate: number }>();
  const [committing, setCommitting] = useState(false);
  const { composition, expectedRevision, item } = scope;
  const version = `${editVersion}:${expectedRevision}`;
  const previewRate = ratePreview?.version === version ? ratePreview.rate : undefined;
  const showCurveReadout = rate === undefined && curve !== undefined && curve.points.length >= 2;
  const hasSpeed = rate !== undefined || showCurveReadout;
  const posterizeField = timingSection?.fields.find(field => field.id === "posterize");
  const reconstructionField = timingSection?.fields.find(field => field.id === "reconstruction");
  const showPosterize = posterizeField?.control === "select"
    && (canPosterize || hasSpeed || String(posterizeField.value ?? "") !== "");
  const showReconstruction = reconstructionField?.control === "select"
    && (canReconstruct || String(reconstructionField.value ?? "") !== "");
  if (!hasSpeed && !showPosterize && !showReconstruction) return null;

  const currentAbsRate = rate === undefined ? undefined : Math.abs(rateNumber(rate));
  const displayDuration = previewRate !== undefined && currentAbsRate !== undefined
    ? duration * currentAbsRate / previewRate : duration;
  const durationLabel = previewRate === undefined
    ? t("inspector.speed.currentDuration") : t("inspector.speed.proposedDuration");
  const canReset = (rate !== undefined && !equalSpeed(rate, normalRate))
    || (showCurveReadout && !(isPlainCurve(curve) && equalSpeed(curve.points[0]!.rate, normalRate)));
  const busy = disabled || committing;

  const runEdit = (edit: NleStudioSpeedEdit) => {
    if (committing) return;
    setCommitting(true);
    return Promise.resolve(onEdit(edit)).finally(() => {
      setCommitting(false);
      setRatePreview(current => (current?.version === version ? undefined : current));
    });
  };

  const commitRate = (nextRate: TemporalRate) => {
    if (rate !== undefined && equalSpeed(rate, nextRate)) {
      setRatePreview(undefined);
      return;
    }
    setRatePreview({ version, rate: Math.abs(rateNumber(nextRate)) });
    return runEdit({ composition, expectedRevision, item, kind: "timeline.retime", rate: nextRate });
  };

  const resetToNormal = () => {
    if (committing) return;
    if (rate !== undefined) {
      if (!equalSpeed(rate, normalRate)) {
        setRatePreview({ version, rate: 1 });
        void runEdit({ composition, expectedRevision, item, kind: "timeline.retime", rate: normalRate });
      }
      return;
    }
    if (curve !== undefined && curve.points.length >= 2) {
      const first = curve.points[0]!;
      const last = curve.points.at(-1)!;
      void runEdit({
        composition,
        expectedRevision,
        item,
        kind: "timeline.speed-curve",
        points: [{ source: first.source, rate: normalRate }, { source: last.source, rate: normalRate }],
      });
    }
  };

  return <Section title={t("inspector.speed.section")}>
    {rate !== undefined && <>
      <RangeField key={version} label={t("inspector.speed.rate")} unit="×" value={Math.abs(rateNumber(rate))} range={rateRange}
        step={0.01} slider={{ origin: 1 }} logarithmic disabled={busy}
        onPreview={speed => setRatePreview(speed === undefined ? undefined : { version, rate: speed })}
        onCommit={speed => commitRate(speedRate(speed, rate.numerator < 0 ? -1 : 1))}/>
      {canReverse && <Row label={t("inspector.speed.reverse")}>
        <Toggle label={t("inspector.speed.reverse")} disabled={busy} checked={rate.numerator < 0}
          onChange={reverse => {
            void commitRate({
              numerator: (reverse ? -1 : 1) * Math.abs(rate.numerator),
              denominator: rate.denominator,
            });
          }}/>
      </Row>}
    </>}
    {showCurveReadout && <SpeedCurveReadout curve={curve} frame={frame} editRate={editRate}/>}
    {hasSpeed && <div className="nle-speed-summary">
      <output className="nle-speed-anchor" aria-label={durationLabel} title={durationLabel}>
        {inspectorNumberFormat().display(displayDuration, 3)} s
      </output>
      <IconButton label={t("inspector.speed.reset1x")} disabled={busy || !canReset} onClick={resetToNormal}>
        <RotateCcw size={14}/>
      </IconButton>
    </div>}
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
