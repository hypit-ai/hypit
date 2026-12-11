import { fitNlePictureContent, type NlePictureExtent, type NlePictureLayout, type NleTrackRole } from "@hypit/nle";
import type { NleInspectorCollection, NleInspectorColorWheelEdit, NleInspectorCurveEdit, NleInspectorField, NleInspectorListEdit, NleInspectorRowAction, NleInspectorScene, NleInspectorSection, NleInspectorTextEdit, NleInspectorTimeRange, NleInspectorValue, NleParameterSourceEdit } from "@hypit/nle/surface";
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import { nlePictureInspectorSections } from "@hypit/nle/surface";
import { ArrowDown, ArrowUp, GripVertical, Plus, Trash2 } from "lucide-react";
import { createContext, Fragment, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import type { NleStudioComponentInputsProjection, NleStudioMediaEntry, NleStudioProcessEdit } from "@hypit/nle/session/protocol";
import { IconButton } from "./common.js";
import { InspectorDraftContext } from "./draft-context.js";
import { ColorPicker } from "./ColorPicker.js";
import { ColorSample } from "./ColorSample.js";
import { CurvePlot } from "./CurvePlot.js";
import { ColorWheels } from "./ColorWheels.js";
import { ExactTimeField, ExactTimeRangeField } from "./ExactTimeField.js";
import { FontPicker } from "./FontPicker.js";
import { useNleT } from "./i18n.js";
import { InspectorButtonGroup } from "./InspectorButtonGroup.js";
import type { InspectorGestureView } from "./inspector-gestures.js";
import { Check, MultilineField, NumberField, RangeField, Row, Section, SelectField, TextField, Toggle } from "./controls.js";
import { ParameterSourcePicker } from "./ParameterSourcePicker.js";
import { TimedTextCollection } from "./TimedTextCollection.js";
import { inspectorNumberFormat } from "./number-format.js";
import { useGestureOrder } from "./useGestureOrder.js";
import { useVerticalListDrag } from "./useVerticalListDrag.js";

type FieldProps = {
  readonly section: string;
  readonly field: NleInspectorField;
  readonly disabled: boolean;
  readonly commitEqualInput?: boolean | undefined;
  readonly onEdit: (section: string, field: string, value: NleInspectorValue | NleParameterSourceEdit) => void | Promise<void>;
  readonly onTextEdit?: ((section: string, field: string, edit: NleInspectorTextEdit) => void) | undefined;
};

function NumericField({ section, field, disabled, onEdit, prefix, commitEqualInput }: FieldProps & { readonly prefix?: string }) {
  const preview = useContext(InspectorDraftContext);
  return <NumberField onPreview={value => preview?.(section, field.id, value)} disabled={disabled} label={field.label} value={Number(field.value)} unit={field.unit}
    commitEqualInput={commitEqualInput}
    {...(prefix === undefined ? {} : { prefix })}
    {...(field.minimum === undefined ? {} : { min: field.minimum })}
    {...(field.maximum === undefined ? {} : { max: field.maximum })}
    {...(field.step === undefined ? {} : { step: field.step })}
    onCommit={field.editable ? value => onEdit(section, field.id, value) : undefined}/>;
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
  const onPreview = (value: import("@hypit/nle/surface").NleInspectorEditValue | undefined) => preview?.(section, field.id, value);
  if (field.mediaSlot !== undefined) return <InlineMediaInput slot={field.mediaSlot} label={field.label} locked={disabled}/>;
  if (field.control === "asset-input") return <InlineAssetInput section={section} field={field} disabled={disabled} onEdit={onEdit}/>;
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
  if (field.control === "font-stack") return <Row label={field.label}>
    <FontPicker label={field.label} sources={Array.isArray(field.value) ? field.value : []} disabled={disabled || !field.editable}
      onChange={sources => onEdit(section, field.id, sources)}/>
  </Row>;
  if (field.control === "multiline") return <MultilineField onPreview={onPreview} label={field.label} value={String(field.value)} disabled={disabled}
    onCommit={field.editable && onTextEdit !== undefined ? edit => onTextEdit(section, field.id, edit) : undefined}/>;
  if (field.control === "number" && field.slider !== undefined && field.minimum !== undefined && field.maximum !== undefined) {
    return <RangeField onPreview={onPreview} label={field.label} value={Number(field.value)} unit={field.unit} slider={field.slider}
      range={{ minimum: field.minimum, maximum: field.maximum }}
      {...(field.step === undefined ? {} : { step: field.step })}
      disabled={disabled} onCommit={field.editable ? value => onEdit(section, field.id, value) : undefined}/>;
  }
  if (field.control === "number") return <Row label={field.label}>
    <NumericField section={section} field={field} disabled={disabled} onEdit={onEdit} commitEqualInput={commitEqualInput}/>
  </Row>;
  if (field.control === "select" && field.display === "segments") return <Row label={field.label}>
    <InspectorButtonGroup label={field.label} disabled={disabled || field.editable !== true}
      buttons={(field.options ?? []).map(option => ({
        id: option.value, label: option.label, icon: option.icon, pressed: field.value === option.value,
        onPress: () => { if (field.value !== option.value) void onEdit(section, field.id, option.value); },
      }))}/>
  </Row>;
  if (field.editable !== true || field.control === "readout") {
    const value = typeof field.value === "number" ? inspectorNumberFormat().display(field.value) : String(field.value);
    return <Row label={field.label}>
      <output>{value}{field.unit === undefined ? "" : ` ${field.unit}`}</output></Row>;
  }
  if (field.control === "boolean") {
    return <Row label={field.label}><Toggle disabled={disabled} label={field.label} checked={field.value === true} onChange={value => onEdit(section, field.id, value)}/></Row>;
  }
  if (field.control === "select") {
    return <Row label={field.label}>
      <SelectField label={field.label} options={field.options ?? []} value={String(field.value)} disabled={disabled}
        onChange={value => onEdit(section, field.id, value)}/>
    </Row>;
  }
  return <Row label={field.label}>{field.control === "color"
    ? <ColorPicker onPreview={onPreview} label={field.label} value={String(field.value)} disabled={disabled}
      onCommit={value => onEdit(section, field.id, value)}/>
    : <TextField onPreview={onPreview} label={field.label} size={field.textSize} value={String(field.value)} disabled={disabled}
      onCommit={value => onEdit(section, field.id, value)}/>}</Row>;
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
  const component = useContext(ComponentMediaContext)?.component;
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
      const fields = row.fields.map(field => <Field key={field.id} section={section} field={field} disabled={disabled} onEdit={onEdit}/>);
      const needsMedia = row.fields.some(field => field.mediaSlot !== undefined
        && component?.inputs.find(input => input.slot === field.mediaSlot)?.media === undefined);
      return <div className="nle-inspector-collection-row" key={row.id}>
        {collection.display === "disclosures" ? <Section title={label} actions={actions}
          defaultOpen={index === 0 || needsMedia} nested>{fields}</Section> : <>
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
  readonly submitCurve: (item: string, section: string, curve: string, edit: NleInspectorCurveEdit) => Promise<number | undefined>;
  readonly submitWheel: (item: string, section: string, edit: NleInspectorColorWheelEdit) => Promise<number | undefined>;
};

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
        const address = { item: scene.item, medium, process: process.id };
        const editable = !writes.disabled && process.editable;
        const timing = process.timing;
        const before = processes[index + 2]?.id;
        return <InspectorParameterSection key={process.id} title={process.label} item={scene.item} sections={process.sections}
          {...writes} disabled={!editable} actions={<div className="nle-process-actions">
            <Check disabled={!editable} label={t("inspector.enableProcess", { label: process.label })} checked={process.enabled}
              onChange={enabled => onProcessEdit({ kind: "process.enable", ...address, enabled })}/>
            <div className="nle-process-order" role="group" aria-label={t("inspector.reorderProcess", { label: process.label })}>
              <IconButton label={t("inspector.moveProcessUp", { label: process.label })} disabled={!editable || index === 0}
                onClick={() => onProcessEdit({ kind: "process.move", ...address, before: processes[index - 1]!.id })}><ArrowUp size={14}/></IconButton>
              <IconButton label={t("inspector.moveProcessDown", { label: process.label })} disabled={!editable || index === processes.length - 1}
                onClick={() => onProcessEdit({ kind: "process.move", ...address, ...(before === undefined ? {} : { before }) })}><ArrowDown size={14}/></IconButton>
            </div>
            <IconButton label={t("inspector.deleteProcess", { label: process.label })} disabled={!editable}
              onClick={() => onProcessEdit({ kind: "process.remove", ...address })}><Trash2 size={14}/></IconButton>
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
        </InspectorParameterSection>;
      })}
    </Fragment>)}</>;
}

type ComponentMedia = {
  readonly component: NleStudioComponentInputsProjection;
  readonly media: readonly NleStudioMediaEntry[];
  readonly disabled: boolean;
  readonly onMedia: (item: string, slot: string, media: string) => void;
};

export const ProjectAssetsContext = createContext<readonly NleStudioMediaEntry[]>([]);

function matchesAssetKind(entry: NleStudioMediaEntry, kinds: readonly string[] | undefined): boolean {
  if (kinds === undefined || kinds.length === 0) return true;
  if (kinds.includes(entry.kind)) return true;
  if (entry.kind === "picture" && entry.pictureKind === "constant" && kinds.includes("image")) return true;
  if ((entry.kind === "picture" || entry.kind === "audiovisual") && entry.pictureKind === "signal" && kinds.includes("video")) return true;
  if (entry.kind === "audiovisual" && kinds.includes("audio")) return true;
  return false;
}

function InlineAssetInput({ section, field, disabled, onEdit }: Pick<FieldProps, "section" | "field" | "disabled" | "onEdit">) {
  const t = useNleT();
  const assets = useContext(ProjectAssetsContext);
  const options = assets.filter(entry => entry.state === "available" && matchesAssetKind(entry, field.assetKinds));
  const selected = String(field.value ?? "");
  const [dragOver, setDragOver] = useState(false);
  const canEdit = !disabled && field.editable === true;
  return <Row label={field.label}>
    <div className={dragOver ? "nle-asset-slot is-drag-over" : "nle-asset-slot"}
      data-asset-slot-kinds={field.assetKinds?.join(",") ?? ""}
      onDragOver={event => {
        if (!canEdit) return;
        const assetId = event.dataTransfer.getData("application/x-hypit-asset") || event.dataTransfer.getData("text/plain");
        if (assetId && !options.some(entry => entry.id === assetId)) return;
        event.preventDefault();
        setDragOver(true);
      }}
      onDragLeave={() => setDragOver(false)}
      onDrop={event => {
        setDragOver(false);
        if (!canEdit) return;
        const assetId = event.dataTransfer.getData("application/x-hypit-asset") || event.dataTransfer.getData("text/plain");
        if (!assetId) return;
        const match = options.find(entry => entry.id === assetId);
        if (match === undefined) return;
        event.preventDefault();
        void onEdit(section, field.id, match.id);
      }}>
      <SelectField label={field.label} size="long" disabled={!canEdit}
        value={selected} onChange={value => void onEdit(section, field.id, value)}
        options={[
          { value: "", label: t("inspector.notSelected") },
          ...(selected !== "" && !options.some(entry => entry.id === selected)
            ? [{ value: selected, label: selected }] : []),
          ...options.map(entry => ({ value: entry.id, label: entry.name })),
        ]}/>
    </div>
  </Row>;
}

const ComponentMediaContext = createContext<ComponentMedia | undefined>(undefined);

function InlineMediaInput({ slot, label, locked = false }: { readonly slot: string; readonly label: string; readonly locked?: boolean }) {
  const t = useNleT();
  const source = useContext(ComponentMediaContext);
  const input = source?.component.inputs.find(entry => entry.slot === slot);
  if (source === undefined || input === undefined) return null;
  const { component, media, disabled, onMedia } = source;
  const options = media.filter(entry => entry.state === "available" && (
    input.picture === undefined || (entry.pictureKind !== undefined
      && (input.picture === "any" || entry.pictureKind === input.picture))
  ) && (input.audio !== true || entry.kind === "audio" || entry.kind === "audiovisual"));
  const selected = input.media ?? "";
  return <Row label={label}>
    <SelectField label={label} size="long" disabled={locked || disabled || !component.editable}
      value={selected} onChange={value => onMedia(component.item, slot, value)}
      options={[
        { value: "", label: input.required ? t("inspector.requiredUnbound") : t("inspector.unbound") },
        ...(input.media !== undefined && !options.some(entry => entry.id === selected)
          ? [{ value: selected, label: selected }] : []),
        ...options.map(entry => ({ value: entry.id, label: entry.name })),
      ]}/>
  </Row>;
}

type InspectorSectionProps = Pick<InspectorWrites, "disabled" | "onEdit"> & Partial<Pick<InspectorWrites, "gestures" | "onInvoke" | "onListEdit">> & {
  readonly item: string;
  readonly sections: readonly NleInspectorSection[];
  readonly onTextEdit?: FieldProps["onTextEdit"];
};

type InspectorFieldProps = Omit<InspectorSectionProps, "sections">;

export function InspectorSectionFields({ item, section, disabled, onEdit, onTextEdit, onInvoke, onListEdit, gestures }: InspectorFieldProps & {
  readonly section: NleInspectorSection;
}) {
  const renderField = (field: NleInspectorField, index: number) => {
    const toggleRow = section.toggleRows?.find(row => row.buttons.some(button => button.field === field.id));
    if (toggleRow !== undefined) {
      if (toggleRow.buttons[0]?.field !== field.id) return null;
      return <Row key={field.id} label={toggleRow.label}>
        <InspectorButtonGroup label={toggleRow.label} disabled={disabled}
          buttons={toggleRow.buttons.map(({ field: id, icon }, offset) => {
            const toggle = section.fields[index + offset]!;
            return { id, icon, label: toggle.label, pressed: toggle.value === true, disabled: toggle.editable !== true,
              onPress: () => void onEdit(section.id, id, toggle.value !== true) };
          })}/>
      </Row>;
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
          collection={collection} disabled={disabled} onEdit={onEdit}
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

export function InspectorParameterSection({ title, actions, children, sections, ...writes }: InspectorSectionProps & {
  readonly title: string;
  readonly actions?: ReactNode;
  readonly children?: ReactNode;
}) {
  const t = useNleT();
  return <Section title={title} actions={actions}>
    {children}
    {children === undefined && sections.length === 0 && <p className="nle-inspector-readout">{t("inspector.noParameters")}</p>}
    {sections.map(section => {
      const key = `${writes.item}:${section.id}`;
      const body = <InspectorSectionFields section={section} {...writes}/>;
      return section.label === undefined ? <Fragment key={key}>{body}</Fragment>
        : <Section key={key} title={section.label} defaultOpen={section.collapsed !== true} nested>{body}</Section>;
    })}
  </Section>;
}

export function isPictureInspectorSection(section: NleInspectorSection): boolean {
  return Object.values(nlePictureInspectorSections).some(id => id === section.id);
}

function pictureFocusAxis(layout: NlePictureLayout | undefined, picture: NlePictureExtent | undefined) {
  if (layout === undefined || picture === undefined || layout.fit === "fill") return;
  const content = fitNlePictureContent(layout, picture);
  const differs = (frame: number, fitted: number) => Math.abs(frame - fitted) > Math.max(frame, fitted) * Number.EPSILON * 8;
  if (differs(layout.width, content.width)) return "contentX";
  if (differs(layout.height, content.height)) return "contentY";
}

export function PictureInspector({ sections, alignment, layout, pictureExtent, linkedLayoutCount, disabled, onEdit }: InspectorSectionProps & {
  readonly alignment?: ReactNode;
  readonly layout?: NlePictureLayout | undefined;
  readonly pictureExtent?: NlePictureExtent | undefined;
  readonly linkedLayoutCount?: number | undefined;
}) {
  const placement = sections.find(section => section.id === nlePictureInspectorSections.placement);
  const crop = sections.find(section => section.id === nlePictureInspectorSections.crop);
  if (placement === undefined && crop === undefined) return null;
  const placementFields = new Map(placement?.fields.map(field => [field.id, field]));
  const cropFields = new Map(crop?.fields.map(field => [field.id, field]));
  const focusAxis = pictureFocusAxis(layout, pictureExtent);
  const focus = focusAxis === undefined ? undefined : placementFields.get(focusAxis);
  const field = (id: string) => {
    const value = placementFields.get(id);
    if (placement !== undefined && value !== undefined) {
      return <Field section={placement.id} field={value} disabled={disabled} onEdit={onEdit} commitEqualInput={linkedLayoutCount !== undefined}/>;
    }
  };
  const pair = (label: string, section: string, left: NleInspectorField | undefined, right: NleInspectorField | undefined,
    leftPrefix: string, rightPrefix: string) => left?.control === "number" && right?.control === "number" &&
    <NumericPair label={label} section={section} fields={[left, right]} prefixes={[leftPrefix, rightPrefix]}
      disabled={disabled} onEdit={onEdit} commitEqualInput={section === placement?.id && linkedLayoutCount !== undefined}/>;
  const t = useNleT();
  const hasBlend = placementFields.get("opacity") !== undefined || placementFields.get("blendMode") !== undefined;
  const has3d = placementFields.get("rotationX") !== undefined || placementFields.get("rotationY") !== undefined;
  const anchorX = placementFields.get("anchorX");
  const anchorY = placementFields.get("anchorY");
  return <Section title={t("inspector.space")}>
    {placement !== undefined && <>
      {pair(t("inspector.position"), placement.id, placementFields.get("x"), placementFields.get("y"), "X", "Y")}
      {alignment}
      {pair(t("inspector.size"), placement.id, placementFields.get("width"), placementFields.get("height"), "W", "H")}
      {field("rotationZ")}
      {field("mirrored")}
      {field("fit")}
      {focus?.control === "number" && <RangeField key={focus.id}
        label={focus.id === "contentX" ? t("inspector.contentAlignX") : t("inspector.contentAlignY")}
        value={Number(focus.value) * 100} unit="%" range={{ minimum: 0, maximum: 100 }} slider={{ origin: 50 }}
        disabled={disabled} commitEqualInput={linkedLayoutCount !== undefined}
        onCommit={focus.editable ? value => onEdit(placement.id, focus.id, value / 100) : undefined}/>}
      {has3d && <Section title={t("inspector.perspective3d")} defaultOpen={false} nested>
        {pair(t("inspector.perspective3d"), placement.id, placementFields.get("rotationX"), placementFields.get("rotationY"), "X", "Y")}
        {field("perspective")}
        {field("backfaceVisible")}
      </Section>}
      {hasBlend && <Section title={t("inspector.blend")} defaultOpen={false} nested>
        {field("opacity")}
        {field("blendMode")}
      </Section>}
    </>}
    {crop !== undefined && <Section title={t("inspector.crop")} defaultOpen={false} nested>
      {pair(t("inspector.cropHorizontal"), crop.id, cropFields.get("left"), cropFields.get("right"), t("inspector.cropLeft.short"), t("inspector.cropRight.short"))}
      {pair(t("inspector.cropVertical"), crop.id, cropFields.get("top"), cropFields.get("bottom"), t("inspector.cropTop.short"), t("inspector.cropBottom.short"))}
    </Section>}
    {placement !== undefined && anchorX !== undefined && anchorY !== undefined && (
      <Section title={t("inspector.anchor")} defaultOpen={false} nested>
        {pair(t("inspector.pivot"), placement.id, anchorX, anchorY, "X", "Y")}
      </Section>
    )}
  </Section>;
}

function isPackageParameterSection({ owner }: NleInspectorSection): boolean {
  return owner.kind === "package";
}

export function ItemInspector({ sections, parameterTitle, componentMedia, details, ...writes }: InspectorSectionProps & {
  readonly role: NleTrackRole;
  readonly parameterTitle?: string | undefined;
  readonly componentMedia?: ComponentMedia | undefined;
  readonly details?: ReactNode;
}) {
  const t = useNleT();
  const slotted = new Set(sections.flatMap(section => [...section.fields,
    ...(section.collections ?? []).flatMap(collection => collection.rows.flatMap(row => row.fields))]).map(field => field.mediaSlot));
  const unplaced = componentMedia?.component.inputs.filter(input => !slotted.has(input.slot)) ?? [];
  const mediaInputs = unplaced.length === 0 ? undefined : unplaced.map(input => <InlineMediaInput key={input.slot} slot={input.slot} label={input.label}/>);
  const inputs = mediaInputs === undefined ? undefined : <Section title={t("inspector.mediaInputs")}>{mediaInputs}</Section>;

  const parameters = sections.filter(isPackageParameterSection);
  const content = parameterTitle === undefined ? <>{inputs}<InspectorSections sections={sections} {...writes}/>{details}</> : <>
    {(parameters.length > 0 || mediaInputs !== undefined) &&
      <InspectorParameterSection title={parameterTitle} sections={parameters} {...writes}>{mediaInputs}</InspectorParameterSection>}
    <InspectorSections sections={sections.filter(section => !isPackageParameterSection(section))} {...writes}/>
    {details}
  </>;
  return <ComponentMediaContext.Provider value={componentMedia}>{content}</ComponentMediaContext.Provider>;
}
