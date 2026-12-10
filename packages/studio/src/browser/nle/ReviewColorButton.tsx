import { Popover } from "@base-ui/react/popover";
import { Pipette } from "lucide-react";
import { useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent } from "react";
import { IconButton } from "./common.js";
import { SliderField, TextField } from "./controls.js";
import { useNleT } from "./i18n.js";
import { blurPointerEditFocus, trackPointerGesture } from "./pointer-gesture.js";
import { DEFAULT_REVIEW_MARK_COLOR, REVIEW_COLOR_PRESETS } from "./review-model.js";
import { useScreenColor } from "./useScreenColor.js";

type Hsv = { readonly hue: number; readonly saturation: number; readonly brightness: number };

function readHex(text: string): string | undefined {
  const digits = text.trim().replace(/^#/, "");
  return /^[0-9a-f]{6}$/i.test(digits) ? `#${digits.toLowerCase()}` : undefined;
}

function fromHex(color: string, neutralHue = 0): Hsv {
  const channelAt = (index: number) => Number.parseInt(color.slice(index, index + 2), 16) / 255;
  const red = channelAt(1);
  const green = channelAt(3);
  const blue = channelAt(5);
  const brightness = Math.max(red, green, blue);
  const chroma = brightness - Math.min(red, green, blue);
  if (chroma === 0) return { hue: neutralHue, saturation: 0, brightness };
  let sector = blue === brightness ? (red - green) / chroma + 4 : (blue - red) / chroma + 2;
  if (red === brightness) sector = (green - blue) / chroma;
  return { hue: ((sector + 6) % 6) * 60, saturation: chroma / brightness, brightness };
}

function toHex({ hue, saturation, brightness }: Hsv): string {
  const channels = [5, 3, 1].map(offset => {
    const sector = (offset + hue / 60) % 6;
    const weight = Math.max(0, Math.min(sector, 4 - sector, 1));
    const channel = brightness * (1 - saturation * weight);
    return Math.round(255 * channel).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

function clamp(value: number) {
  return Math.min(1, Math.max(0, value));
}

export function ReviewColorButton({
  value,
  disabled,
  onChange,
}: {
  readonly value: string;
  readonly disabled: boolean;
  readonly onChange: (color: string) => void;
}) {
  const t = useNleT();
  const [open, setOpen] = useState(false);
  const [draft, setDraft] = useState<Hsv>();
  const [savedHue, setSavedHue] = useState(349);
  const [invalidHex, setInvalidHex] = useState(false);
  const cancel = useRef<() => void>(undefined);
  const pick = useScreenColor();

  const hex = readHex(value) ?? DEFAULT_REVIEW_MARK_COLOR;
  const committed = fromHex(hex, savedHue);
  const point = draft ?? committed;
  const displayHex = draft === undefined ? hex : toHex(draft);

  useLayoutEffect(() => () => cancel.current?.(), [open, disabled]);

  const applyColor = (next: Hsv, commitFinal: boolean) => {
    setSavedHue(next.hue);
    const nextHex = toHex(next);
    if (commitFinal) {
      setDraft(undefined);
      setInvalidHex(false);
    } else {
      setDraft(next);
    }
    if (!disabled) onChange(nextHex);
  };

  const enterHex = (input: string) => {
    const parsed = readHex(input);
    if (parsed === undefined) {
      setInvalidHex(true);
      return;
    }
    setInvalidHex(false);
    const hsv = fromHex(parsed, point.hue);
    setSavedHue(hsv.hue);
    setDraft(undefined);
    if (!disabled) onChange(parsed);
  };

  const dragPlane = (event: PointerEvent<HTMLDivElement>) => {
    if (disabled || event.button !== 0 || !event.isPrimary || cancel.current) return;
    const plane = event.currentTarget;
    const { left, top, width, height } = plane.getBoundingClientRect();
    if (width <= 0 || height <= 0) return;
    const pointAt = ({ clientX, clientY }: { readonly clientX: number; readonly clientY: number }): Hsv => ({
      hue: committed.hue,
      saturation: clamp((clientX - left) / width),
      brightness: clamp(1 - (clientY - top) / height),
    });
    event.preventDefault();
    event.stopPropagation();
    blurPointerEditFocus(plane);
    cancel.current = trackPointerGesture(plane, event.pointerId, {
      move: next => applyColor(pointAt(next), false),
      release: next => {
        cancel.current = undefined;
        applyColor(pointAt(next), true);
      },
      cancel: () => {
        cancel.current = undefined;
        setDraft(undefined);
      },
    });
    applyColor(pointAt(event), false);
  };

  const label = t("review.colorAria");

  return (
    <Popover.Root
      open={open}
      onOpenChange={next => {
        setOpen(next);
        setInvalidHex(false);
        if (!next) setDraft(undefined);
      }}
    >
      <Popover.Trigger
        className="nle-review-color-trigger"
        aria-label={`${label}: ${displayHex.toUpperCase()}`}
        title={`${label} (${displayHex.toUpperCase()})`}
        disabled={disabled}
      >
        <span className="nle-review-color-dot" style={{ backgroundColor: displayHex }}/>
      </Popover.Trigger>
      <Popover.Portal>
        <Popover.Positioner className="dropdown-positioner" side="top" align="center" sideOffset={8} collisionPadding={12}>
          <Popover.Popup className="dropdown-content nle-color-popup nle-review-color-popup" aria-label={label} data-dropdown-content="">
            <div className="nle-review-color-presets" role="group" aria-label={t("review.colorPresetsAria")}>
              {REVIEW_COLOR_PRESETS.map(preset => {
                const active = displayHex.toLowerCase() === preset;
                return (
                  <button
                    key={preset}
                    type="button"
                    className="nle-review-color-preset"
                    aria-label={preset.toUpperCase()}
                    aria-pressed={active}
                    title={preset.toUpperCase()}
                    onClick={() => enterHex(preset)}
                  >
                    <span style={{ backgroundColor: preset }}/>
                  </button>
                );
              })}
            </div>

            <div className="dropdown-separator" aria-hidden="true"/>

            <div
              className="nle-color-plane"
              role="group"
              aria-label={t("inspector.color.planeAria")}
              tabIndex={disabled ? -1 : 0}
              style={{ "--nle-picker-hue": point.hue } as CSSProperties}
              onPointerDown={dragPlane}
              onKeyDown={event => {
                const step = event.shiftKey ? 0.1 : 0.02;
                const horizontal = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
                const vertical = event.key === "ArrowDown" ? -step : event.key === "ArrowUp" ? step : 0;
                if (disabled || (horizontal === 0 && vertical === 0)) return;
                event.preventDefault();
                event.stopPropagation();
                applyColor({
                  hue: point.hue,
                  saturation: clamp(point.saturation + horizontal),
                  brightness: clamp(point.brightness + vertical),
                }, true);
              }}
            >
              <span
                className="nle-color-cursor"
                style={{
                  left: `${point.saturation * 100}%`,
                  top: `${(1 - point.brightness) * 100}%`,
                  backgroundColor: displayHex,
                }}
              />
            </div>

            <div className="nle-color-hue" dir="ltr">
              <SliderField
                label={t("inspector.color.hue")}
                value={point.hue}
                min={0}
                max={360}
                step={1}
                unit="°"
                origin={0}
                rail={undefined}
                disabled={disabled}
                onPreview={hue => {
                  if (hue === undefined) setDraft(undefined);
                  else applyColor({ ...committed, hue }, false);
                }}
                onCommit={hue => applyColor({ ...committed, hue }, true)}
              />
            </div>

            <div className="nle-row-content nle-color-entry" dir="ltr">
              <TextField label="Hex" value={displayHex.toUpperCase()} disabled={disabled} onCommit={enterHex}/>
              {pick !== undefined && (
                <IconButton
                  label={t("inspector.color.eyedropper")}
                  disabled={disabled}
                  onClick={() => void pick().then(sample => { if (sample !== undefined) enterHex(sample); })}
                >
                  <Pipette size={15}/>
                </IconButton>
              )}
            </div>
            {invalidHex && <p className="nle-color-error" role="alert">{t("inspector.color.invalidHex")}</p>}
          </Popover.Popup>
        </Popover.Positioner>
      </Popover.Portal>
    </Popover.Root>
  );
}
