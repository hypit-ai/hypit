import { DEFAULT_NLE_PERSPECTIVE, fitNlePictureContent, type NlePictureExtent, type NlePictureFrame } from "@hypit/nle";
import {
  nlePictureInspectorSections,
  nlePictureProcessMaskSection,
  type NleInspectorCollection,
  type NleInspectorColorWheelEdit,
  type NleInspectorCurveEdit,
  type NleInspectorEditValue,
  type NleInspectorEffectMask,
  type NleInspectorField,
  type NleInspectorFontValue,
  type NleInspectorListEdit,
  type NleInspectorRowAction,
  type NleInspectorScene,
  type NleInspectorSection,
  type NleInspectorTextEdit,
  type NleInspectorTimeRange,
} from "@hypit/nle/surface";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2, Upload } from "lucide-react";
import { Fragment, useContext, useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import type { NleStudioMediaEntry, NleStudioProcessEdit } from "@hypit/nle/session/protocol";
import { useNleClient } from "./api.js";
import { IconButton } from "./common.js";
import { InspectorDraftContext, ProjectAssetsContext } from "./draft-context.js";
import { ColorPicker } from "./ColorPicker.js";
import { ColorSample } from "./ColorSample.js";
import { CurvePlot } from "./CurvePlot.js";
import { ColorWheels } from "./ColorWheels.js";
import { EffectMaskSection } from "./EffectMaskSection.js";
import { ExactTimeField, ExactTimeRangeField } from "./ExactTimeField.js";
import { DrivenRangeField, evaluateFieldDriverValue, FieldDriverBadge, FieldDriverContext, useDrivenValue } from "./FieldDriverBadge.js";
import { FontPicker } from "./FontPicker.js";
import { useNleT } from "./i18n.js";
import { InspectorButtonGroup } from "./InspectorButtonGroup.js";
import type { InspectorGestureView } from "./inspector-gestures.js";
import { Check, MultilineField, NumberField, Row, Section, SelectField, TextField, Toggle } from "./controls.js";
import { ParameterSourcePicker } from "./ParameterSourcePicker.js";
import { PictureInputPicker } from "./PictureInputPicker.js";
import { TimedTextCollection } from "./TimedTextCollection.js";
import { formatWithUnit, inspectorNumberFormat } from "./number-format.js";
import { useGestureOrder } from "./useGestureOrder.js";
import { useVerticalListDrag } from "./useVerticalListDrag.js";

export { ProjectAssetsContext };

type FieldProps = {
  readonly section: string;
  readonly field: NleInspectorField;
  readonly disabled: boolean;
  readonly commitEqualInput?: boolean | undefined;
  readonly onEdit: (section: string, field: string, value: NleInspectorEditValue) => void | Promise<void>;
  readonly onTextEdit?: ((section: string, field: string, edit: NleInspectorTextEdit) => void) | undefined;
};

function NumericField({ section, field, disabled, onEdit, prefix, commitEqualInput }: FieldProps & { readonly prefix?: string }) {
  const preview = useContext(InspectorDraftContext);
  const liveValue = useDrivenValue(field.driver, Number(field.value));
  const driven = field.driver !== undefined;
  return <NumberField
    onPreview={driven ? undefined : value => preview?.(section, field.id, value)}
    disabled={disabled}
    label={field.label}
    value={liveValue}
    unit={field.unit}
    commitEqualInput={commitEqualInput}
    suffix={field.driver === undefined ? undefined : <FieldDriverBadge driver={field.driver} label={field.label} unit={field.unit} disabled={disabled}/>}
    {...(prefix === undefined ? {} : { prefix })}
    {...(field.minimum === undefined ? {} : { min: field.minimum })}
    {...(field.maximum === undefined ? {} : { max: field.maximum })}
    {...(field.step === undefined ? {} : { step: field.step })}
    onCommit={field.editable && !driven ? value => onEdit(section, field.id, value) : undefined}/>;
}

function NumericPair({ label, section, fields, prefixes, disabled, onEdit, commitEqualInput }: Omit<FieldProps, "field"> & {
  readonly label: string;
  readonly fields: readonly [NleInspectorField, NleInspectorField];
  readonly prefixes: readonly [string, string];
}) {
  return <Row label={label}><div className="nle-field-pair" role="group" aria-label={label}>
    {fields.map((field, index) => <NumericField key={field.id} field={field} section={section} disabled={disabled}
      onEdit={onEdit} prefix={prefixes[index]!} commitEqualInput={commitEqualInput}/>)}
  </div></Row>;
}

function Field({ section, field, disabled, onEdit, onTextEdit, commitEqualInput }: FieldProps) {
  const preview = useContext(InspectorDraftContext);
  const driver = field.driver;
  const driven = driver !== undefined;
  const liveBool = useDrivenValue(field.control === "boolean" ? driver : undefined, field.value === true);
  const liveText = useDrivenValue(
    field.control === "text" || field.control === "multiline" || field.control === "color" || field.control === "select" || field.control === "readout"
      ? driver
      : undefined,
    String(field.value ?? ""),
  );
  const onPreview = (value: import("@hypit/nle/surface").NleInspectorEditValue | undefined) => preview?.(section, field.id, value);
  const inlineBadge = driver === undefined ? undefined : <FieldDriverBadge driver={driver} label={field.label} unit={field.unit} disabled={disabled} inline/>;
  const wrapDriven = (control: ReactNode) => inlineBadge === undefined ? control : <div className="nle-driver-wrap">{control}{inlineBadge}</div>;
  if (field.control === "asset-input") return <InlineAssetInput section={section} field={field} disabled={disabled} onEdit={onEdit}/>;
  if (field.control === "picture-input" && field.pictureInput !== undefined) {
    return <Row label={field.label}>
      <PictureInputPicker label={field.label} input={field.pictureInput} disabled={disabled || field.editable !== true}
        onEdit={edit => onEdit(section, field.id, edit)}/>
    </Row>;
  }
  if (field.control === "exact-time") return <ExactTimeField label={field.label} value={field.value as ExactTemporalValue}
    disabled={disabled || field.editable !== true} rate={field.timeEditRate} positive={field.positiveTime === true}
    onEdit={value => onEdit(section, field.id, value)}/>;
  if (field.control === "exact-time-range") return <ExactTimeRangeField label={field.label} value={field.value as NleInspectorTimeRange | null}
    disabled={disabled || field.editable !== true} onEdit={value => onEdit(section, field.id, value)}/>;
  if (field.control === "managed-parameter" && field.parameterSource !== undefined) {
    return <Row label={field.label}>
      <ParameterSourcePicker label={field.label} source={field.parameterSource} disabled={disabled || field.editable !== true}
        onEdit={edit => onEdit(section, field.id, edit)}/>
    </Row>;
  }
  if (field.control === "font-stack") {
    const rawFont = field.value;
    const fontValue: NleInspectorFontValue = rawFont !== null && typeof rawFont === "object" && !Array.isArray(rawFont)
      && "assets" in rawFont && "families" in rawFont
      ? rawFont as NleInspectorFontValue
      : { assets: [], families: [] };
    return <Row label={field.label}>
      <FontPicker label={field.label} value={fontValue} disabled={disabled || !field.editable}
        onChange={next => onEdit(section, field.id, next)}/>
    </Row>;
  }
  if (field.control === "multiline") return <MultilineField onPreview={driven ? undefined : onPreview} label={field.label}
    labelAction={inlineBadge} value={driven ? liveText : String(field.value)} disabled={disabled}
    onCommit={field.editable && !driven && onTextEdit !== undefined ? edit => onTextEdit(section, field.id, edit) : undefined}/>;
  if (field.control === "number" && field.slider !== undefined && field.minimum !== undefined && field.maximum !== undefined) {
    return <DrivenRangeField driver={driver} onPreview={onPreview} label={field.label} value={Number(field.value)} unit={field.unit} slider={field.slider}
      range={{ minimum: field.minimum, maximum: field.maximum }}
      {...(field.step === undefined ? {} : { step: field.step })}
      disabled={disabled} onCommit={field.editable ? value => onEdit(section, field.id, value) : undefined}/>;
  }
  if (field.control === "number") return <Row label={field.label}>
    <NumericField section={section} field={field} disabled={disabled} onEdit={onEdit} commitEqualInput={commitEqualInput}/>
  </Row>;
  if (field.control === "select" && field.display === "segments") return <Row label={field.label}>
    {wrapDriven(<InspectorButtonGroup label={field.label} disabled={disabled || field.editable !== true || driven}
      buttons={(field.options ?? []).map(option => ({
        id: option.value, label: option.label, icon: option.icon, pressed: (driven ? liveText : field.value) === option.value,
        onPress: () => { if (!driven && field.value !== option.value) void onEdit(section, field.id, option.value); },
      }))}/>)}
  </Row>;
  if ((!driven && field.editable !== true) || field.control === "readout") {
    const rawValue = driven ? liveText : (typeof field.value === "number" ? inspectorNumberFormat().display(field.value) : String(field.value));
    const rawDisplay = field.control === "select"
      ? (field.options?.find(option => option.value === rawValue)?.label ?? rawValue)
      : rawValue;
    return <Row label={field.label}>
      {wrapDriven(<output>{formatWithUnit(rawDisplay, field.unit)}</output>)}</Row>;
  }
  if (field.control === "boolean") {
    return <Row label={field.label}>{wrapDriven(<Toggle disabled={disabled || driven} label={field.label} checked={driven ? liveBool : field.value === true}
      onChange={value => { if (!driven) void onEdit(section, field.id, value); }}/>)}</Row>;
  }
  if (field.control === "select") {
    return <Row label={field.label}>
      {wrapDriven(<SelectField label={field.label} options={field.options ?? []} value={driven ? liveText : String(field.value)} disabled={disabled || driven}
        onChange={value => { if (!driven) void onEdit(section, field.id, value); }}/>)}
    </Row>;
  }
  return <Row label={field.label}>{wrapDriven(field.control === "color"
    ? <ColorPicker onPreview={driven ? undefined : onPreview} label={field.label} value={driven ? liveText : String(field.value)} disabled={disabled || driven}
      onCommit={value => { if (!driven) void onEdit(section, field.id, value); }}/>
    : <TextField onPreview={driven ? undefined : onPreview} label={field.label} size={field.textSize} value={driven ? liveText : String(field.value)} disabled={disabled || driven}
      onCommit={value => { if (!driven) void onEdit(section, field.id, value); }}/>)}</Row>;
}

type CollectionProps = {
  readonly section: string;
  readonly collection: NleInspectorCollection;
  readonly disabled: boolean;
  readonly onEdit: FieldProps["onEdit"];
  readonly onTextEdit?: FieldProps["onTextEdit"];
  readonly onInvoke: (section: string, collection: string, row: string | null, action: string) => void;
};

function RepeatedCollection({ section, collection, disabled, onEdit, onTextEdit, onListEdit }: Omit<CollectionProps, "onInvoke"> & {
  readonly onListEdit: (edit: NleInspectorListEdit) => Promise<void>;
}) {
  const t = useNleT();
  const previousRows = useRef(new Set(collection.rows.map(row => row.id)));
  useEffect(() => { previousRows.current = new Set(collection.rows.map(row => row.id)); }, [collection.rows]);
  const { ordered, order, pending, submit } = useGestureOrder(collection.rows, (row, before) =>
    onListEdit({ kind: "move", row, before: before ?? null }));
  const locked = disabled || collection.listEdits?.editable !== true || pending;
  const { list, startDrag } = useVerticalListDrag<HTMLDivElement>({
    enabled: !locked, order, rowSelector: "[data-inspector-repeat-row]", scrollSelector: ".nle-panel-body", onMove: move,
  });
  function move(from: number, to: number) {
    if (locked || from === to || to < 0 || to >= ordered.length) return;
    submit(ordered[from]!.id, ordered[to > from ? to + 1 : to]?.id);
  }
  return <div ref={list} className="nle-inspector-repeat" role="group" aria-label={collection.label}>
    {ordered.map((row, index) => {
      const title = `${collection.label} ${inspectorNumberFormat().display(index + 1)}`;
      return <div key={row.id} data-inspector-repeat-row="">
        <Section title={title} defaultOpen={index === 0 || !previousRows.current.has(row.id)} nested
          actions={<div className="nle-inspector-repeat-actions">
            <IconButton className="nle-inspector-repeat-grip" label={t("inspector.moveItem", { title })} aria-disabled={locked || ordered.length < 2}
              onPointerDown={event => startDrag(event, index)} onKeyDown={event => {
                if (locked || (event.key !== "ArrowUp" && event.key !== "ArrowDown")) return;
                event.preventDefault();
                move(index, index + (event.key === "ArrowUp" ? -1 : 1));
              }}><GripVertical size={14}/></IconButton>
            <IconButton label={t("inspector.deleteItem", { title })} disabled={locked || ordered.length < 2}
              onClick={() => void onListEdit({ kind: "remove", row: row.id })}><Trash2 size={14}/></IconButton>
            {index === ordered.length - 1 && <IconButton label={t("inspector.addItem", { label: collection.label })} disabled={locked}
              onClick={() => void onListEdit({ kind: "append" })}><Plus size={14}/></IconButton>}
          </div>}>
          {row.fields.map(field => <Field key={field.id} section={section} field={field} disabled={locked}
            onEdit={onEdit} onTextEdit={onTextEdit}/>)}
        </Section>
      </div>;
    })}
  </div>;
}

function RowActions({ actions, disabled, onInvoke }: {
  readonly actions: readonly NleInspectorRowAction[];
  readonly disabled: boolean;
  readonly onInvoke: (action: string) => void;
}) {
  const icons = { trash: Trash2, "arrow-up": ArrowUp, "arrow-down": ArrowDown, plus: Plus };
  return <div className="nle-section-actions">{actions.map(action => {
    const Icon = action.icon === undefined ? undefined : icons[action.icon];
    return Icon !== undefined
    ? <IconButton key={action.id} label={action.label} disabled={disabled || !action.enabled}
      onClick={() => onInvoke(action.id)}><Icon size={15}/></IconButton>
    : <button key={action.id} type="button" className="button" disabled={disabled || !action.enabled}
      onClick={() => onInvoke(action.id)}>{action.label}</button>;
  })}</div>;
}

function SwatchCollection({ section, collection, disabled, onEdit, onInvoke }: CollectionProps) {
  const t = useNleT();
  const [selectedId, setSelectedId] = useState<string>();
  const beforeSample = useRef<ReadonlySet<string> | undefined>(undefined);
  useEffect(() => {
    const previous = beforeSample.current;
    if (previous === undefined) return;
    beforeSample.current = undefined;
    const added = collection.rows.find(row => !previous.has(row.id));
    if (added !== undefined) setSelectedId(added.id);
  }, [collection.rows]);
  const selected = collection.rows.find(row => row.id === selectedId) ?? collection.rows[0];
  const sample = collection.sample;
  return <div className="nle-inspector-collection">
    <div className="nle-inspector-swatches" role="group" aria-label={collection.label}>
      {sample !== undefined && <ColorSample label={sample.label} initialColor={String(sample.value)}
        disabled={disabled || sample.editable !== true} onSample={color => {
        beforeSample.current = new Set(collection.rows.map(row => row.id));
        onEdit(section, sample.id, color);
      }}/>}
      {collection.rows.map(row => {
        const label = `${row.label ?? row.swatch}${row.modified ? t("inspector.modifiedSuffix") : ""}`;
        return <button type="button" className="nle-inspector-swatch" key={row.id}
          aria-label={label} title={label} aria-pressed={row.id === selected?.id} data-modified={row.modified}
          onClick={() => { beforeSample.current = undefined; setSelectedId(row.id); }}>
          <span style={{ backgroundColor: row.swatch }}/>
        </button>;
      })}
      {selected !== undefined && !!selected.actions?.length && <RowActions actions={selected.actions}
        disabled={disabled} onInvoke={action => onInvoke(section, collection.id, selected.id, action)}/>}
    </div>
    {selected !== undefined && <div className="nle-inspector-collection-row" key={selected.id}>
      {selected.fields.map(field => <Field key={field.id} section={section} field={field} disabled={disabled} onEdit={onEdit}/>)}
    </div>}
  </div>;
}

function Collection(props: CollectionProps) {
  const { section, collection, disabled, onEdit, onInvoke } = props;
  if (collection.display === "swatches") return <SwatchCollection {...props}/>;
  return <div className="nle-inspector-collection" data-display={collection.display}>
    <header className="nle-inspector-entry-heading">
      <h4>{collection.label}</h4>
      {!!collection.actions?.length && <RowActions actions={collection.actions} disabled={disabled}
        onInvoke={action => onInvoke(section, collection.id, null, action)}/>}
    </header>
    {collection.rows.map((row, index) => {
      const label = row.label ?? (row.fields.length > 0 ? String(index + 1) : undefined);
      const actions = !!row.actions?.length ? <RowActions actions={row.actions} disabled={disabled}
        onInvoke={action => onInvoke(section, collection.id, row.id, action)}/> : undefined;
      const fields = row.fields.map(field => <Field key={field.id} section={section} field={field} disabled={disabled} onEdit={onEdit} onTextEdit={props.onTextEdit}/>);
      const needsAsset = row.fields.some(field => field.control === "asset-input" && String(field.value ?? "") === "");
      return <div className="nle-inspector-collection-row" key={row.id}>
        {collection.display === "disclosures" ? <Section title={label} actions={actions}
          defaultOpen={index === 0 || needsAsset} nested>{fields}</Section> : <>
          {(label !== undefined || actions !== undefined) && <header className="nle-inspector-entry-heading">
            {label !== undefined && <strong>{label}</strong>}
            {actions}
          </header>}
          {fields}</>}
      </div>;
    })}
  </div>;
}

export type InspectorGestures = InspectorGestureView & {
  readonly previewCurve: (item: string, section: string, curve: string, edit: NleInspectorCurveEdit | undefined) => void;
  readonly previewWheel: (item: string, section: string, edit: NleInspectorColorWheelEdit | undefined) => void;
  readonly submitCurve: (item: string, section: string, curve: string, edit: NleInspectorCurveEdit) => Promise<string | undefined>;
  readonly submitWheel: (item: string, section: string, edit: NleInspectorColorWheelEdit) => Promise<string | undefined>;
};

export type InspectorFormWrites = {
  readonly gestures?: InspectorGestures | undefined;
  readonly onInvoke?: ((item: string, section: string, collection: string, row: string | null, action: string) => void) | undefined;
  readonly onListEdit?: ((item: string, section: string, collection: string, edit: NleInspectorListEdit) => Promise<void>) | undefined;
  readonly onTextEdit?: FieldProps["onTextEdit"];
};

const noopSubscribe = () => () => {};
const readZero = () => 0;

function DrivenToggleRow({
  section,
  label,
  buttons,
  fields,
  disabled,
  onEdit,
}: {
  readonly section: string;
  readonly label: string;
  readonly buttons: NonNullable<NleInspectorSection["toggleRows"]>[number]["buttons"];
  readonly fields: readonly NleInspectorField[];
  readonly disabled: boolean;
  readonly onEdit: FieldProps["onEdit"];
}) {
  const driverCtx = useContext(FieldDriverContext);
  const drivenFields = fields.filter(entry => entry.driver !== undefined);
  const hasDrivers = drivenFields.length > 0 && driverCtx !== undefined;
  const frame = useSyncExternalStore(
    hasDrivers ? driverCtx.playheadClock.subscribe : noopSubscribe,
    hasDrivers ? driverCtx.playheadClock.read : readZero,
  );
  const compTimeSeconds = hasDrivers && driverCtx.fps > 0 ? frame / driverCtx.fps : 0;
  const group = (
    <InspectorButtonGroup
      label={label}
      disabled={disabled}
      buttons={buttons.map(({ field: id, icon }, offset) => {
        const toggle = fields[offset]!;
        const driven = toggle.driver !== undefined;
        const live = driven && driverCtx !== undefined
          ? evaluateFieldDriverValue(toggle.driver!, compTimeSeconds, driverCtx.values, driverCtx.compositionDurationSeconds)
          : undefined;
        const pressed = typeof live === "boolean" ? live : toggle.value === true;
        return {
          id,
          ...(icon === undefined ? {} : { icon }),
          label: toggle.label,
          pressed,
          disabled: toggle.editable !== true || driven,
          onPress: () => { if (!driven) void onEdit(section, id, toggle.value !== true); },
        };
      })}
    />
  );
  return (
    <Row label={label}>
      {drivenFields.length === 0 ? group : (
        <div className="nle-driver-wrap">
          {group}
          {drivenFields.map(entry => (
            <FieldDriverBadge key={entry.id} driver={entry.driver!} label={entry.label} unit={entry.unit} disabled={disabled} inline/>
          ))}
        </div>
      )}
    </Row>
  );
}

type InspectorWrites = {
  readonly gestures: InspectorGestures;
  readonly disabled: boolean;
  readonly onEdit: FieldProps["onEdit"];
  readonly onInvoke: (item: string, section: string, collection: string, row: string | null, action: string) => void;
  readonly onListEdit: (item: string, section: string, collection: string, edit: NleInspectorListEdit) => Promise<void>;
};

export function ProcessInspector({ scene, onProcessEdit, ...writes }: InspectorWrites & {
  readonly scene: NleInspectorScene;
  readonly onProcessEdit: (edit: NleStudioProcessEdit) => void;
}) {
  const t = useNleT();
  const chains = (["picture", "audio"] as const).map(medium => ({
    medium, processes: scene.processes.filter(process => process.medium === medium),
  })).filter(chain => chain.processes.length > 0);
  return <>{chains.map(({ medium, processes }) =>
    <Fragment key={medium}>
      {chains.length > 1 && <h3 className="nle-process-medium">{medium === "picture" ? t("inspector.medium.picture") : t("inspector.medium.audio")}</h3>}
      {processes.map((process, index) => {
        const target = { kind: "item" as const, item: scene.item, medium };
        const address = { item: scene.item, medium, process: process.id };
        const editable = !writes.disabled && process.editable;
        const timing = process.timing;
        const before = processes[index + 2]?.id;
        const maskSection = nlePictureProcessMaskSection(process.id);
        return <InspectorParameterSection key={process.id} title={process.label} item={scene.item} sections={process.sections}
          {...writes} disabled={!editable}
          footer={process.mask !== undefined ? <EffectMaskSection key={`${scene.item}:${process.id}`} section={maskSection}
            mask={process.mask} disabled={!editable} onEdit={edit => writes.onEdit(maskSection, "mask", edit)}/> : undefined}
          actions={<div className="nle-process-actions">
            <Check disabled={!editable} label={t("inspector.enableProcess", { label: process.label })} checked={process.enabled}
              onChange={enabled => onProcessEdit({ kind: "process.update", target, process: process.id, enabled })}/>
            <div className="nle-process-order" role="group" aria-label={t("inspector.reorderProcess", { label: process.label })}>
              <IconButton label={t("inspector.moveProcessUp", { label: process.label })} disabled={!editable || index === 0}
                onClick={() => onProcessEdit({ kind: "process.move", target, process: process.id, before: processes[index - 1]!.id })}><ArrowUp size={14}/></IconButton>
              <IconButton label={t("inspector.moveProcessDown", { label: process.label })} disabled={!editable || index === processes.length - 1}
                onClick={() => onProcessEdit({ kind: "process.move", target, process: process.id, ...(before === undefined ? {} : { before }) })}><ArrowDown size={14}/></IconButton>
            </div>
            <IconButton label={t("inspector.deleteProcess", { label: process.label })} disabled={!editable || process.removable === false}
              onClick={() => onProcessEdit({ kind: "process.remove", target, process: process.id })}><Trash2 size={14}/></IconButton>
          </div>}>
          {timing !== undefined && <Row label={t("inspector.processTiming")}>
            <SelectField label={t("inspector.processTimingAria")} value={timing.edge}
              disabled={!editable || (timing.edge === "mapping" && !timing.canAlign)}
              options={[
                { value: "mapping", label: t("inspector.processTiming.mapping") },
                { value: "start", label: t("inspector.processTiming.start") },
                { value: "end", label: t("inspector.processTiming.end") },
              ]}
              onChange={edge => {
                if (edge === "start" || edge === "end" || edge === "mapping") {
                  onProcessEdit({ kind: "process.timing", ...address, edge });
                }
              }}/>
          </Row>}
          {timing !== undefined && timing.edge !== "mapping" && <Row label={t("inspector.processDuration")}>
            <NumberField label={t("inspector.processDurationAria")} unit="f" whole disabled={!editable}
              value={timing.durationFrames} min={1} max={Number.MAX_SAFE_INTEGER}
              onCommit={durationFrames => onProcessEdit({ kind: "process.timing", ...address, edge: timing.edge, durationFrames })}/>
          </Row>}
          {process.activeRange !== undefined && (
            <ExactTimeRangeField
              label={t("inspector.activeRange")}
              value={process.activeRange}
              disabled={!editable}
              onEdit={activeRange => onProcessEdit({ kind: "process.update", target, process: process.id, activeRange })}
            />
          )}
        </InspectorParameterSection>;
      })}
    </Fragment>)}</>;
}

function matchesAssetKind(entry: NleStudioMediaEntry, kinds: readonly string[] | undefined): boolean {
  if (kinds === undefined || kinds.length === 0) return true;
  if (kinds.includes(entry.kind)) return true;
  if (entry.kind === "picture" && entry.pictureKind === "constant" && kinds.includes("image")) return true;
  if ((entry.kind === "picture" || entry.kind === "audiovisual") && entry.pictureKind === "signal" && kinds.includes("video")) return true;
  if (entry.kind === "audiovisual" && kinds.includes("audio")) return true;
  return false;
}

function acceptForAssetKinds(kinds: readonly string[] | undefined): string | undefined {
  if (kinds === undefined || kinds.length === 0) return undefined;
  const parts: string[] = [];
  for (const kind of kinds) {
    switch (kind) {
      case "image": parts.push("image/*"); break;
      case "video": parts.push("video/*"); break;
      case "audio": parts.push("audio/*"); break;
      case "lut": parts.push(".cube"); break;
      case "font": parts.push(".woff2,.woff,.ttf,.otf"); break;
      case "lottie": parts.push(".lottie,.json"); break;
      case "model-3d": parts.push(".glb,.gltf"); break;
      case "data": parts.push(".json,.csv,.srt,.vtt"); break;
    }
  }
  return parts.length > 0 ? parts.join(",") : undefined;
}

function InlineAssetInput({ section, field, disabled, onEdit }: Pick<FieldProps, "section" | "field" | "disabled" | "onEdit">) {
  const t = useNleT();
  const client = useNleClient();
  const assets = useContext(ProjectAssetsContext);
  const uploadRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const options = assets.filter(entry => entry.state === "available" && matchesAssetKind(entry, field.assetKinds));
  const selected = String(field.value ?? "");
  const canEdit = !disabled && !uploading && field.editable === true;
  const accept = acceptForAssetKinds(field.assetKinds);
  const handleImport = async (file: File) => {
    setUploading(true);
    try {
      const imported = await client.importMedia(file, undefined);
      await onEdit(section, field.id, imported.reference.path);
    } finally {
      setUploading(false);
    }
  };
  return <Row label={field.label}>
    <div className="nle-driver-wrap">
      <SelectField label={field.label} size="long" disabled={!canEdit}
        value={selected} onChange={value => void onEdit(section, field.id, value)}
        options={[
          { value: "", label: t("inspector.notSelected") },
          ...(selected !== "" && !options.some(entry => entry.id === selected)
            ? [{ value: selected, label: selected }] : []),
          ...options.map(entry => ({ value: entry.id, label: entry.name })),
        ]}/>
      {field.editable === true && <>
        <IconButton label={t("bin.media.import")} disabled={!canEdit} onClick={() => uploadRef.current?.click()}>
          <Upload size={13}/>
        </IconButton>
        <input ref={uploadRef} type="file" hidden accept={accept} onChange={event => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file !== undefined) void handleImport(file);
        }}/>
      </>}
    </div>
  </Row>;
}

type InspectorSectionProps = Pick<InspectorWrites, "disabled" | "onEdit"> & InspectorFormWrites & {
  readonly item: string;
  readonly sections: readonly NleInspectorSection[];
};

type InspectorFieldProps = Omit<InspectorSectionProps, "sections">;

export function InspectorSectionFields({ item, section, disabled, onEdit, onTextEdit, onInvoke, onListEdit, gestures }: InspectorFieldProps & {
  readonly section: NleInspectorSection;
}) {
  const renderField = (field: NleInspectorField, index: number) => {
    const toggleRow = section.toggleRows?.find(row => row.buttons.some(button => button.field === field.id));
    if (toggleRow !== undefined) {
      if (toggleRow.buttons[0]?.field !== field.id) return null;
      const rowFields = toggleRow.buttons.map((_, offset) => section.fields[index + offset]!);
      return <DrivenToggleRow key={field.id} section={section.id} label={toggleRow.label}
        buttons={toggleRow.buttons} fields={rowFields} disabled={disabled} onEdit={onEdit}/>;
    }
    const pair = section.pairs?.find(candidate => candidate.fields.includes(field.id));
    if (pair === undefined) return <Field key={field.id} section={section.id} field={field} disabled={disabled}
      onEdit={onEdit} onTextEdit={onTextEdit}/>;
    if (pair.fields[0] !== field.id) return null;
    return <NumericPair key={field.id} label={pair.label} section={section.id}
      fields={[field, section.fields[index + 1]!]} prefixes={pair.prefixes} disabled={disabled} onEdit={onEdit}/>;
  };
  return <>
    {section.collections?.filter(collection => collection.display === "timed-text").map(collection =>
      <TimedTextCollection key={JSON.stringify([item, collection.id])} collection={collection} section={section.id}
        disabled={disabled} onEdit={onEdit} onTextEdit={onTextEdit}
        onInvoke={onInvoke === undefined ? undefined : (row, action) => onInvoke(item, section.id, collection.id, row, action)}/>)}
    {section.fields.map((field, index) => {
      const group = section.groups?.find(candidate => candidate.fields.includes(field.id));
      if (group === undefined) return renderField(field, index);
      if (group.fields[0] !== field.id) return null;
      return <Section key={group.id} title={group.label} defaultOpen={group.collapsed !== true} nested>
        {section.fields.slice(index, index + group.fields.length).map((entry, offset) => renderField(entry, index + offset))}
      </Section>;
    })}
    {gestures !== undefined && section.curvePlot !== undefined && <CurvePlot plot={section.curvePlot} {...gestures}
      onPreview={(curve, edit) => gestures.previewCurve(item, section.id, curve, edit)}
      onEdit={(curve, edit) => gestures.submitCurve(item, section.id, curve, edit)}/>}
    {gestures !== undefined && section.colorWheels !== undefined && <ColorWheels value={section.colorWheels} {...gestures}
      onPreview={edit => gestures.previewWheel(item, section.id, edit)}
      onEdit={edit => gestures.submitWheel(item, section.id, edit)}/>}
    {section.collections?.filter(collection => collection.display !== "timed-text").map(collection =>
      collection.listEdits !== undefined && onListEdit !== undefined
        ? <RepeatedCollection key={JSON.stringify([item, collection.id])} section={section.id}
          collection={collection} disabled={disabled} onEdit={onEdit} onTextEdit={onTextEdit}
          onListEdit={edit => onListEdit(item, section.id, collection.id, edit)}/>
        : onInvoke !== undefined && <Collection key={collection.id} section={section.id}
          collection={collection} disabled={disabled} onEdit={onEdit} onTextEdit={onTextEdit}
          onInvoke={(section, collection, row, action) => onInvoke(item, section, collection, row, action)}/>)}
  </>;
}

export function InspectorSections({ sections, ...writes }: InspectorSectionProps) {
  return <>{sections.map(section => {
    const key = `${writes.item}:${section.id}`;
    const fields = <InspectorSectionFields section={section} {...writes}/>;
    return section.label === undefined ? <div className="nle-section" key={key}><div className="nle-section-content">{fields}</div></div>
      : <Section title={section.label} defaultOpen={section.collapsed !== true} key={key}>{fields}</Section>;
  })}</>;
}

export function InspectorParameterSection({ title, actions, children, footer, sections, nested, ...writes }: InspectorSectionProps & {
  readonly title: string;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
  readonly footer?: ReactNode;
  readonly nested?: boolean | undefined;
}) {
  const hasBody = children !== undefined || sections.length > 0 || footer !== undefined;
  if (!hasBody) {
    return (
      <section className="nle-section" data-nested={nested || undefined}>
        <header className="nle-section-header">
          <span className="nle-section-title"><span>{title}</span></span>
          {actions !== undefined && <div className="nle-section-actions">{actions}</div>}
        </header>
      </section>
    );
  }
  return <Section title={title} actions={actions} {...(nested === undefined ? {} : { nested })}>
    {children}
    {sections.map(section => {
      const key = `${writes.item}:${section.id}`;
      const body = <InspectorSectionFields section={section} {...writes}/>;
      return section.label === undefined ? <Fragment key={key}>{body}</Fragment>
        : <Section key={key} title={section.label} defaultOpen={section.collapsed !== true} nested>{body}</Section>;
    })}
    {footer}
  </Section>;
}

export function AdjustBlendInspector({ item, sections, adjustMask, disabled, onEdit }: Pick<InspectorSectionProps, "item" | "sections" | "disabled" | "onEdit"> & {
  readonly adjustMask?: NleInspectorEffectMask | undefined;
}) {
  const t = useNleT();
  const adjustSection = sections.find(section => section.id === nlePictureInspectorSections.adjust);
  if (adjustSection === undefined) return null;
  const fields = new Map(adjustSection.fields.map(field => [field.id, field]));
  const opacity = fields.get("opacity");
  const blendMode = fields.get("blendMode");
  const modified = (opacity !== undefined && Number(opacity.value) < 100)
    || (blendMode !== undefined && String(blendMode.value) !== "normal")
    || (adjustMask !== undefined && adjustMask.kind !== "none");
  return <Section title={t("inspector.blend")} defaultOpen={modified}>
    {opacity !== undefined && <Field section={adjustSection.id} field={opacity} disabled={disabled} onEdit={onEdit}/>}
    {blendMode !== undefined && <Field section={adjustSection.id} field={blendMode} disabled={disabled} onEdit={onEdit}/>}
    {adjustMask !== undefined && <EffectMaskSection key={item} section={adjustSection.id} mask={adjustMask}
      disabled={disabled} onEdit={edit => onEdit(adjustSection.id, "mask", edit)}/>}
  </Section>;
}

export function isPictureInspectorSection(section: NleInspectorSection): boolean {
  return section.id === nlePictureInspectorSections.frame
    || section.id === nlePictureInspectorSections.transform
    || section.id === nlePictureInspectorSections.adjust
    || section.id === nlePictureInspectorSections.timing;
}

function pictureFocusAxis(frame: NlePictureFrame | undefined, picture: NlePictureExtent | undefined) {
  if (frame === undefined || picture === undefined || frame.fit === "fill") return;
  const content = fitNlePictureContent(frame, picture);
  const differs = (extent: number, fitted: number) => Math.abs(extent - fitted) > Math.max(extent, fitted) * Number.EPSILON * 8;
  if (differs(frame.width, content.width)) return "contentX";
  if (differs(frame.height, content.height)) return "contentY";
}

export function PictureInspector({ sections, alignment, frame, pictureExtent, disabled, onEdit }: InspectorSectionProps & {
  readonly alignment?: ReactNode;
  readonly frame?: NlePictureFrame | undefined;
  readonly pictureExtent?: NlePictureExtent | undefined;
}) {
  const preview = useContext(InspectorDraftContext);
  const frameSection = sections.find(section => section.id === nlePictureInspectorSections.frame);
  const transformSection = sections.find(section => section.id === nlePictureInspectorSections.transform);
  if (frameSection === undefined && transformSection === undefined) return null;
  const frameFields = new Map(frameSection?.fields.map(field => [field.id, field]));
  const transformFields = new Map(transformSection?.fields.map(field => [field.id, field]));
  const focusAxis = pictureFocusAxis(frame, pictureExtent);
  const dynamicFraming = frame === undefined || pictureExtent === undefined
    || frameFields.get("width")?.driver !== undefined
    || frameFields.get("height")?.driver !== undefined
    || frameFields.get("cropLeft")?.driver !== undefined
    || frameFields.get("cropTop")?.driver !== undefined
    || frameFields.get("cropRight")?.driver !== undefined
    || frameFields.get("cropBottom")?.driver !== undefined;
  const focusFields = [frameFields.get("contentX"), frameFields.get("contentY")].filter(
    (candidate): candidate is NleInspectorField => {
      if (candidate?.control !== "number") return false;
      if (dynamicFraming) return true;
      if (candidate.id === focusAxis) return true;
      return candidate.driver !== undefined || Math.abs(Number(candidate.value) - 0.5) > 1e-4;
    },
  );
  const field = (section: NleInspectorSection | undefined, map: ReadonlyMap<string, NleInspectorField>, id: string) => {
    const value = map.get(id);
    if (section !== undefined && value !== undefined) {
      return <Field section={section.id} field={value} disabled={disabled} onEdit={onEdit}/>;
    }
  };
  const pair = (label: string, section: string, left: NleInspectorField | undefined, right: NleInspectorField | undefined,
    leftPrefix: string, rightPrefix: string) =>
    left?.control === "number" && right?.control === "number" &&
    <NumericPair label={label} section={section} fields={[left, right]} prefixes={[leftPrefix, rightPrefix]}
      disabled={disabled} onEdit={onEdit}/>;
  const t = useNleT();
  const isModifiedNumber = (entry: NleInspectorField | undefined, baseline: number) =>
    entry !== undefined && (entry.driver !== undefined || Math.abs(Number(entry.value) - baseline) > 1e-4);
  const hasBlend = transformFields.get("opacity") !== undefined || transformFields.get("blendMode") !== undefined;
  const blendModified = isModifiedNumber(transformFields.get("opacity"), 100)
    || (transformFields.get("blendMode") !== undefined && (
      transformFields.get("blendMode")!.driver !== undefined || String(transformFields.get("blendMode")!.value) !== "normal"
    ));
  const hasMotionBlur = transformFields.get("motionBlur") !== undefined;
  const motionBlurModified = transformFields.get("motionBlur")?.value === true
    || transformFields.get("motionBlur")?.driver !== undefined;
  const has3d = transformFields.get("z") !== undefined
    || transformFields.get("rotationX") !== undefined || transformFields.get("rotationY") !== undefined;
  const is3dModified = isModifiedNumber(transformFields.get("z"), 0)
    || isModifiedNumber(transformFields.get("rotationX"), 0)
    || isModifiedNumber(transformFields.get("rotationY"), 0)
    || isModifiedNumber(transformFields.get("perspective"), DEFAULT_NLE_PERSPECTIVE)
    || transformFields.get("backfaceVisible")?.value === false
    || transformFields.get("backfaceVisible")?.driver !== undefined;
  const hasCrop = frameSection !== undefined && (
    frameFields.get("cropLeft") !== undefined || frameFields.get("cropTop") !== undefined
    || frameFields.get("cropRight") !== undefined || frameFields.get("cropBottom") !== undefined
  );
  const cropModified = isModifiedNumber(frameFields.get("cropLeft"), 0)
    || isModifiedNumber(frameFields.get("cropTop"), 0)
    || isModifiedNumber(frameFields.get("cropRight"), 0)
    || isModifiedNumber(frameFields.get("cropBottom"), 0);
  const anchorX = transformFields.get("anchorX");
  const anchorY = transformFields.get("anchorY");
  const anchorModified = isModifiedNumber(anchorX, 50) || isModifiedNumber(anchorY, 50);
  return <Section title={t("inspector.space")}>
    {transformSection !== undefined && pair(t("inspector.position"), transformSection.id, transformFields.get("x"), transformFields.get("y"), "X", "Y")}
    {alignment}
    {frameSection !== undefined && pair(t("inspector.size"), frameSection.id, frameFields.get("width"), frameFields.get("height"), "W", "H")}
    {transformSection !== undefined && <>
      {pair(t("inspector.scale"), transformSection.id, transformFields.get("scaleX"), transformFields.get("scaleY"), "X", "Y")}
      {field(transformSection, transformFields, "rotationZ")}
      {field(transformSection, transformFields, "mirrored")}
    </>}
    {frameSection !== undefined && <>
      {field(frameSection, frameFields, "fit")}
      {focusFields.map(focus => (
        <DrivenRangeField key={focus.id}
          driver={focus.driver === undefined ? undefined : { ...focus.driver, display: "percent" }}
          label={focus.id === "contentX" ? t("inspector.contentAlignX") : t("inspector.contentAlignY")}
          value={Number(focus.value) * 100} unit="%" range={{ minimum: 0, maximum: 100 }} slider={{ origin: 50 }}
          disabled={disabled}
          {...(focus.driver === undefined
            ? { onPreview: value => preview?.(frameSection.id, focus.id, value === undefined ? undefined : value / 100) }
            : {})}
          onCommit={focus.editable ? value => onEdit(frameSection.id, focus.id, value / 100) : undefined}/>
      ))}
    </>}
    {transformSection !== undefined && <>
      {field(transformSection, transformFields, "parent")}
      {has3d && <Section title={t("inspector.perspective3d")} defaultOpen={is3dModified} nested>
        {field(transformSection, transformFields, "z")}
        {pair(t("inspector.perspective3d"), transformSection.id, transformFields.get("rotationX"), transformFields.get("rotationY"), "X", "Y")}
        {field(transformSection, transformFields, "perspective")}
        {field(transformSection, transformFields, "backfaceVisible")}
      </Section>}
      {hasBlend && <Section title={t("inspector.blend")} defaultOpen={blendModified} nested>
        {field(transformSection, transformFields, "opacity")}
        {field(transformSection, transformFields, "blendMode")}
      </Section>}
      {hasMotionBlur && <Section title={t("inspector.motionBlur")} defaultOpen={motionBlurModified} nested>
        {field(transformSection, transformFields, "motionBlur")}
        {field(transformSection, transformFields, "shutterAngle")}
        {field(transformSection, transformFields, "shutterAnchor")}
      </Section>}
    </>}
    {hasCrop && <Section title={t("inspector.crop")} defaultOpen={cropModified} nested>
      {pair(t("inspector.cropHorizontal"), frameSection.id, frameFields.get("cropLeft"), frameFields.get("cropRight"), t("inspector.cropLeft.short"), t("inspector.cropRight.short"))}
      {pair(t("inspector.cropVertical"), frameSection.id, frameFields.get("cropTop"), frameFields.get("cropBottom"), t("inspector.cropTop.short"), t("inspector.cropBottom.short"))}
    </Section>}
    {transformSection !== undefined && anchorX !== undefined && anchorY !== undefined && (
      <Section title={t("inspector.anchor")} defaultOpen={anchorModified} nested>
        {pair(t("inspector.pivot"), transformSection.id, anchorX, anchorY, "X", "Y")}
      </Section>
    )}
  </Section>;
}

function isPackageParameterSection({ owner }: NleInspectorSection): boolean {
  return owner.kind === "component";
}

export function ItemInspector({ sections, parameterTitle, details, ...writes }: InspectorSectionProps & {
  readonly parameterTitle?: string | undefined;
  readonly details?: ReactNode;
}) {
  const parameters = sections.filter(isPackageParameterSection);
  if (parameterTitle === undefined) {
    return <><InspectorSections sections={sections} {...writes}/>{details}</>;
  }
  return <>
    {parameters.length > 0 && <InspectorParameterSection title={parameterTitle} sections={parameters} {...writes}/>}
    <InspectorSections sections={sections.filter(section => !isPackageParameterSection(section))} {...writes}/>
    {details}
  </>;
}
