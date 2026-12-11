import { defaultNleAudioBusId, type NleAudioCrossfadeCurve, type NleAudioSend, type NleAudioSendAnimations } from "@hypit/nle";
import type {
  NleAudioMixInspectorScene,
  NleInspectorAudioBus,
  NleInspectorEditValue,
  NleInspectorProcess,
  NleTimelineSceneCrossfade,
  NleTrackInspectorScene,
} from "@hypit/nle/surface";
import type { NleStudioBusProcessEdit, NleStudioTrackProcessEdit } from "@hypit/nle/session/protocol";
import { studioFramePosition, studioPositionTime } from "@hypit/nle/session/shared";
import { compareExactTemporalValues, type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import { ArrowDown, ArrowUp, Plus, Trash2 } from "lucide-react";
import { Fragment, useEffect, useRef } from "react";
import { IconButton } from "./common.js";
import { Check, RangeField, Row, Section, SelectField, TextField } from "./controls.js";
import { InspectorDraftContext } from "./draft-context.js";
import { useNleT } from "./i18n.js";
import { InspectorParameterSection, InspectorSectionFields } from "./Inspector.js";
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

type BusOption = { readonly id: string; readonly name: string };

function SendCollection({
  sends,
  availableTargets,
  nextTarget,
  busName,
  disabled,
  onAdd,
  onChange,
}: {
  readonly sends: readonly { readonly to: string; readonly gain: number; readonly animations?: NleAudioSendAnimations }[];
  readonly availableTargets: readonly string[];
  readonly nextTarget: string | undefined;
  readonly busName: (id: string) => string;
  readonly disabled: boolean;
  readonly onAdd: () => void;
  readonly onChange: (next: readonly NleAudioSend[] | null) => void;
}) {
  const t = useNleT();
  const previousCount = useRef(sends.length);
  useEffect(() => { previousCount.current = sends.length; }, [sends.length]);
  return <div className="nle-inspector-collection" data-display="disclosures">
    <header className="nle-inspector-entry-heading">
      <h4>{t("audio.sends")}</h4>
      <div className="nle-section-actions">
        <IconButton label={t("audio.sends.add")} disabled={disabled || nextTarget === undefined} onClick={onAdd}>
          <Plus size={15}/>
        </IconButton>
      </div>
    </header>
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
      const title = `${t("audio.sendItem", { index: index + 1 })} · ${busName(send.to)}`;
      return <div className="nle-inspector-collection-row" key={index}>
        <Section title={title} nested defaultOpen={index === 0 || index >= previousCount.current}
          actions={<div className="nle-section-actions">
            <IconButton label={t("audio.sends.remove")} disabled={disabled} onClick={removeRow}>
              <Trash2 size={14}/>
            </IconButton>
          </div>}>
          <Row label={t("audio.sendTarget")}>
            <SelectField label={t("audio.sendTarget")} value={send.to} disabled={disabled || options.length === 0}
              options={options.length > 0 ? options : [{ value: send.to, label: busName(send.to) }]}
              onChange={to => updateRow({ to })}/>
          </Row>
          <RangeField label={t("audio.sendLevel")} value={linearToDb(send.gain)} unit="dB" step={0.5}
            range={{ minimum: minGainDb, maximum: maxGainDb }} slider={{ origin: 0 }} disabled={disabled}
            onCommit={db => updateRow({ gain: dbToLinear(db) })}/>
        </Section>
      </div>;
    })}
  </div>;
}

export function AudioTrackInspector({
  scene,
  buses,
  disabled,
  onUpdate,
}: {
  readonly scene: NleTrackInspectorScene;
  readonly buses: readonly BusOption[];
  readonly disabled: boolean;
  readonly onUpdate: (patch: {
    readonly name?: string | null;
    readonly enabled?: boolean;
    readonly gain?: number | null;
    readonly audioBus?: string | null;
    readonly sends?: readonly NleAudioSend[] | null;
  }) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  const primaryBus = scene.audioBus ?? defaultNleAudioBusId;
  const allBusIds = buses.map(bus => bus.id);
  const busName = (id: string) => buses.find(bus => bus.id === id)?.name ?? (id === defaultNleAudioBusId ? t("audio.masterBus") : id);
  const usedSends = new Set(scene.sends.map(send => send.to));
  const nextSendTarget = allBusIds.find(id => id !== primaryBus && !usedSends.has(id))
    ?? allBusIds.find(id => !usedSends.has(id));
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
      <RangeField label={t("audio.gain")} value={linearToDb(scene.gain)} unit="dB" step={0.5}
        range={{ minimum: minGainDb, maximum: maxGainDb }} slider={{ origin: 0 }} disabled={locked}
        onCommit={db => onUpdate({ gain: dbToLinear(db) })}/>
      <Row label={t("audio.outputBus")}>
        <SelectField label={t("audio.outputBus")} value={primaryBus} disabled={locked}
          options={buses.map(bus => ({ value: bus.id, label: bus.name }))}
          onChange={value => onUpdate({ audioBus: value === defaultNleAudioBusId ? null : value })}/>
      </Row>
      <SendCollection sends={scene.sends} availableTargets={allBusIds} nextTarget={nextSendTarget}
        busName={busName} disabled={locked} onAdd={addSend} onChange={sends => onUpdate({ sends })}/>
    </Section>
  </>;
}

export function AudioTrackProcessInspector({
  trackId,
  processes,
  disabled,
  onProcessEdit,
  onParameterEdit,
  onParameterPreview,
}: {
  readonly trackId: string;
  readonly processes: readonly NleInspectorProcess[];
  readonly disabled: boolean;
  readonly onProcessEdit: (edit: NleStudioTrackProcessEdit) => void;
  readonly onParameterEdit: (process: string, section: string, field: string, value: NleInspectorEditValue) => void;
  readonly onParameterPreview: (process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => void;
}) {
  const t = useNleT();
  return <>{processes.map((process, index) => {
    const editable = !disabled && process.editable;
    const before = processes[index + 2]?.id;
    return <InspectorDraftContext.Provider key={process.id}
      value={(section, field, value) => onParameterPreview(process.id, section, field, value)}>
      <InspectorParameterSection title={process.label} item={trackId} sections={process.sections}
        disabled={!editable}
        onEdit={(section, field, value) => {
          if (value === null || typeof value !== "object" || !("kind" in value)) {
            onParameterEdit(process.id, section, field, value);
          }
        }}
        actions={<div className="nle-process-actions">
          <Check disabled={!editable} label={t("inspector.enableProcess", { label: process.label })} checked={process.enabled}
            onChange={enabled => onProcessEdit({ kind: "track-process.enable", track: trackId, process: process.id, enabled })}/>
          <div className="nle-process-order" role="group" aria-label={t("inspector.reorderProcess", { label: process.label })}>
            <IconButton label={t("inspector.moveProcessUp", { label: process.label })} disabled={!editable || index === 0}
              onClick={() => onProcessEdit({ kind: "track-process.move", track: trackId, process: process.id, before: processes[index - 1]!.id })}>
              <ArrowUp size={14}/>
            </IconButton>
            <IconButton label={t("inspector.moveProcessDown", { label: process.label })} disabled={!editable || index === processes.length - 1}
              onClick={() => onProcessEdit({ kind: "track-process.move", track: trackId, process: process.id, ...(before === undefined ? {} : { before }) })}>
              <ArrowDown size={14}/>
            </IconButton>
          </div>
          <IconButton label={t("inspector.deleteProcess", { label: process.label })} disabled={!editable}
            onClick={() => onProcessEdit({ kind: "track-process.remove", track: trackId, process: process.id })}>
            <Trash2 size={14}/>
          </IconButton>
        </div>}/>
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
    readonly output?: string | null;
    readonly sends?: readonly NleAudioSend[] | null;
  }) => void;
  readonly onRemove: () => void;
  readonly onProcessEdit: (edit: NleStudioBusProcessEdit) => void;
  readonly onParameterEdit: (process: string, section: string, field: string, value: NleInspectorEditValue) => void;
  readonly onParameterPreview: (process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => void;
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
  const usedSends = new Set(bus.sends.map(send => send.to));
  const nextSendTarget = bus.validSendTargets.find(id => id !== (bus.output ?? defaultNleAudioBusId) && !usedSends.has(id))
    ?? bus.validSendTargets.find(id => !usedSends.has(id));
  const showSends = !bus.master || bus.sends.length > 0 || bus.validSendTargets.length > 0;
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
      <RangeField label={t("audio.gain")} value={linearToDb(bus.gain)} unit="dB" step={0.5}
        range={{ minimum: minGainDb, maximum: maxGainDb }} slider={{ origin: 0 }} disabled={disabled}
        onCommit={db => onUpdate({ gain: dbToLinear(db) })}/>
      {!bus.master && <Row label={t("audio.bus.outputTo")}>
        <SelectField label={t("audio.bus.outputTo")} value={bus.output ?? defaultNleAudioBusId} disabled={disabled}
          options={bus.validOutputs.map(id => ({ value: id, label: busName(id) }))}
          onChange={value => onUpdate({ output: value === defaultNleAudioBusId ? null : value })}/>
      </Row>}
      {showSends && <SendCollection sends={bus.sends} availableTargets={bus.validSendTargets}
        nextTarget={nextSendTarget} busName={busName} disabled={disabled} onAdd={addSend}
        onChange={sends => onUpdate({ sends })}/>}
      {bus.processes.length > 0 && <div className="nle-inspector-collection" data-display="disclosures">
        <header className="nle-inspector-entry-heading">
          <h4>{t("studio.processing")}</h4>
        </header>
        {bus.processes.map((process, index) => {
          const editable = !disabled && process.editable;
          const before = bus.processes[index + 2]?.id;
          return <div className="nle-inspector-collection-row" key={process.id}>
            <InspectorDraftContext.Provider
              value={(section, field, value) => onParameterPreview(process.id, section, field, value)}>
              <Section title={process.label} nested
                actions={<div className="nle-process-actions">
                  <Check disabled={!editable} label={t("inspector.enableProcess", { label: process.label })} checked={process.enabled}
                    onChange={enabled => onProcessEdit({ kind: "bus-process.enable", bus: bus.id, process: process.id, enabled })}/>
                  <div className="nle-process-order" role="group" aria-label={t("inspector.reorderProcess", { label: process.label })}>
                    <IconButton label={t("inspector.moveProcessUp", { label: process.label })} disabled={!editable || index === 0}
                      onClick={() => onProcessEdit({ kind: "bus-process.move", bus: bus.id, process: process.id, before: bus.processes[index - 1]!.id })}>
                      <ArrowUp size={14}/>
                    </IconButton>
                    <IconButton label={t("inspector.moveProcessDown", { label: process.label })} disabled={!editable || index === bus.processes.length - 1}
                      onClick={() => onProcessEdit({ kind: "bus-process.move", bus: bus.id, process: process.id, ...(before === undefined ? {} : { before }) })}>
                      <ArrowDown size={14}/>
                    </IconButton>
                  </div>
                  <IconButton label={t("inspector.deleteProcess", { label: process.label })} disabled={!editable}
                    onClick={() => onProcessEdit({ kind: "bus-process.remove", bus: bus.id, process: process.id })}>
                    <Trash2 size={14}/>
                  </IconButton>
                </div>}>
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
                        kind: "bus-process.input", bus: bus.id, process: process.id, port: input.name,
                        source: value === "" ? null : value,
                      })}/>
                  </Row>;
                })}
                {process.sections.map(section => <Fragment key={section.id}>
                  <InspectorSectionFields item={`${bus.id}:${process.id}`} section={section} disabled={!editable}
                    onEdit={(sectionId, fieldId, value) => {
                      if (value === null || typeof value !== "object" || !("kind" in value)) {
                        onParameterEdit(process.id, sectionId, fieldId, value);
                      }
                    }}/>
                </Fragment>)}
              </Section>
            </InspectorDraftContext.Provider>
          </div>;
        })}
      </div>}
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
    readonly output?: string | null;
    readonly sends?: readonly NleAudioSend[] | null;
  }) => void;
  readonly onRemoveBus: (bus: string) => void;
  readonly onBusProcessEdit: (edit: NleStudioBusProcessEdit) => void;
  readonly onParameterEdit: (bus: string, process: string, section: string, field: string, value: NleInspectorEditValue) => void;
  readonly onParameterPreview: (bus: string, process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => void;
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
    />)}
  </>;
}

export function AudioCrossfadeInspector({
  crossfade,
  editRate,
  durationRange,
  disabled,
  onUpdate,
  onRemove,
}: {
  readonly crossfade: NleTimelineSceneCrossfade;
  readonly editRate: TemporalRate;
  readonly durationRange: { readonly minimum: ExactTemporalValue; readonly maximum: ExactTemporalValue } | undefined;
  readonly disabled: boolean;
  readonly onUpdate: (patch: {
    readonly enabled?: boolean;
    readonly curve?: NleAudioCrossfadeCurve;
    readonly duration?: ExactTemporalValue;
  }) => void;
  readonly onRemove: () => void;
}) {
  const t = useNleT();
  const fps = editRate.numerator / editRate.denominator;
  const displaySeconds = Math.round((crossfade.durationFrames / fps) * 1000) / 1000;
  const range = durationRange === undefined ? undefined : (() => {
    const minSeconds = studioFramePosition(durationRange.minimum, editRate) / fps;
    const maxSeconds = studioFramePosition(durationRange.maximum, editRate) / fps;
    const minVal = Math.min(displaySeconds, maxSeconds < 0.01 ? minSeconds : Math.max(0.01, Math.ceil(minSeconds * 100) / 100));
    const maxVal = Math.max(displaySeconds, Math.round(maxSeconds * 1000) / 1000);
    return { minimum: Math.min(minVal, maxVal), maximum: Math.max(minVal, maxVal) };
  })();
  const commitDuration = (nextSeconds: number) => {
    if (durationRange === undefined) return;
    let exact = studioPositionTime(nextSeconds * fps, editRate);
    if (compareExactTemporalValues(exact, durationRange.minimum) < 0) exact = durationRange.minimum;
    if (compareExactTemporalValues(exact, durationRange.maximum) > 0) exact = durationRange.maximum;
    onUpdate({ duration: exact });
  };
  return <Section title={t("timeline.crossfade.default")}
    actions={<div className="nle-process-actions">
      <Check disabled={disabled} label={t("audio.enabled")} checked={crossfade.enabled}
        onChange={enabled => onUpdate({ enabled })}/>
      <IconButton label={t("timeline.crossfade.remove")} disabled={disabled} onClick={onRemove}>
        <Trash2 size={14}/>
      </IconButton>
    </div>}>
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
    <RangeField label={t("timeline.crossfade.duration")} value={displaySeconds} unit="s" step={0.01}
      range={range} disabled={disabled || range === undefined}
      onCommit={commitDuration}/>
  </Section>;
}
