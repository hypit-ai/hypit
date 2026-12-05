import { Pipette } from "lucide-react";
import { useState } from "react";
import { ColorPicker } from "./ColorPicker.js";
import { IconButton } from "./common.js";
import { useScreenColor } from "./useScreenColor.js";

export function ColorSample({ label, initialColor = "#808080", confirmLabel = "添加", disabled, onSample }: {
  readonly label: string;
  readonly initialColor?: string;
  readonly confirmLabel?: string;
  readonly disabled: boolean;
  readonly onSample: (color: string) => void;
}) {
  const [color, setColor] = useState(initialColor);
  const pick = useScreenColor();
  return pick !== undefined
    ? <IconButton label={label} disabled={disabled} onClick={() => void pick().then(sample => {
      if (sample !== undefined) onSample(sample);
    })}><Pipette size={16}/></IconButton>
    : <div className="nle-inspector-color-sample">
      <ColorPicker label={label} value={color} disabled={disabled} onCommit={setColor} screenSampling={false}/>
      <button type="button" className="button" disabled={disabled} onClick={() => onSample(color)}>{confirmLabel}</button>
    </div>;
}
