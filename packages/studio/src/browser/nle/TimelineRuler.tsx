import { useMemo, type CSSProperties, type PointerEvent } from "react";
import type { NleStudioRenderSegmentsProjection } from "@hypit/nle/session/protocol";
import { usePlayheadFrame, type PlayheadClock } from "./playhead-clock.js";
import { timecode } from "./timecode.js";

const frameIntervals = [1, 2, 5, 10, 15];
const secondIntervals = [1, 2, 5, 10, 30, 60, 120, 300, 600];

function TimelineRulerFrame({ playheadClock, pixels }: {
  readonly playheadClock: PlayheadClock;
  readonly pixels: number;
}) {
  const frame = usePlayheadFrame(playheadClock);
  return <i className={`nle-ruler-frame${pixels >= 8 ? " visible" : ""}`} style={{ left: frame * pixels, width: pixels }}/>;
}

export function TimelineRuler({ width, viewportLeft, viewportWidth, endFrame, pixels, fps, playheadClock, renderSegments, onSeek }: {
  readonly viewportLeft: number;
  readonly width: number;
  readonly viewportWidth: number;
  readonly endFrame: number;
  readonly pixels: number;
  readonly fps: number;
  readonly playheadClock: PlayheadClock;
  readonly renderSegments?: NleStudioRenderSegmentsProjection | undefined;
  readonly onSeek: (event: PointerEvent<HTMLDivElement>) => void;
}) {
  const { frameStep, ticks } = useMemo(() => {
    const rate = Math.max(1, Math.round(fps));
    const stepFrame = frameIntervals.find(step => step < rate && step * pixels >= 64);
    const tickSeconds = 78 / (pixels * fps);
    const seconds = secondIntervals.find(step => step >= tickSeconds) ?? Math.ceil(tickSeconds / 600) * 600;
    const step = stepFrame ?? Math.max(1, Math.round(seconds * fps));
    const tickWidth = step * pixels;
    const first = Math.max(0, Math.floor((viewportLeft - viewportWidth) / tickWidth) - 1);
    const last = Math.min(Math.floor(endFrame / step), Math.ceil((viewportLeft + 2 * viewportWidth) / tickWidth) + 1);
    const label = (value: number) => {
      if (stepFrame === undefined) return timecode(value, fps);
      const offset = value % rate;
      return offset === 0 ? timecode(value, fps).split(":").slice(0, -1).join(":") : `${offset}f`;
    };
    const midpoint = stepFrame === undefined ? step / 2 : Math.floor(step / 2);
    const items = Array.from({ length: Math.max(0, last - first + 1) }, (_, index) => {
      const value = (first + index) * step;
      return <span key={value} style={{ left: value * pixels, "--minor": `${midpoint * pixels}px` } as CSSProperties}>{label(value)}</span>;
    });
    return { frameStep: stepFrame, ticks: items };
  }, [viewportLeft, viewportWidth, endFrame, pixels, fps]);

  const segmentBars = useMemo(() => {
    if (renderSegments === undefined || renderSegments.segments.length === 0) return null;
    const minLeft = viewportLeft - viewportWidth;
    const maxRight = viewportLeft + 2 * viewportWidth;
    const bars: React.ReactNode[] = [];
    for (const seg of renderSegments.segments) {
      if (seg.status === "light") continue;
      const left = seg.startFrame * pixels;
      const barWidth = Math.max(2, (seg.endFrameExclusive - seg.startFrame) * pixels);
      if (left + barWidth < minLeft || left > maxRight) continue;
      bars.push(<b key={seg.index} className="nle-ruler-segment" data-segment-status={seg.status} style={{ left, width: barWidth }}/>);
    }
    return bars.length > 0 ? <div className="nle-ruler-segments" aria-hidden="true">{bars}</div> : null;
  }, [renderSegments, pixels, viewportLeft, viewportWidth]);

  return <div className="nle-ruler">
    <div className="nle-ruler-label"/>
    <div className={`nle-ruler-scale${frameStep === 1 ? " single-frame" : ""}`} style={{ width }} onPointerDown={onSeek}>
      {segmentBars}
      {ticks}
      <TimelineRulerFrame playheadClock={playheadClock} pixels={pixels}/>
    </div>
  </div>;
}
