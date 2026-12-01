import type { NleInspectorButtonIcon } from "@hypit/nle/surface";
import {
  AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical, AlignJustify,
  AlignStartHorizontal, AlignStartVertical, Bold, Circle, Italic, Square, Strikethrough, Underline, type LucideIcon,
} from "lucide-react";
import { IconButton } from "./common.js";

const icons = {
  "align-left": AlignStartVertical, "align-center": AlignCenterVertical, "align-right": AlignEndVertical,
  "align-top": AlignStartHorizontal, "align-middle": AlignCenterHorizontal, "align-bottom": AlignEndHorizontal,
  "align-justify": AlignJustify,
  bold: Bold, italic: Italic, underline: Underline, strikethrough: Strikethrough,
  square: Square, circle: Circle,
} satisfies Record<NleInspectorButtonIcon, LucideIcon>;

type InspectorButton = {
  readonly id: string;
  readonly label: string;
  readonly icon?: NleInspectorButtonIcon | undefined;
  /** Omit for a command. False and true are the unselected and selected states of a persistent value. */
  readonly pressed?: boolean;
  readonly disabled?: boolean;
  readonly onPress: () => void;
};

export function InspectorButtonGroup({ label, buttons, disabled = false }: {
  readonly label: string;
  readonly buttons: readonly InspectorButton[];
  readonly disabled?: boolean;
}) {
  return <div className="nle-button-group" role="group" aria-label={label}>
    {buttons.map(button => {
      const Icon = button.icon === undefined ? undefined : icons[button.icon];
      return <IconButton key={button.id} label={button.label} aria-pressed={button.pressed}
        disabled={disabled || button.disabled === true} onClick={button.onPress}>
        {Icon === undefined ? <span className="nle-button-group-text">{button.label}</span> : <Icon size={16}/>}
      </IconButton>;
    })}
  </div>;
}
