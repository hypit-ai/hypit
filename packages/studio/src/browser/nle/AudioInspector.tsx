import { defaultNleAudioBusId, type NleAudioCrossfadeCurve, type NleAudioSend, type NleAudioSendAnimations } from "@hypit/nle";
import type {
  NleAudioMixInspectorScene,
  NleAudioTrackInspectorScene,
  NleInspectorAudioBus,
  NleInspectorEditValue,
  NleInspectorFieldDriver,
  NleInspectorProcess,
  NleTimelineSceneCrossfade,
} from "@hypit/nle/surface";
import type { NleStudioProcessEdit } from "@hypit/nle/session/protocol";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { IconButton } from "./common.js";
import { Check, Row, Section, SelectField, TextField } from "./controls.js";
import { InspectorDraftContext } from "./draft-context.js";
import { ExactTimeRangeField } from "./ExactTimeField.js";
import { DrivenRangeField } from "./FieldDriverBadge.js";
import { useNleT } from "./i18n.js";
import { InspectorParameterSection, type InspectorFormWrites } from "./Inspector.js";
import { InspectorButtonGroup } from "./InspectorButtonGroup.js";

const minGainDb = -60;
const maxGainDb = 12;

export function linearToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return minGainDb;
  const db = 20 * Math.log10(gain);
  if (db <= minGainDb) return minGainDb;
  return Math.min(maxGainDb, Math.round(db * 10) / 10);
}

export function dbToLinear(db: number): number {
  if (!Number.isFinite(db) || db <= minGainDb) return 0;
  if (Math.abs(db) < 1e-6) return 1;
  return Number((10 ** (db / 20)).toFixed(6));
}

function panToPercent(pan: number): number {
  if (!Number.isFinite(pan)) return 0;
  return Math.max(-100, Math.min(100, Math.round(pan * 100)));
}

function percentToPan(percent: number): number | null {
  if (!Number.isFinite(percent)) return null;
  const rounded = Math.max(-100, Math.min(100, Math.round(percent)));
  return rounded === 0 ? null : Number((rounded / 100).toFixed(4));
}

type BusOption = { readonly id: string; readonly name: string };

function SendSection({
  sends,
  drivers,
  availableTargets,
  nextTarget,
  busName,
  disabled,
  onAdd,
  onChange,
}: {
  readonly sends: readonly { readonly to: string; readonly gain: number; readonly animations?: NleAudioSendAnimations }[];
  readonly drivers?: Readonly<Record<string, NleInspectorFieldDriver>> | undefined;
  readonly availableTargets: readonly string[];
  readonly nextTarget: string | undefined;
  readonly busName: (id: string) => string;
  readonly disabled: boolean;
  readonly onAdd: () => void;
  readonly onChange: (next: readonly NleAudioSend[] | null) => void;
}) {
  const t = useNleT();
  const [openTrigger, setOpenTrigger] = useState(0);
  const handleAdd = () => {
    setOpenTrigger(value => value + 1);
    onAdd();
  };
  return <Section title={t("audio.sends")} nested defaultOpen={sends.length > 0} openTrigger={openTrigger}
    actions={<IconButton label={t("audio.sends.add")} disabled={disabled || nextTarget === undefined} onClick={handleAdd}>
      <Plus size={14}/>
    </IconButton>}>
    {sends.map((send, index) => {
      const otherTargets = new Set(sends.filter((_, i) => i !== index).map(entry => entry.to));
      const targetIds = availableTargets.filter(id => id === send.to || !otherTargets.has(id));
      const options = targetIds.map(id => ({ value: id, label: busName(id) }));
      const toSend = ({ to, gain, animations }: { readonly to: string; readonly gain: number; readonly animations?: NleAudioSendAnimations }): NleAudioSend => ({
        to,
        ...(gain === 1 ? {} : { gain }),
        ...(animations === undefined ? {} : { animations }),
      });
      const updateRow = (patch: Partial<{ readonly to: string; readonly gain: number }>) => {
        const next = sends.map((entry, i) => i === index ? { ...entry, ...patch } : entry).map(toSend);
        onChange(next);
      };
      const removeRow = () => {
        const next = sends.filter((_, i) => i !== index).map(toSend);
        onChange(next.length === 0 ? null : next);
      };
      return <div className="nle-audio-send-row" key={index}>
        <Row label={t("audio.sendTarget")}>
          <div className="nle-audio-send-target">
            <SelectField label={t("audio.sendTarget")} value={send.to} disabled={disabled || options.length === 0}
              options={options.length > 0 ? options : [{ value: send.to, label: busName(send.to) }]}
              onChange={to => updateRow({ to })}/>
            <IconButton label={t("audio.sends.remove")} disabled={disabled} onClick={removeRow}>
              <Trash2 size={14}/>
            </IconButton>
          </div>
        </Row>
        <DrivenRangeField driver={drivers?.[`send:${send.to}:gain`]} label={t("audio.sendLevel")} value={linearToDb(send.gain)} unit="dB" step={0.5}
          range={{ minimum: minGainDb, maximum: maxGainDb }} slider={{ origin: 0 }} disabled={disabled}
          onCommit={db => updateRow({ gain: dbToLinear(db) })}/>
      </div>;
    })}
  </Section>;
}

export function AudioTrackInspector({
  scene,
  buses,
  disabled,
  onUpdate,
}: {
  readonly scene: NleAudioTrackInspectorScene;
  readonly buses: readonly BusOption[];
  readonly disabled: boolean;
  readonly onUpdate: (patch: {
    readonly name?: string | null;
    readonly enabled?: boolean;
    readonly gain?: number | null;
    readonly pan?: number | null;
    readonly audioBus?: string | null;
    readonly sends?: readonly NleAudioSend[] | null;
  }) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  const primaryBus = scene.audioBus ?? defaultNleAudioBusId;
  const hasCustomBuses = buses.some(bus => bus.id !== defaultNleAudioBusId);
  const allBusIds = buses.map(bus => bus.id);
  const sendTargets = allBusIds.filter(id => id !== primaryBus);
  const busName = (id: string) => buses.find(bus => bus.id === id)?.name ?? (id === defaultNleAudioBusId ? t("audio.masterBus") : id);
  const usedSends = new Set(scene.sends.map(send => send.to));
  const nextSendTarget = sendTargets.find(id => !usedSends.has(id));
  const showRouting = hasCustomBuses || scene.audioBus !== undefined || scene.sends.length > 0;
  const showSends = sendTargets.length > 0 || scene.sends.length > 0;
  const addSend = () => {
    if (nextSendTarget === undefined) return;
    const next: NleAudioSend[] = [
      ...scene.sends.map(({ to, gain, animations }): NleAudioSend => ({
        to,
        ...(gain === 1 ? {} : { gain }),
        ...(animations === undefined ? {} : { animations }),
      })),
      { to: nextSendTarget },
    ];
    onUpdate({ sends: next });
  };
  return <>
    <Section title={t("audio.basics")}
      actions={<div className="nle-process-actions">
        <Check disabled={locked} label={t("audio.enabled")} checked={scene.enabled}
          onChange={enabled => onUpdate({ enabled })}/>
      </div>}>
      <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={scene.name ?? ""} placeholder={t("studio.audioTrack")} disabled={locked}
          onCommit={value => {
            const trimmed = value.trim();
            const current = scene.name ?? "";
            if (trimmed !== current) onUpdate({ name: trimmed.length === 0 ? null : trimmed });
          }}/>
      </Row>
      <DrivenRangeField driver={scene.drivers?.gain} label={t("audio.gain")} value={linearToDb(scene.gain)} unit="dB" step={0.5}
        range={{ minimum: minGainDb, maximum: maxGainDb }} slider={{ origin: 0 }} disabled={locked}
        onCommit={db => onUpdate({ gain: dbToLinear(db) })}/>
      <DrivenRangeField driver={scene.drivers?.pan} label={t("audio.pan")} value={panToPercent(scene.pan)} step={1} whole
        range={{ minimum: -100, maximum: 100 }} slider={{ origin: 0 }} disabled={locked}
        onCommit={percent => onUpdate({ pan: percentToPan(percent) })}/>
    </Section>
    {showRouting && <Section title={t("audio.routing")}>
      <Row label={t("audio.outputBus")}>
        <SelectField label={t("audio.outputBus")} value={primaryBus} disabled={locked}
          options={buses.map(bus => ({ value: bus.id, label: bus.name }))}
          onChange={value => onUpdate({ audioBus: value === defaultNleAudioBusId ? null : value })}/>
      </Row>
      {showSends && <SendSection sends={scene.sends} drivers={scene.drivers} availableTargets={sendTargets} nextTarget={nextSendTarget}
        busName={busName} disabled={locked} onAdd={addSend} onChange={sends => onUpdate({ sends })}/>}
    </Section>}
  </>;
}

export function AudioTrackProcessInspector({
  trackId,
  processes,
  disabled,
  onProcessEdit,
  onParameterEdit,
  onParameterPreview,
  formWritesForProcess,
}: {
  readonly trackId: string;
  readonly processes: readonly NleInspectorProcess[];
  readonly disabled: boolean;
  readonly onProcessEdit: (edit: NleStudioProcessEdit) => void;
  readonly onParameterEdit: (process: string, section: string, field: string, value: NleInspectorEditValue) => void;
  readonly onParameterPreview: (process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => void;
  readonly formWritesForProcess?: ((processId: string) => InspectorFormWrites) | undefined;
}) {
  const t = useNleT();
  const target = { kind: "audio-track" as const, track: trackId };
  return <>{processes.map((process, index) => {
    const editable = !disabled && process.editable;
    const before = processes[index + 2]?.id;
    const extraWrites = formWritesForProcess?.(process.id);
    const onEdit = (section: string, field: string, value: NleInspectorEditValue) => onParameterEdit(process.id, section, field, value);
    return <InspectorDraftContext.Provider key={process.id}
      value={(section, field, value) => onParameterPreview(process.id, section, field, value)}>
      <InspectorParameterSection title={process.label} item={`${trackId}:${process.id}`} sections={process.sections}
        disabled={!editable}
        onEdit={onEdit}
        onTextEdit={onEdit}
        {...extraWrites}
        actions={<div className="nle-process-actions">
          <Check disabled={!editable} label={t("inspector.enableProcess", { label: process.label })} checked={process.enabled}
            onChange={enabled => onProcessEdit({ kind: "process.update", target, process: process.id, enabled })}/>
          <div className="nle-process-order" role="group" aria-label={t("inspector.reorderProcess", { label: process.label })}>
            <IconButton label={t("inspector.moveProcessUp", { label: process.label })} disabled={!editable || index === 0}
              onClick={() => onProcessEdit({ kind: "process.move", target, process: process.id, before: processes[index - 1]!.id })}>
              <ArrowUp size={14}/>
            </IconButton>
            <IconButton label={t("inspector.moveProcessDown", { label: process.label })} disabled={!editable || index === processes.length - 1}
              onClick={() => onProcessEdit({ kind: "process.move", target, process: process.id, ...(before === undefined ? {} : { before }) })}>
              <ArrowDown size={14}/>
            </IconButton>
          </div>
          <IconButton label={t("inspector.deleteProcess", { label: process.label })} disabled={!editable}
            onClick={() => onProcessEdit({ kind: "process.remove", target, process: process.id })}>
            <Trash2 size={14}/>
          </IconButton>
        </div>}
        children={process.activeRange === undefined ? undefined : (
          <ExactTimeRangeField
            label={t("inspector.activeRange")}
            value={process.activeRange}
            disabled={!editable}
            onEdit={activeRange => onProcessEdit({ kind: "process.update", target, process: process.id, activeRange })}
          />
        )}
      />
    </InspectorDraftContext.Provider>;
  })}</>;
}

function AudioBusSection({
  bus,
  busName,
  defaultOpen,
  openTrigger,
  focused,
  highlighted,
  disabled,
  onFocus,
  onUpdate,
  onRemove,
  onProcessEdit,
  onParameterEdit,
  onParameterPreview,
  formWritesForProcess,
}: {
  readonly bus: NleInspectorAudioBus;
  readonly busName: (id: string) => string;
  readonly defaultOpen: boolean;
  readonly openTrigger?: number | undefined;
  readonly focused: boolean;
  readonly highlighted: boolean;
  readonly disabled: boolean;
  readonly onFocus: () => void;
  readonly onUpdate: (patch: {
    readonly name?: string;
    readonly enabled?: boolean;
    readonly gain?: number | null;
    readonly pan?: number | null;
    readonly output?: string | null;
    readonly sends?: readonly NleAudioSend[] | null;
  }) => void;
  readonly onRemove: () => void;
  readonly onProcessEdit: (edit: NleStudioProcessEdit) => void;
  readonly onParameterEdit: (process: string, section: string, field: string, value: NleInspectorEditValue) => void;
  readonly onParameterPreview: (process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => void;
  readonly formWritesForProcess?: ((processId: string) => InspectorFormWrites) | undefined;
}) {
  const t = useNleT();
  const hostRef = useRef<HTMLDivElement>(null);
  const lastTrigger = useRef(openTrigger);
  useEffect(() => {
    if (openTrigger !== undefined && openTrigger !== lastTrigger.current) {
      lastTrigger.current = openTrigger;
      hostRef.current?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    }
  }, [openTrigger]);
  const title = bus.master ? t("audio.masterBus") : bus.name;
  const primaryOutput = bus.output ?? defaultNleAudioBusId;
  const sendTargets = bus.master ? [] : bus.validSendTargets.filter(id => id !== primaryOutput);
  const usedSends = new Set(bus.sends.map(send => send.to));
  const nextSendTarget = sendTargets.find(id => !usedSends.has(id));
  const showOutput = !bus.master && (bus.validOutputs.length > 1 || (bus.output !== undefined && bus.output !== defaultNleAudioBusId));
  const showSends = !bus.master && (sendTargets.length > 0 || bus.sends.length > 0);
  const addSend = () => {
    if (nextSendTarget === undefined) return;
    const next: NleAudioSend[] = [
      ...bus.sends.map(({ to, gain, animations }): NleAudioSend => ({
        to,
        ...(gain === 1 ? {} : { gain }),
        ...(animations === undefined ? {} : { animations }),
      })),
      { to: nextSendTarget },
    ];
    onUpdate({ sends: next });
  };
  return <div ref={hostRef} className="nle-audio-bus-section" data-bus-process-drop={bus.id}
    data-focused={focused ? "" : undefined}
    data-drop-target={highlighted ? "" : undefined} onPointerDownCapture={onFocus}>
    <Section title={title} defaultOpen={defaultOpen} openTrigger={openTrigger}
      actions={<div className="nle-process-actions">
        <Check disabled={disabled} label={t("audio.bus.enable", { name: title })} checked={bus.enabled}
          onChange={enabled => onUpdate({ enabled })}/>
        {!bus.master && <IconButton label={t("audio.bus.delete", { name: title })} disabled={disabled} onClick={onRemove}>
          <Trash2 size={14}/>
        </IconButton>}
      </div>}>
      {!bus.master && <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={bus.name} disabled={disabled}
          onCommit={value => {
            const trimmed = value.trim();
            if (trimmed.length > 0 && trimmed !== bus.name) onUpdate({ name: trimmed });
          }}/>
      </Row>}
      <DrivenRangeField driver={bus.drivers?.gain} label={t("audio.gain")} value={linearToDb(bus.gain)} unit="dB" step={0.5}
        range={{ minimum: minGainDb, maximum: maxGainDb }} slider={{ origin: 0 }} disabled={disabled}
        onCommit={db => onUpdate({ gain: dbToLinear(db) })}/>
      <DrivenRangeField driver={bus.drivers?.pan} label={t("audio.pan")} value={panToPercent(bus.pan)} step={1} whole
        range={{ minimum: -100, maximum: 100 }} slider={{ origin: 0 }} disabled={disabled}
        onCommit={percent => onUpdate({ pan: percentToPan(percent) })}/>
      {showOutput && <Row label={t("audio.bus.outputTo")}>
        <SelectField label={t("audio.bus.outputTo")} value={primaryOutput} disabled={disabled}
          options={bus.validOutputs.map(id => ({ value: id, label: busName(id) }))}
          onChange={value => onUpdate({ output: value === defaultNleAudioBusId ? null : value })}/>
      </Row>}
      {showSends && <SendSection sends={bus.sends} drivers={bus.drivers} availableTargets={sendTargets}
        nextTarget={nextSendTarget} busName={busName} disabled={disabled} onAdd={addSend}
        onChange={sends => onUpdate({ sends })}/>}
      {bus.processes.map((process, index) => {
        const target = { kind: "audio-bus" as const, bus: bus.id };
        const editable = !disabled && process.editable;
        const before = bus.processes[index + 2]?.id;
        const extraWrites = formWritesForProcess?.(process.id);
        const onEdit = (sectionId: string, fieldId: string, value: NleInspectorEditValue) =>
          onParameterEdit(process.id, sectionId, fieldId, value);
        const headerFields = (process.activeRange !== undefined || (process.busInputs?.length ?? 0) > 0) ? <>
          {process.activeRange !== undefined && (
            <ExactTimeRangeField
              label={t("inspector.activeRange")}
              value={process.activeRange}
              disabled={!editable}
              onEdit={activeRange => onProcessEdit({ kind: "process.update", target, process: process.id, activeRange })}
            />
          )}
          {process.busInputs?.map(input => {
            const selected = input.bus ?? "";
            const options = [
              { value: "", label: t("audio.bus.none") },
              ...(selected !== "" && !input.options.some(option => option.value === selected)
                ? [{ value: selected, label: busName(selected) }] : []),
              ...input.options,
            ];
            return <Row key={input.name} label={input.label}>
              <SelectField label={input.label} value={selected} disabled={!editable} options={options}
                onChange={value => onProcessEdit({
                  kind: "process.update", target, process: process.id,
                  busInputs: { [input.name]: value === "" ? null : value },
                })}/>
            </Row>;
          })}
        </> : undefined;
        return <InspectorDraftContext.Provider key={process.id}
          value={(section, field, value) => onParameterPreview(process.id, section, field, value)}>
          <InspectorParameterSection title={process.label} nested item={`${bus.id}:${process.id}`} sections={process.sections}
            disabled={!editable} onEdit={onEdit} onTextEdit={onEdit} {...extraWrites}
            actions={<div className="nle-process-actions">
              <Check disabled={!editable} label={t("inspector.enableProcess", { label: process.label })} checked={process.enabled}
                onChange={enabled => onProcessEdit({ kind: "process.update", target, process: process.id, enabled })}/>
              <div className="nle-process-order" role="group" aria-label={t("inspector.reorderProcess", { label: process.label })}>
                <IconButton label={t("inspector.moveProcessUp", { label: process.label })} disabled={!editable || index === 0}
                  onClick={() => onProcessEdit({ kind: "process.move", target, process: process.id, before: bus.processes[index - 1]!.id })}>
                  <ArrowUp size={14}/>
                </IconButton>
                <IconButton label={t("inspector.moveProcessDown", { label: process.label })} disabled={!editable || index === bus.processes.length - 1}
                  onClick={() => onProcessEdit({ kind: "process.move", target, process: process.id, ...(before === undefined ? {} : { before }) })}>
                  <ArrowDown size={14}/>
                </IconButton>
              </div>
              <IconButton label={t("inspector.deleteProcess", { label: process.label })} disabled={!editable}
                onClick={() => onProcessEdit({ kind: "process.remove", target, process: process.id })}>
                <Trash2 size={14}/>
              </IconButton>
            </div>}>
            {headerFields}
          </InspectorParameterSection>
        </InspectorDraftContext.Provider>;
      })}
    </Section>
  </div>;
}

export function AudioMixInspector({
  scene,
  disabled,
  highlightedBus,
  focusedBus,
  onFocusBus,
  onUpdateBus,
  onRemoveBus,
  onBusProcessEdit,
  onParameterEdit,
  onParameterPreview,
  formWritesForProcess,
}: {
  readonly scene: NleAudioMixInspectorScene;
  readonly disabled: boolean;
  readonly highlightedBus?: string | undefined;
  readonly focusedBus?: { readonly id: string; readonly token: number } | undefined;
  readonly onFocusBus: (busId: string) => void;
  readonly onUpdateBus: (bus: string, patch: {
    readonly name?: string;
    readonly enabled?: boolean;
    readonly gain?: number | null;
    readonly pan?: number | null;
    readonly output?: string | null;
    readonly sends?: readonly NleAudioSend[] | null;
  }) => void;
  readonly onRemoveBus: (bus: string) => void;
  readonly onBusProcessEdit: (edit: NleStudioProcessEdit) => void;
  readonly onParameterEdit: (bus: string, process: string, section: string, field: string, value: NleInspectorEditValue) => void;
  readonly onParameterPreview: (bus: string, process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => void;
  readonly formWritesForProcess?: ((bus: string, processId: string) => InspectorFormWrites) | undefined;
}) {
  const t = useNleT();
  const busName = (id: string) => {
    const found = scene.buses.find(bus => bus.id === id);
    if (found === undefined) return id === defaultNleAudioBusId ? t("audio.masterBus") : id;
    return found.master ? t("audio.masterBus") : found.name;
  };
  const activeBusId = focusedBus !== undefined && scene.buses.some(bus => bus.id === focusedBus.id)
    ? focusedBus.id : defaultNleAudioBusId;
  return <>
    {scene.buses.map(bus => <AudioBusSection
      key={bus.id}
      bus={bus}
      busName={busName}
      defaultOpen={bus.master || focusedBus?.id === bus.id || scene.buses.length <= 3}
      openTrigger={focusedBus?.id === bus.id ? focusedBus.token : undefined}
      focused={scene.buses.length > 1 && activeBusId === bus.id}
      highlighted={highlightedBus === bus.id}
      disabled={disabled}
      onFocus={() => onFocusBus(bus.id)}
      onUpdate={patch => onUpdateBus(bus.id, patch)}
      onRemove={() => onRemoveBus(bus.id)}
      onProcessEdit={onBusProcessEdit}
      onParameterEdit={(process, section, field, value) => onParameterEdit(bus.id, process, section, field, value)}
      onParameterPreview={(process, section, field, value) => onParameterPreview(bus.id, process, section, field, value)}
      formWritesForProcess={formWritesForProcess === undefined ? undefined : process => formWritesForProcess(bus.id, process)}
    />)}
  </>;
}

export function AudioCrossfadeInspector({
  crossfade,
  disabled,
  onUpdate,
}: {
  readonly crossfade: NleTimelineSceneCrossfade;
  readonly disabled: boolean;
  readonly onUpdate: (patch: { readonly curve: NleAudioCrossfadeCurve }) => void;
}) {
  const t = useNleT();
  return <Section title={t("timeline.crossfade.default")}>
    <Row label={t("timeline.crossfade.curve")}>
      <InspectorButtonGroup label={t("timeline.crossfade.curve")} disabled={disabled}
        buttons={[
          {
            id: "equal-power",
            label: t("timeline.crossfade.curve.equalPower"),
            pressed: crossfade.curve === "equal-power",
            onPress: () => { if (crossfade.curve !== "equal-power") onUpdate({ curve: "equal-power" }); },
          },
          {
            id: "linear",
            label: t("timeline.crossfade.curve.linear"),
            pressed: crossfade.curve === "linear",
            onPress: () => { if (crossfade.curve !== "linear") onUpdate({ curve: "linear" }); },
          },
        ]}/>
    </Row>
  </Section>;
}
