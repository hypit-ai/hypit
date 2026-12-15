import { Popover } from "@base-ui/react/popover";
import { Pipette } from "lucide-react";
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { IconButton } from "./common.js";
import { SliderField, TextField } from "./controls.js";
import { useNleT } from "./i18n.js";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";
import { useScreenColor } from "./useScreenColor.js";

export type Hsva = {
  readonly hue: number;
  readonly saturation: number;
  readonly brightness: number;
  readonly alpha: number;
  readonly hasAlpha: boolean;
};

export function readHex(text: string, allowAlpha = true): string | undefined {
  const digits = text.trim().replace(/^#/, "");
  const pattern = allowAlpha ? /^[0-9a-f]{6}([0-9a-f]{2})?$/i : /^[0-9a-f]{6}$/i;
  return pattern.test(digits) ? `#${digits.toLowerCase()}` : undefined;
}

export function fromHex(color: string, neutralHue = 0): Hsva {
  const channelAt = (index: number) => Number.parseInt(color.slice(index, index + 2), 16) / 255;
  const red = channelAt(1);
  const green = channelAt(3);
  const blue = channelAt(5);
  const hasAlpha = color.length === 9;
  const alpha = hasAlpha ? channelAt(7) : 1;
  const brightness = Math.max(red, green, blue);
  const chroma = brightness - Math.min(red, green, blue);
  if (chroma === 0) return { hue: neutralHue, saturation: 0, brightness, alpha, hasAlpha };
  let sector = blue === brightness ? (red - green) / chroma + 4 : (blue - red) / chroma + 2;
  if (red === brightness) sector = (green - blue) / chroma;
  return { hue: ((sector + 6) % 6) * 60, saturation: chroma / brightness, brightness, alpha, hasAlpha };
}

export function toHex({ hue, saturation, brightness, alpha, hasAlpha }: Hsva): string {
  const channels = [5, 3, 1].map(offset => {
    const sector = (offset + hue / 60) % 6;
    const weight = Math.max(0, Math.min(sector, 4 - sector, 1));
    const channel = brightness * (1 - saturation * weight);
    return Math.round(255 * channel).toString(16).padStart(2, "0");
  });
  const includeAlpha = hasAlpha || alpha < 1 - 1e-4;
  if (includeAlpha) {
    channels.push(Math.round(255 * clamp(alpha)).toString(16).padStart(2, "0"));
  }
  return `#${channels.join("")}`;
}

export function toOpaqueHex(point: Pick<Hsva, "hue" | "saturation" | "brightness">): string {
  return toHex({ ...point, alpha: 1, hasAlpha: false });
}

export function clamp(value: number) {
  return Math.min(1, Math.max(0, value));
}

export function ColorPicker({ label, value, disabled, onPreview, onCommit, screenSampling = true }: {
  readonly label: string;
  readonly value: string;
  readonly disabled: boolean;
  readonly onPreview?: ((color: string | undefined) => void) | undefined;
  readonly onCommit: (color: string) => void | Promise<void>;
  readonly screenSampling?: boolean;
}) {
  const t = useNleT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Hsva>();
  const [last, setLast] = useState<{ readonly base?: string; readonly color: string; readonly point: Hsva }>();
  const [invalidHex, setInvalidHex] = useState(false);
  const cancel = useRef<() => void>(undefined);
  const pick = useScreenColor();
  const hex = readHex(value) ?? "#000000";
  const local = last?.base === hex || last?.color === hex ? last : undefined;
  const committed = local?.point ?? fromHex(hex, last?.point.hue);
  const point = draft ?? committed;
  const color = draft === undefined ? local?.color ?? hex : toHex(draft);
  const opaqueColor = toOpaqueHex(point);
  const showAlpha = point.hasAlpha || point.alpha < 1 - 1e-4;
  useLayoutEffect(() => () => cancel.current?.(), [open, disabled, hex]);

  const preview = (next: Hsva | undefined) => { setDraft(next); onPreview?.(next === undefined ? undefined : toHex(next)); };
  const commit = (next: Hsva, nextHex = toHex(next)) => {
    setDraft(undefined);
    if (disabled) return;
    setInvalidHex(false);
    const result = { color: nextHex, point: next };
    if (nextHex === hex) {
      setLast(result);
      onPreview?.(undefined);
      return;
    }
    const pending = { ...result, base: hex };
    setLast(pending);
    const settle = () => setLast(current => current === pending ? result : current);
    void Promise.resolve(onCommit(nextHex)).then(settle, settle);
  };
  const enterColor = (input: string) => {
    const next = readHex(input);
    if (next === undefined) setInvalidHex(true);
    else commit(fromHex(next, committed.hue), next);
  };
  const drag = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0 || !event.isPrimary || cancel.current) return;
    const plane = event.currentTarget;
    const { left, top, width, height } = plane.getBoundingClientRect();
    if (width <= 0 || height <= 0) return;
    const pointAt = ({ clientX, clientY }: { clientX: number; clientY: number }): Hsva => ({
      hue: committed.hue,
      saturation: clamp((clientX - left) / width),
      brightness: clamp(1 - (clientY - top) / height),
      alpha: committed.alpha,
      hasAlpha: committed.hasAlpha,
    });
    event.preventDefault();
    event.stopPropagation();
    blurPointerEditFocus(plane);
    cancel.current = trackPointerGesture(plane, event.pointerId, {
      move: next => preview(pointAt(next)),
      release: next => {
        cancel.current = undefined;
        commit(pointAt(next));
      },
      cancel: () => {
        cancel.current = undefined;
        preview(undefined);
      },
    });
    preview(pointAt(event));
  };

  return <Popover.Root open={open} onOpenChange={next => {
    setOpen(next);
    setInvalidHex(false);
  }}>
    <Popover.Trigger className="nle-color-swatch" aria-label={label} title={color.toUpperCase()} disabled={disabled}
      data-alpha={showAlpha || undefined}>
      <span style={{ "--nle-swatch-color": color, backgroundColor: color } as CSSProperties}/>
    </Popover.Trigger>
    <Popover.Portal>
      <Popover.Positioner className="dropdown-positioner" align="start" sideOffset={6} collisionPadding={12}>
        <Popover.Popup className="dropdown-content nle-color-popup" aria-label={label} data-dropdown-content="">
          <div className="nle-color-plane" role="group" aria-label={t("inspector.color.planeAria")}
            tabIndex={disabled ? -1 : 0} style={{ "--nle-picker-hue": point.hue } as CSSProperties}
            onPointerDown={drag} onKeyDown={event => {
              const step = event.shiftKey ? .1 : .01;
              const horizontal = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
              const vertical = event.key === "ArrowDown" ? -step : event.key === "ArrowUp" ? step : 0;
              if (disabled || (horizontal === 0 && vertical === 0)) return;
              event.preventDefault();
              event.stopPropagation();
              commit({
                hue: point.hue,
                saturation: clamp(point.saturation + horizontal),
                brightness: clamp(point.brightness + vertical),
                alpha: point.alpha,
                hasAlpha: point.hasAlpha,
              });
            }}>
            <span className="nle-color-cursor" style={{
              left: `${point.saturation * 100}%`, top: `${(1 - point.brightness) * 100}%`, backgroundColor: opaqueColor,
            }}/>
          </div>
          <div className="nle-color-hue" dir="ltr">
            <SliderField label={t("inspector.color.hue")} value={point.hue} min={0} max={360} step={1} unit="°" origin={0} rail={undefined}
              disabled={disabled} onPreview={hue => preview(hue === undefined ? undefined : { ...committed, hue })}
              onCommit={hue => commit({ ...committed, hue })}/>
          </div>
          {showAlpha && <div className="nle-color-alpha" dir="ltr" style={{ "--nle-alpha-color": opaqueColor } as CSSProperties}>
            <SliderField label={t("inspector.color.alpha")} value={Math.round(point.alpha * 100)} min={0} max={100} step={1} unit="%" origin={0} rail={undefined}
              disabled={disabled} onPreview={pct => preview(pct === undefined ? undefined : { ...committed, alpha: pct / 100, hasAlpha: true })}
              onCommit={pct => commit({ ...committed, alpha: pct / 100, hasAlpha: true })}/>
          </div>}
          <div className="nle-row-content nle-color-entry" dir="ltr">
            <TextField label="Hex" value={color.toUpperCase()} disabled={disabled} onCommit={enterColor}/>
            {screenSampling && pick !== undefined && <IconButton label={t("inspector.color.eyedropper")} disabled={disabled}
              onClick={() => void pick().then(sample => {
                if (sample === undefined) return;
                const parsed = readHex(sample);
                if (parsed !== undefined) {
                  const sampled = fromHex(parsed, committed.hue);
                  commit(committed.hasAlpha ? { ...sampled, alpha: committed.alpha, hasAlpha: true } : sampled);
                }
              })}><Pipette size={16}/></IconButton>}
          </div>
          {invalidHex && <p className="nle-color-error" role="alert">{t("inspector.color.invalidHex")}</p>}
        </Popover.Popup>
      </Popover.Positioner>
    </Popover.Portal>
  </Popover.Root>;
}
