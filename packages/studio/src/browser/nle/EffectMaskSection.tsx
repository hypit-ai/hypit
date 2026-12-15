import type { NleEffectMaskChannel, NlePathEffectMaskMode } from "@hypit/nle";
import type { NleInspectorEffectMask, NleInspectorEffectMaskEdit } from "@hypit/nle/surface";
import { Trash2 } from "lucide-react";
import { useContext, useEffect, useState } from "react";
import { IconButton } from "./common.js";
import { Row, Section, SelectField, Toggle } from "./controls.js";
import { InspectorDraftContext } from "./draft-context.js";
import { DrivenRangeField, FieldDriverBadge } from "./FieldDriverBadge.js";
import { useNleT } from "./i18n.js";
import { inspectorNumberFormat } from "./number-format.js";
import { PictureInputPicker } from "./PictureInputPicker.js";

export function EffectMaskSection({
  section,
  mask,
  disabled,
  onEdit,
}: {
  readonly section: string;
  readonly mask: NleInspectorEffectMask;
  readonly disabled: boolean;
  readonly onEdit: (edit: NleInspectorEffectMaskEdit) => void | Promise<void>;
}) {
  const t = useNleT();
  const preview = useContext(InspectorDraftContext);
  const [pickingPicture, setPickingPicture] = useState(false);
  const editable = !disabled && mask.editable;

  useEffect(() => {
    if (mask.kind === "picture") setPickingPicture(false);
  }, [mask.kind]);

  const activeKind = pickingPicture && mask.kind !== "picture" ? "picture" : mask.kind;
  const previewMask = (edit: NleInspectorEffectMaskEdit | undefined) => preview?.(section, "mask", edit);

  return <Section title={t("inspector.mask.section")} nested defaultOpen={mask.kind !== "none"}>
    <Row label={t("inspector.mask.type")}>
      <SelectField
        label={t("inspector.mask.type")}
        value={activeKind}
        disabled={!editable}
        options={[
          { value: "none", label: t("inspector.mask.type.none") },
          { value: "picture", label: t("inspector.mask.type.picture") },
          { value: "path", label: t("inspector.mask.type.path") },
        ]}
        onChange={next => {
          if (next === "none") {
            setPickingPicture(false);
            if (mask.kind !== "none") void onEdit({ maskAction: "clear" });
          } else if (next === "picture") {
            if (mask.kind !== "picture") setPickingPicture(true);
          } else if (next === "path") {
            setPickingPicture(false);
            if (mask.kind !== "path") void onEdit({ maskAction: "set-path" });
          }
        }}
      />
    </Row>

    {pickingPicture && mask.kind !== "picture" && <>
      <Row label={t("inspector.mask.source")}>
        <PictureInputPicker
          label={t("inspector.mask.source")}
          allowClear={false}
          disabled={!editable}
          input={{
            port: "mask",
            required: true,
            defaultFit: "fill",
            current: null,
            signals: mask.signals,
            compositions: mask.compositions,
          }}
          onEdit={edit => {
            if (edit.pictureAction === "set") {
              setPickingPicture(false);
              return onEdit({ maskAction: "set-picture", input: edit });
            }
          }}
        />
      </Row>
    </>}

    {!pickingPicture && mask.kind === "picture" && <>
      <Row label={t("inspector.mask.source")}>
        <PictureInputPicker
          label={t("inspector.mask.source")}
          disabled={!editable}
          input={mask.input}
          onEdit={edit => onEdit({ maskAction: "picture-input", edit })}
        />
      </Row>
      <Row label={t("inspector.mask.channel")}>
        <SelectField
          label={t("inspector.mask.channel")}
          value={mask.channel}
          disabled={!editable}
          options={[
            { value: "alpha", label: t("inspector.mask.channel.alpha") },
            { value: "luma", label: t("inspector.mask.channel.luma") },
          ]}
          onChange={channel => {
            if (channel !== mask.channel) void onEdit({ maskAction: "update", channel: channel as NleEffectMaskChannel });
          }}
        />
      </Row>
      <DrivenRangeField
        driver={mask.drivers?.feather}
        label={t("inspector.mask.feather")}
        value={mask.feather}
        unit="px"
        step={1}
        range={{ minimum: 0, maximum: Math.max(100, Math.ceil(mask.feather)) }}
        disabled={!editable}
        onPreview={feather => previewMask(feather === undefined ? undefined : { maskAction: "update", feather })}
        onCommit={feather => onEdit({ maskAction: "update", feather })}
      />
      <DrivenRangeField
        driver={mask.drivers?.opacity}
        label={t("inspector.mask.opacity")}
        value={mask.opacity}
        unit="%"
        step={1}
        range={{ minimum: 0, maximum: 100 }}
        disabled={!editable}
        onPreview={opacity => previewMask(opacity === undefined ? undefined : { maskAction: "update", opacity })}
        onCommit={opacity => onEdit({ maskAction: "update", opacity })}
      />
      <Row label={t("inspector.mask.invert")}>
        <Toggle label={t("inspector.mask.invert")} checked={mask.invert} disabled={!editable}
          onChange={invert => void onEdit({ maskAction: "update", invert })}/>
      </Row>
    </>}

    {!pickingPicture && mask.kind === "path" && <>
      <DrivenRangeField
        driver={mask.drivers?.feather}
        label={t("inspector.mask.feather")}
        value={mask.feather}
        unit="px"
        step={1}
        range={{ minimum: 0, maximum: Math.max(100, Math.ceil(mask.feather)) }}
        disabled={!editable}
        onPreview={feather => previewMask(feather === undefined ? undefined : { maskAction: "update", feather })}
        onCommit={feather => onEdit({ maskAction: "update", feather })}
      />
      <DrivenRangeField
        driver={mask.drivers?.expansion}
        label={t("inspector.mask.expansion")}
        value={mask.expansion}
        unit="px"
        step={1}
        range={{
          minimum: -Math.max(100, Math.ceil(Math.abs(mask.expansion))),
          maximum: Math.max(100, Math.ceil(Math.abs(mask.expansion))),
        }}
        slider={{ origin: 0 }}
        disabled={!editable}
        onPreview={expansion => previewMask(expansion === undefined ? undefined : { maskAction: "update", expansion })}
        onCommit={expansion => onEdit({ maskAction: "update", expansion })}
      />
      <DrivenRangeField
        driver={mask.drivers?.opacity}
        label={t("inspector.mask.opacity")}
        value={mask.opacity}
        unit="%"
        step={1}
        range={{ minimum: 0, maximum: 100 }}
        disabled={!editable}
        onPreview={opacity => previewMask(opacity === undefined ? undefined : { maskAction: "update", opacity })}
        onCommit={opacity => onEdit({ maskAction: "update", opacity })}
      />
      <Row label={t("inspector.mask.invert")}>
        <Toggle label={t("inspector.mask.invert")} checked={mask.invert} disabled={!editable}
          onChange={invert => void onEdit({ maskAction: "update", invert })}/>
      </Row>
      {mask.paths.map((entry, index) => {
        const pathTitle = `${t("inspector.mask.type.path")} ${inspectorNumberFormat().display(index + 1)}`;
        const pathDriver = mask.drivers?.[`paths.${entry.id}.path`];
        return (
          <Section
            key={entry.id}
            title={pathTitle}
            nested
            defaultOpen={mask.paths.length === 1}
            actions={(
              <div className="nle-inspector-repeat-actions">
                {pathDriver !== undefined && (
                  <FieldDriverBadge driver={pathDriver} label={pathTitle} disabled={!editable} inline/>
                )}
                {mask.paths.length > 1 && (
                  <IconButton
                    label={t("inspector.mask.removePath", { id: pathTitle })}
                    disabled={!editable}
                    onClick={() => void onEdit({ maskAction: "path-remove", id: entry.id })}
                  >
                    <Trash2 size={14}/>
                  </IconButton>
                )}
              </div>
            )}
          >
            <Row label={t("inspector.mask.pathMode")}>
              <SelectField
                label={t("inspector.mask.pathMode")}
                value={entry.mode}
                disabled={!editable}
                options={[
                  { value: "add", label: t("inspector.mask.mode.add") },
                  { value: "subtract", label: t("inspector.mask.mode.subtract") },
                  { value: "intersect", label: t("inspector.mask.mode.intersect") },
                ]}
                onChange={mode => void onEdit({ maskAction: "path-update", id: entry.id, mode: mode as NlePathEffectMaskMode })}
              />
            </Row>
            <DrivenRangeField
              driver={mask.drivers?.[`paths.${entry.id}.opacity`]}
              label={t("inspector.mask.opacity")}
              value={entry.opacity}
              unit="%"
              step={1}
              range={{ minimum: 0, maximum: 100 }}
              disabled={!editable}
              onPreview={opacity => previewMask(opacity === undefined ? undefined : { maskAction: "path-update", id: entry.id, opacity })}
              onCommit={opacity => onEdit({ maskAction: "path-update", id: entry.id, opacity })}
            />
            <Row label={t("inspector.mask.invert")}>
              <Toggle label={t("inspector.mask.invert")} checked={entry.invert} disabled={!editable}
                onChange={invert => void onEdit({ maskAction: "path-update", id: entry.id, invert })}/>
            </Row>
          </Section>
        );
      })}
    </>}
  </Section>;
}
