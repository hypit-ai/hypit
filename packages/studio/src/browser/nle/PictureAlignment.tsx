import type { NleCanvas, NlePictureRect } from "@hypit/nle";
import { Row } from "./controls.js";
import { useNleT } from "./i18n.js";
import { InspectorButtonGroup } from "./InspectorButtonGroup.js";

export function PictureAlignment({ canvas, frame, disabled, onTranslate }: {
  readonly canvas: NleCanvas;
  readonly frame: NlePictureRect;
  readonly disabled: boolean;
  readonly onTranslate: (x: number, y: number) => void;
}) {
  const t = useNleT();
  const horizontal = [
    { label: t("inspector.alignLeft"), icon: "align-left", x: 0 },
    { label: t("inspector.alignCenter"), icon: "align-center", x: (canvas.width - frame.width) / 2 },
    { label: t("inspector.alignRight"), icon: "align-right", x: canvas.width - frame.width },
  ] as const;
  const vertical = [
    { label: t("inspector.alignTop"), icon: "align-top", y: 0 },
    { label: t("inspector.alignMiddle"), icon: "align-middle", y: (canvas.height - frame.height) / 2 },
    { label: t("inspector.alignBottom"), icon: "align-bottom", y: canvas.height - frame.height },
  ] as const;
  return <Row label={t("inspector.alignCanvas")}>
    <div className="nle-picture-alignment">
      <InspectorButtonGroup label={t("inspector.alignHorizontal")} disabled={disabled} buttons={horizontal.map(({ label, icon, x }) => ({
        id: icon, label, icon, disabled: Math.abs(x - frame.x) <= 1e-4, onPress: () => onTranslate(x - frame.x, 0),
      }))}/>
      <InspectorButtonGroup label={t("inspector.alignVertical")} disabled={disabled} buttons={vertical.map(({ label, icon, y }) => ({
        id: icon, label, icon, disabled: Math.abs(y - frame.y) <= 1e-4, onPress: () => onTranslate(0, y - frame.y),
      }))}/>
    </div>
  </Row>;
}
