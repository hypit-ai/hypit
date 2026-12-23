import { useEffect, useRef, useState, type FocusEvent, type PointerEvent } from 'react';
import { useNleT } from './i18n.js';
import { trackPointerGesture } from './pointer-gesture.js';
import {
  defaultPanelWidths,
  maximumPanelWidths,
  minimumPanelWidths,
  type PanelSide,
} from './useWorkspaceLayout.js';

export { minimumPanelWidths };

function focusResizeHandle(element: HTMLDivElement) {
  element.dataset.resizePointerFocus = '';
  element.focus({ preventScroll: true });
}

function clearResizePointerFocus(event: FocusEvent<HTMLDivElement>) {
  delete event.currentTarget.dataset.resizePointerFocus;
}

export function PanelResizeHandle({ side, label, width, onResize }: {
  side: PanelSide;
  label: string;
  width: number;
  onResize(width: number): void;
}) {
  const cancelDrag = useRef<() => void>(undefined);
  useEffect(() => () => cancelDrag.current?.(), []);
  const minimum = minimumPanelWidths[side];
  const maximumPreferred = maximumPanelWidths[side];
  const bounds = (element: HTMLElement) => {
    const panels = element.parentElement!;
    const style = getComputedStyle(panels);
    const available = panels.getBoundingClientRect().width;
    const floor = side === 'bin' ? Number.parseFloat(style.getPropertyValue('--nle-bin-floor')) || minimum : minimum;
    const share = Number.parseFloat(style.getPropertyValue(`--nle-${side}-share`));
    const limit = available * share / 100;
    return { min: floor, max: Math.max(floor, Math.min(maximumPreferred, Math.floor(limit))) };
  };
  return <div className={`nle-panel-resizer nle-panel-resizer-${side}`} role="separator" aria-label={label} aria-orientation="vertical" aria-valuenow={Math.round(width)} aria-valuemin={minimum} aria-valuemax={maximumPreferred} tabIndex={0}
    onPointerLeave={event => { delete event.currentTarget.dataset.resizeReleased; }}
    onBlur={clearResizePointerFocus}
    onPointerDown={event => {
      if (event.button !== 0 || !event.isPrimary || cancelDrag.current) return;
      const element = event.currentTarget;
      const editor = element.closest<HTMLElement>('.nle-editor')!;
      const panels = element.parentElement!;
      const panel = panels.querySelector<HTMLElement>(side === 'bin' ? '.nle-bin' : '.nle-properties')!;
      const initial = panel.getBoundingClientRect().width;
      const { min, max } = bounds(element);
      const startX = event.clientX;
      const draft = `--nle-${side}-draft`;
      let value = initial;
      const move = (next: globalThis.PointerEvent) => {
        value = Math.round(Math.max(min, Math.min(max, initial + (next.clientX - startX) * (side === 'bin' ? 1 : -1))));
        panels.style.setProperty(draft, `${value}px`);
      };
      const finish = (commit: boolean) => {
        if (commit && value !== initial) {
          editor.style.setProperty(`--nle-${side}-preferred`, `${value}px`);
          onResize(value);
        }
        cancelDrag.current = undefined;
        panels.style.removeProperty(draft);
        // Resolve the final grid while its resize transition is still disabled.
        panels.getBoundingClientRect();
        delete element.dataset.resizing;
        element.dataset.resizeReleased = '';
      };
      event.preventDefault();
      cancelDrag.current = trackPointerGesture(element, event.pointerId, {
        move,
        release: next => { if (next.clientX !== startX || value !== initial) move(next); finish(true); },
        cancel: reason => finish(reason === 'interrupted'),
      });
      delete element.dataset.resizeReleased;
      element.dataset.resizing = '';
      focusResizeHandle(element);
    }}
    onKeyDown={event => {
      if (cancelDrag.current || !['ArrowLeft', 'ArrowRight', 'Home'].includes(event.key)) return;
      event.preventDefault();
      delete event.currentTarget.dataset.resizePointerFocus;
      const delta = (event.key === 'ArrowRight' ? 10 : -10) * (side === 'bin' ? 1 : -1);
      const { min, max } = bounds(event.currentTarget);
      onResize(Math.max(min, Math.min(max, event.key === 'Home' ? defaultPanelWidths[side] : width + delta)));
    }}/>;
}

function timelineSize(handle: HTMLDivElement) {
  const layout = handle.parentElement!;
  return { layout, available: layout.getBoundingClientRect().height - handle.offsetHeight,
    height: handle.nextElementSibling!.getBoundingClientRect().height };
}

export function TimelineResizeHandle({ controls, onResize }: {
  readonly controls: string;
  readonly onResize: (share: number) => void;
}) {
  const handle = useRef<HTMLDivElement>(null);
  const cancelDrag = useRef<() => void>(undefined);
  const [visibleShare, setVisibleShare] = useState(44);

  useEffect(() => {
    const element = handle.current!;
    const timeline = element.nextElementSibling!;
    const layout = element.parentElement!;
    const measure = () => {
      const { available, height } = timelineSize(element);
      if (available > 0) setVisibleShare(Math.round(100 * height / available));
    };
    const observer = new ResizeObserver(measure);
    observer.observe(layout);
    observer.observe(timeline);
    measure();
    return () => {
      observer.disconnect();
      cancelDrag.current?.();
    };
  }, []);

  const settle = (element: HTMLDivElement, initial: number) => {
    const { layout, available, height } = timelineSize(element);
    if (available > 0 && height !== initial) {
      const share = height / available;
      layout.style.setProperty('--nle-timeline-share', String(share));
      onResize(share);
    }
  };

  const startDrag = (event: PointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || !event.isPrimary || cancelDrag.current) return;
    event.preventDefault();
    const element = event.currentTarget;
    const { clientY: startY } = event;
    const { layout, height: initial } = timelineSize(element);
    const update = (y: number) => {
      layout.style.setProperty('--nle-timeline-draft', `${initial + startY - y}px`);
    };
    const finish = (commit: boolean) => {
      cancelDrag.current = undefined;
      if (commit) settle(element, initial);
      layout.style.removeProperty('--nle-timeline-draft');
      delete element.dataset.resizing;
    };
    cancelDrag.current = trackPointerGesture(element, event.pointerId, {
      move: next => update(next.clientY),
      release: next => { update(next.clientY); finish(true); },
      cancel: reason => finish(reason === 'interrupted'),
    });
    element.dataset.resizing = '';
    focusResizeHandle(element);
  };

  const t = useNleT();
  return <div ref={handle} className="nle-panel-resizer nle-panel-resizer-timeline"
    role="separator" aria-label={t("resize.timelineHeight")} aria-orientation="horizontal" aria-controls={controls}
    aria-valuemin={0} aria-valuemax={100} aria-valuenow={visibleShare} aria-valuetext={t("resize.timelineShare", { percent: visibleShare })} tabIndex={0}
    onBlur={clearResizePointerFocus}
    onPointerDown={startDrag}
    onKeyDown={event => {
      if (cancelDrag.current || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
      event.preventDefault();
      delete event.currentTarget.dataset.resizePointerFocus;
      const { layout, height } = timelineSize(event.currentTarget);
      layout.style.setProperty('--nle-timeline-draft', `${height + (event.key === 'ArrowUp' ? 12 : -12)}px`);
      settle(event.currentTarget, height);
      layout.style.removeProperty('--nle-timeline-draft');
    }}/>;
}
