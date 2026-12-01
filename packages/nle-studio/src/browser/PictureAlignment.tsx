import type { NleCanvas, NlePictureFrame } from "@hypit/nle";
import { Row } from "./controls.js";
import { InspectorButtonGroup } from "./InspectorButtonGroup.js";

export function PictureAlignment({ canvas, frame, disabled, onTranslate }: {
  readonly canvas: NleCanvas;
  readonly frame: NlePictureFrame;
  readonly disabled: boolean;
  readonly onTranslate: (x: number, y: number) => void;
}) {
  const horizontal = [
    { label: "左对齐", icon: "align-left", x: 0 },
    { label: "水平居中", icon: "align-center", x: (canvas.width - frame.width) / 2 },
    { label: "右对齐", icon: "align-right", x: canvas.width - frame.width },
  ] as const;
  const vertical = [
    { label: "顶部对齐", icon: "align-top", y: 0 },
    { label: "垂直居中", icon: "align-middle", y: (canvas.height - frame.height) / 2 },
    { label: "底部对齐", icon: "align-bottom", y: canvas.height - frame.height },
  ] as const;
  return <Row label="对齐画布">
    <div className="nle-picture-alignment">
      <InspectorButtonGroup label="水平对齐" disabled={disabled} buttons={horizontal.map(({ label, icon, x }) => ({
        id: icon, label, icon, disabled: x === frame.x, onPress: () => onTranslate(x - frame.x, 0),
      }))}/>
      <InspectorButtonGroup label="垂直对齐" disabled={disabled} buttons={vertical.map(({ label, icon, y }) => ({
        id: icon, label, icon, disabled: y === frame.y, onPress: () => onTranslate(0, y - frame.y),
      }))}/>
    </div>
  </Row>;
}
