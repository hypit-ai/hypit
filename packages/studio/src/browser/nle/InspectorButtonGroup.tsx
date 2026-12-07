import type { NleInspectorBuiltinIcon, NleInspectorButtonIcon } from "@hypit/nle/surface";
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignJustify,
  AlignStartHorizontal, AlignStartVertical, ArrowDown, ArrowLeft, ArrowRight, ArrowUp, Bold, Circle,
  Italic, Minus, Square, Star, Strikethrough, Triangle, Underline, type LucideIcon,
} from "lucide-react";
import { IconButton } from "./common.js";

const icons = {
  "align-left": AlignStartVertical, "align-center": AlignCenterVertical, "align-right": AlignEndVertical,
  "align-top": AlignStartHorizontal, "align-middle": AlignCenterHorizontal, "align-bottom": AlignEndHorizontal,
  "align-justify": AlignJustify,
  bold: Bold, italic: Italic, underline: Underline, strikethrough: Strikethrough,
  square: Square, circle: Circle, triangle: Triangle, star: Star, minus: Minus,
  "arrow-left": ArrowLeft, "arrow-right": ArrowRight, "arrow-up": ArrowUp, "arrow-down": ArrowDown,
} satisfies Record<NleInspectorBuiltinIcon, LucideIcon>;

type InspectorButton = {
  readonly id: string;
  readonly label: string;
  readonly icon?: NleInspectorButtonIcon | undefined;
  /** Omit for a command. False and true are the unselected and selected states of a persistent value. */
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
};

function renderButtonGlyph(button: InspectorButton) {
  const { icon } = button;
  if (icon === undefined) return <span className="nle-button-group-text">{button.label}</span>;
  if (typeof icon === "string") {
    const Icon = icons[icon];
    return Icon === undefined ? <span className="nle-button-group-text">{button.label}</span> : <Icon size={16}/>;
  }
  return <svg width={16} height={16} viewBox={icon.viewBox ?? "0 0 24 24"}
    fill={icon.fill ? "currentColor" : "none"} stroke={icon.fill ? "none" : "currentColor"}
    strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
    <path d={icon.path}/>
  </svg>;
}

export function InspectorButtonGroup({ label, buttons, disabled = false }: {
  readonly label: string;
  readonly buttons: readonly InspectorButton[];
  readonly disabled?: boolean;
}) {
  return <div className="nle-button-group" role="group" aria-label={label}>
    {buttons.map(button => (
      <IconButton key={button.id} label={button.label} aria-pressed={button.pressed}
        disabled={disabled || button.disabled === true} onClick={button.onPress}>
        {renderButtonGlyph(button)}
      </IconButton>
    ))}
  </div>;
}
