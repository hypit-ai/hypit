import { Plus } from "lucide-react";
import { defaultNleAudioBusId, type NleAudioCrossfadeCurve, type NleAudioSend, type NleCommand, type NlePictureExtent } from "@hypit/nle";
import type {
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPreviewProjection,
  NleStudioProcessEdit,
} from "@hypit/nle/session/protocol";
import { nlePictureInspectorSections, type NleEditingSurfaceCommand, type NleInspectorAnimateTarget, type NleInspectorEditValue, type NleInspectorListEdit } from "@hypit/nle/surface";
import type { TimelineIndex } from "@hypit/nle/timeline";
import type {
  NleAudioMixInspectorScene,
  NleInspectorScene,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "./api.js";
import { AudioCrossfadeInspector, AudioMixInspector, AudioTrackInspector, AudioTrackProcessInspector } from "./AudioInspector.js";
import { canvasFrameBounds, evaluateCanvasLayerFrame, type CanvasDraft, type CanvasFrame } from "./canvas-geometry.js";
import {
  CameraTrackInspector,
  PictureTrackInspector,
  RigTrackInspector,
  SignalTrackInspector,
  SpaceInspector,
  StackInspector,
  StackProcessInspector,
} from "./ContainerInspector.js";
import type { NleDraftClient } from "./draft-client.js";
import { FieldDriverContext } from "./FieldDriverBadge.js";
import { useNleT, type NleMessageKey } from "./i18n.js";
import {
  AdjustBlendInspector,
  InspectorParameterSection,
  isPictureInspectorSection,
  ItemInspector,
  PictureInspector,
  ProcessInspector,
  type InspectorGestures,
} from "./Inspector.js";
import { InspectorTabs, type InspectorPage } from "./InspectorTabs.js";
import { PictureAlignment } from "./PictureAlignment.js";
import type { PlayheadClock } from "./playhead-clock.js";
import { SpeedInspector } from "./SpeedCurve.js";
import { TimelineSettings } from "./TimelineSettings.js";

function itemInspectorMeta(
  item: NleStudioOpenProjection["timeline"]["scene"]["tracks"][number]["items"][number],
  track: NleStudioOpenProjection["timeline"]["scene"]["tracks"][number],
): { readonly id: string; readonly labelKey: NleMessageKey } {
  if (track.kind === "audio") return { id: "audio", labelKey: "item.audio" };
  if (item.kind === "camera") return { id: "camera", labelKey: "item.camera" };
  if (item.kind === "rig") return { id: "rig", labelKey: "item.rig" };
  if (item.kind === "adjust") return { id: "adjust", labelKey: "item.adjust" };
  if (item.source === "component") {
    return item.appearance === "text"
      ? { id: "text", labelKey: "item.text" }
      : { id: "component", labelKey: "item.component" };
  }
  return { id: "picture", labelKey: "item.picture" };
}

function trackInspectorMeta(
  track: NleStudioOpenProjection["timeline"]["scene"]["tracks"][number],
): { readonly id: string; readonly labelKey: NleMessageKey } {
  switch (track.kind) {
    case "audio": return { id: "audio-track", labelKey: "studio.audioTrack" };
    case "stack-open":
    case "stack-close": return { id: "stack", labelKey: "track.stack" };
    case "space-open":
    case "space-close": return { id: "space", labelKey: "track.space" };
    case "camera": return { id: "camera-track", labelKey: "track.camera" };
    case "signal": return { id: "signal-track", labelKey: "track.signal" };
    case "rig": return { id: "rig-track", labelKey: "track.rig" };
    case "picture": return { id: "picture-track", labelKey: "track.picture" };
  }
}

export type StudioInspectorPaneProps = {
  readonly session: NleStudioOpenProjection;
  readonly timelineIndex: TimelineIndex;
  readonly selection: readonly string[];
  readonly selectedTransition: NleStudioOpenProjection["timeline"]["scene"]["transitions"][number] | undefined;
  readonly selectedCrossfade: NleStudioOpenProjection["timeline"]["scene"]["crossfades"][number] | undefined;
  readonly activeTrack: NleStudioOpenProjection["timeline"]["scene"]["tracks"][number] | undefined;
  readonly compositionBusOptions: readonly { readonly id: string; readonly name: string }[];
  readonly transitionInspector: { readonly scene: NleTransitionInspectorScene; readonly revision: number } | undefined;
  readonly trackInspector: { readonly scene: NleTrackInspectorScene; readonly revision: number } | undefined;
  readonly audioMixInspector: { readonly scene: NleAudioMixInspectorScene; readonly revision: number } | undefined;
  readonly inspector: { readonly scene: NleInspectorScene; readonly revision: number } | undefined;
  readonly focusedBus: { readonly id: string; readonly token: number } | undefined;
  readonly inspectorTabRequest: { readonly id: string; readonly target: string; readonly token: number } | undefined;
  readonly highlightedBus: string | undefined;
  readonly editVersion: number;
  readonly playheadClock: PlayheadClock;
  readonly frame: number;
  readonly playbackEnd: number;
  readonly playing: boolean;
  readonly canvasDragging: boolean;
  readonly pendingCanvasByItem: ReadonlyMap<string, CanvasFrame>;
  readonly pictureExtentForItem: (itemId: string) => NlePictureExtent | undefined;
  readonly drafts: NleDraftClient;
  readonly operationContext: { readonly composition: string; readonly expectedProjectRevision: number };
  readonly onTabChange: (tabId: string) => void;
  readonly onFocusBus: (busId: string, bumpToken?: boolean) => void;
  readonly onCommand: (value: NleEditingSurfaceCommand) => Promise<void>;
  readonly onSendCommand: (command: NleEditingSurfaceCommand) => Promise<{ readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>;
  readonly onTransact: (commands: readonly NleCommand[]) => Promise<void> | undefined;
  readonly onOperateAndAccept: (operation: NleStudioOperation, options?: { readonly waitForInspector?: boolean; readonly onReceipt?: (receipt: NleStudioOperationReceipt) => void }) => void;
  readonly onPlace: (operation: NleStudioOperation) => Promise<void>;
  readonly onInspectorEdit: (section: string, field: string, value: NleInspectorEditValue) => Promise<void> | undefined;
  readonly onCommitInspectorGesture: (
    submit: (current: NleStudioOpenProjection) => Promise<NleStudioOperationReceipt | { readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>,
  ) => Promise<number | undefined>;
  readonly onEditProcess: (edit: NleStudioProcessEdit) => void;
  readonly onEditTrackProcess: (edit: NleStudioProcessEdit) => void;
  readonly onEditBusProcess: (edit: NleStudioProcessEdit) => void;
  readonly onUpdateCrossfade: (id: string, patch: { readonly curve: NleAudioCrossfadeCurve }) => void;
  readonly onCommitCanvasDraft: (draft: CanvasDraft) => void;
  readonly onTrackLayoutLinked: (track: string, linked: boolean) => void;
  readonly onSeekFrame: (frame: number) => void;
  readonly onRemoveAnimation: (target: NleInspectorAnimateTarget, property: string) => Promise<void>;
};

/**
 * Assembles the 1–2 top-level Inspector tabs for the active selection target
 * (Transition, Crossfade, Multi-selection, Audio Track, Timeline + Audio Mix, or Item).
 */
export function StudioInspectorPane({
  session,
  timelineIndex,
  selection,
  selectedTransition,
  selectedCrossfade,
  activeTrack,
  compositionBusOptions,
  transitionInspector,
  trackInspector,
  audioMixInspector,
  inspector,
  focusedBus,
  inspectorTabRequest,
  highlightedBus,
  editVersion,
  playheadClock,
  frame,
  playbackEnd,
  playing,
  canvasDragging,
  pendingCanvasByItem,
  pictureExtentForItem,
  drafts,
  operationContext,
  onTabChange,
  onFocusBus,
  onCommand,
  onSendCommand,
  onTransact,
  onOperateAndAccept,
  onPlace,
  onInspectorEdit,
  onCommitInspectorGesture,
  onEditProcess,
  onEditTrackProcess,
  onEditBusProcess,
  onUpdateCrossfade,
  onCommitCanvasDraft,
  onTrackLayoutLinked,
  onSeekFrame,
  onRemoveAnimation,
}: StudioInspectorPaneProps) {
  const t = useNleT();
  const scene = session.timeline.scene;
  const currentComposition = session.timeline.compositions.find(entry => entry.id === scene.composition)!;
  const selectedProjectItem = selection.length === 1 ? timelineIndex.items.get(selection[0]!) : undefined;
  const selectedTrack = selectedProjectItem && timelineIndex.tracks.get(selectedProjectItem.track);

  let inspectorTarget = scene.composition;
  let inspectorPages: [InspectorPage, ...InspectorPage[]];

  if (selectedTransition !== undefined) {
    const { id } = selectedTransition;
    const attributes = transitionInspector?.scene.id === id ? transitionInspector : undefined;
    inspectorTarget = id;
    inspectorPages = [{
      id: "transition",
      label: t("timeline.transition.default"),
      content: attributes === undefined
        ? <p className="nle-empty" role="status">{t("studio.loadingTransition")}</p>
        : (
          <InspectorParameterSection
            title={attributes.scene.title}
            item={id}
            sections={attributes.scene.sections}
            disabled={!attributes.scene.editable || attributes.revision !== session.status.projectRevision}
            onEdit={(section, field, value) => {
              void onCommand({
                kind: "transition-inspector.edit",
                transition: id,
                expectedProjectRevision: attributes.revision,
                section,
                field,
                value,
              });
            }}
          />
        ),
    }];
  } else if (selectedCrossfade !== undefined) {
    const { id } = selectedCrossfade;
    const crossfadeTrack = timelineIndex.trackOf(selectedCrossfade.outgoing);
    inspectorTarget = id;
    inspectorPages = [{
      id: "crossfade",
      label: t("timeline.crossfade.default"),
      content: (
        <AudioCrossfadeInspector
          crossfade={selectedCrossfade}
          disabled={crossfadeTrack?.locked === true}
          onUpdate={patch => onUpdateCrossfade(id, patch)}
        />
      ),
    }];
  } else if (selection.length > 1) {
    inspectorPages = [{
      id: "selection",
      label: t("studio.selection"),
      content: <p className="nle-empty">{t("studio.selectedCount", { count: selection.length })}</p>,
    }];
  } else if (activeTrack !== undefined) {
    const trackId = activeTrack.id;
    const attributes = trackInspector?.scene.id === trackId ? trackInspector : undefined;
    const meta = trackInspectorMeta(activeTrack);
    inspectorTarget = trackId;
    const trackDisabled = attributes?.revision !== session.status.projectRevision;
    const submitTrackEdit = (process: string, section: string, field: string, value: NleInspectorEditValue) => {
      if (attributes === undefined) return;
      void onCommand({
        kind: "track-inspector.edit",
        track: trackId,
        process,
        section,
        field,
        value,
        expectedProjectRevision: attributes.revision,
      });
    };
    const previewTrackEdit = (process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => {
      if (value === undefined) drafts.cancel();
      else drafts.preview({ kind: "track-inspector.edit", track: trackId, process, section, field, value });
    };
    let primaryContent: React.ReactNode;
    if (attributes === undefined) {
      primaryContent = <p className="nle-empty" role="status">{t("studio.loadingTrack")}</p>;
    } else {
      const trackScene = attributes.scene;
      switch (trackScene.kind) {
        case "audio":
          primaryContent = (
            <AudioTrackInspector
              scene={trackScene}
              buses={compositionBusOptions}
              disabled={trackDisabled}
              onUpdate={patch => void onTransact([{ kind: "audio-track.update", id: trackId, ...patch }])}
            />
          );
          break;
        case "picture":
          primaryContent = (
            <PictureTrackInspector
              scene={trackScene}
              disabled={trackDisabled}
              canvasDragging={canvasDragging}
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "track.update", track: trackId, ...patch }, { waitForInspector: true })}
              onLayoutLinked={linked => onTrackLayoutLinked(trackId, linked)}
            />
          );
          break;
        case "stack":
          primaryContent = (
            <StackInspector
              scene={trackScene}
              canvasSize={currentComposition.canvas}
              disabled={trackDisabled}
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "picture-container.update", container: trackId, ...patch }, { waitForInspector: true })}
              onRemove={() => onOperateAndAccept({ ...operationContext, kind: "picture-container.remove", container: trackId }, { waitForInspector: true })}
              onMaskEdit={edit => submitTrackEdit("__mask__", "mask", "mask", edit)}
              onMaskPreview={edit => previewTrackEdit("__mask__", "mask", "mask", edit)}
            />
          );
          break;
        case "space":
          primaryContent = (
            <SpaceInspector
              scene={trackScene}
              disabled={trackDisabled}
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "picture-container.update", container: trackId, ...patch }, { waitForInspector: true })}
              onRemove={() => onOperateAndAccept({ ...operationContext, kind: "picture-container.remove", container: trackId }, { waitForInspector: true })}
              onMaskEdit={edit => submitTrackEdit("__mask__", "mask", "mask", edit)}
              onMaskPreview={edit => previewTrackEdit("__mask__", "mask", "mask", edit)}
            />
          );
          break;
        case "camera":
          primaryContent = (
            <CameraTrackInspector
              scene={trackScene}
              disabled={trackDisabled}
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "track.update", track: trackId, ...patch }, { waitForInspector: true })}
            />
          );
          break;
        case "signal":
          primaryContent = (
            <SignalTrackInspector
              scene={trackScene}
              disabled={trackDisabled}
              canvasDragging={canvasDragging}
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "track.update", track: trackId, ...patch }, { waitForInspector: true })}
              onLayoutLinked={linked => onTrackLayoutLinked(trackId, linked)}
            />
          );
          break;
        case "rig":
          primaryContent = (
            <RigTrackInspector
              scene={trackScene}
              disabled={trackDisabled}
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "track.update", track: trackId, ...patch }, { waitForInspector: true })}
            />
          );
          break;
      }
    }
    inspectorPages = [{ id: meta.id, label: t(meta.labelKey), content: primaryContent }];
    if (attributes !== undefined && attributes.scene.kind === "audio" && attributes.scene.processes.length > 0) {
      inspectorPages.push({
        id: "process",
        label: t("studio.processing"),
        content: (
          <AudioTrackProcessInspector
            trackId={trackId}
            processes={attributes.scene.processes}
            disabled={trackDisabled}
            onProcessEdit={onEditTrackProcess}
            onParameterEdit={submitTrackEdit}
            onParameterPreview={previewTrackEdit}
          />
        ),
      });
    } else if (attributes !== undefined && attributes.scene.kind === "stack" && attributes.scene.isolate && attributes.scene.processes.length > 0) {
      inspectorPages.push({
        id: "process",
        label: t("studio.processing"),
        content: (
          <StackProcessInspector
            stackId={trackId}
            processes={attributes.scene.processes}
            disabled={trackDisabled}
            onProcessEdit={onEditTrackProcess}
            onParameterEdit={submitTrackEdit}
            onParameterPreview={previewTrackEdit}
          />
        ),
      });
    }
  } else if (selectedProjectItem === undefined || selectedTrack === undefined) {
    const mixAttributes = audioMixInspector?.scene.composition === scene.composition ? audioMixInspector : undefined;
    const mixDisabled = mixAttributes?.revision !== session.status.projectRevision;
    const createNextBus = () => {
      const used = new Set(scene.audioBuses.map(bus => bus.name));
      let index = scene.audioBuses.filter(bus => bus.id !== defaultNleAudioBusId).length + 1;
      while (used.has(t("audio.bus.defaultName", { index }))) index += 1;
      const name = t("audio.bus.defaultName", { index });
      onOperateAndAccept(
        { ...operationContext, kind: "audio-bus.create", name },
        {
          waitForInspector: true,
          onReceipt: receipt => {
            const created = receipt.result?.bus;
            if (typeof created === "string") onFocusBus(created, true);
          },
        },
      );
    };
    inspectorPages = [
      {
        id: "timeline",
        label: t("studio.timeline"),
        content: (
          <TimelineSettings
            name={currentComposition.name}
            canvas={currentComposition.canvas}
            colorSpace={currentComposition.colorSpace}
            endFrame={playbackEnd}
            editRate={scene.editRate}
            values={session.timeline.values}
            disabled={false}
            onName={name => void onTransact([{ kind: "composition.update", id: scene.composition, name }])}
            onCanvas={canvas => void onTransact([{ kind: "composition.update", id: scene.composition, canvas }])}
            onColorSpace={colorSpace => void onTransact([{ kind: "composition.update", id: scene.composition, colorSpace }])}
            onEditRate={editRate => void onTransact([{ kind: "project.update", editRate }])}
            onUpdateVal={(val, nextName) => onOperateAndAccept({ ...operationContext, kind: "val.update", val, name: nextName })}
            onRemoveVal={val => onOperateAndAccept({ ...operationContext, kind: "val.remove", val })}
          />
        ),
      },
      {
        id: "mix",
        label: t("studio.audioMix"),
        actions: (
          <button type="button" className="nle-properties-action" disabled={mixDisabled} onClick={createNextBus}>
            <Plus size={13} strokeWidth={2} aria-hidden="true"/>
            <span>{t("audio.bus.create")}</span>
          </button>
        ),
        content: mixAttributes === undefined
          ? <p className="nle-empty" role="status">{t("studio.loadingMix")}</p>
          : (
            <AudioMixInspector
              scene={mixAttributes.scene}
              disabled={mixDisabled}
              highlightedBus={highlightedBus}
              focusedBus={focusedBus}
              onFocusBus={busId => onFocusBus(busId, false)}
              onUpdateBus={(bus, patch: { readonly name?: string; readonly enabled?: boolean; readonly gain?: number | null; readonly pan?: number | null; readonly output?: string | null; readonly sends?: readonly NleAudioSend[] | null }) =>
                onOperateAndAccept({ ...operationContext, kind: "audio-bus.update", bus, ...patch }, { waitForInspector: true })}
              onRemoveBus={bus =>
                onOperateAndAccept({ ...operationContext, kind: "audio-bus.remove", bus }, { waitForInspector: true })}
              onBusProcessEdit={onEditBusProcess}
              onParameterEdit={(bus, process, section, field, value) => {
                void onCommand({
                  kind: "audio-mix-inspector.edit",
                  bus,
                  process,
                  section,
                  field,
                  value,
                  expectedProjectRevision: mixAttributes.revision,
                });
              }}
              onParameterPreview={(bus, process, section, field, value) => {
                if (value === undefined) drafts.cancel();
                else drafts.preview({ kind: "audio-mix-inspector.edit", bus, process, section, field, value });
              }}
            />
          ),
      },
    ];
  } else {
    inspectorTarget = selectedProjectItem.id;
    const namedParameters = selectedProjectItem.source === "component" || selectedProjectItem.kind === "adjust";
    const itemInspector = inspector?.scene.item === inspectorTarget ? inspector : undefined;
    const selectionLayer = session.canvas.layers.find(layer => layer.id === selection[0]);
    const rate = session.timeline.retimeRates[selectedProjectItem.id];
    const speedCurve = session.timeline.speedCurves[selectedProjectItem.id];
    const writes = {
      disabled: itemInspector?.revision !== session.status.projectRevision,
      onEdit: onInspectorEdit,
      onTextEdit: onInspectorEdit,
      gestures: {
        revision: itemInspector?.revision ?? -1,
        projectRevision: session.status.projectRevision,
        editVersion,
        disabled: false,
        previewCurve: (item, section, curve, edit) => edit === undefined ? drafts.cancel() : drafts.preview({ kind: "inspector.curve", item, section, curve, edit }),
        previewWheel: (item, section, edit) => edit === undefined ? drafts.cancel() : drafts.preview({ kind: "inspector.wheel", item, section, edit }),
        submitCurve: (item, section, curve, edit) => onCommitInspectorGesture(current => onSendCommand({
          kind: "inspector.curve", item, section, curve, edit, expectedProjectRevision: current.status.projectRevision,
        })),
        submitWheel: (item, section, edit) => onCommitInspectorGesture(current => onSendCommand({
          kind: "inspector.wheel", item, section, edit, expectedProjectRevision: current.status.projectRevision,
        })),
      } satisfies InspectorGestures,
      onInvoke: (item: string, section: string, collection: string, row: string | null, action: string) => onCommand({
        kind: "inspector.invoke",
        item,
        section,
        collection,
        row,
        action,
        expectedProjectRevision: session.status.projectRevision,
      }),
      onListEdit: (item: string, section: string, collection: string, edit: NleInspectorListEdit) => onCommand({
        kind: "inspector.list",
        item,
        section,
        collection,
        edit,
        expectedProjectRevision: session.status.projectRevision,
      }),
    };
    const timingSection = itemInspector?.scene.sections.find(section => section.id === nlePictureInspectorSections.timing);
    const speed = (rate !== undefined || speedCurve !== undefined || timingSection !== undefined) && (
      <SpeedInspector
        key={JSON.stringify([scene.composition, selectedProjectItem.id])}
        rate={rate}
        curve={speedCurve}
        canReverse={selectedProjectItem.signals.picture && !selectedProjectItem.signals.audio}
        frame={frame}
        editRate={scene.editRate}
        scope={{ ...operationContext, item: selectedProjectItem.id }}
        duration={selectedProjectItem.durationFrames * scene.editRate.denominator / scene.editRate.numerator}
        editVersion={editVersion}
        disabled={playing}
        onEdit={onPlace}
        timingSection={timingSection}
        canReconstruct={selectedProjectItem.source === "media" && selectedProjectItem.signals.picture && (rate !== undefined || speedCurve !== undefined)}
        timingDisabled={writes.disabled}
        onTimingEdit={writes.onEdit}
      />
    );
    const timeSeconds = scene.editRate.numerator > 0 ? frame * scene.editRate.denominator / scene.editRate.numerator : 0;
    const canvasPlacementFrame = selectionLayer === undefined ? undefined
      : pendingCanvasByItem.get(selectionLayer.id) ?? evaluateCanvasLayerFrame(selectionLayer, timeSeconds, session.canvas.values);
    const pictureExtent = pictureExtentForItem(inspectorTarget) ?? selectionLayer?.content;
    const alignment = selectionLayer !== undefined && canvasPlacementFrame !== undefined && (
      <PictureAlignment
        canvas={session.canvas.canvas}
        frame={canvasFrameBounds(canvasPlacementFrame)}
        disabled={canvasDragging || !selectionLayer.affordances.translate}
        onTranslate={(x, y) => onCommitCanvasDraft({
          id: selectionLayer.id,
          from: canvasPlacementFrame,
          anchor: { x: .5, y: .5 },
          frame: { ...canvasPlacementFrame, x: canvasPlacementFrame.x + x, y: canvasPlacementFrame.y + y },
        })}
      />
    );
    const subjectMeta = itemInspectorMeta(selectedProjectItem, selectedTrack);
    if (selectedProjectItem.kind === "adjust") {
      inspectorPages = [{
        id: subjectMeta.id,
        label: t(subjectMeta.labelKey),
        content: itemInspector === undefined
          ? <p className="nle-empty" role="status">{t("studio.loadingClip")}</p>
          : (
            <>
              <ProcessInspector scene={itemInspector.scene} onProcessEdit={onEditProcess} {...writes}/>
              <AdjustBlendInspector key={inspectorTarget} item={inspectorTarget} sections={itemInspector.scene.sections}
                adjustMask={itemInspector.scene.adjustMask} disabled={writes.disabled} onEdit={writes.onEdit}/>
            </>
          ),
      }];
    } else {
      inspectorPages = [{
        id: subjectMeta.id,
        label: t(subjectMeta.labelKey),
        content: itemInspector === undefined
          ? <p className="nle-empty" role="status">{t("studio.loadingClip")}</p>
          : (
            <ItemInspector
              item={inspectorTarget}
              sections={itemInspector.scene.sections.filter(section => !isPictureInspectorSection(section))}
              parameterTitle={namedParameters ? itemInspector.scene.title : undefined}
              details={(
                <>
                  <PictureInspector
                    key={inspectorTarget}
                    item={inspectorTarget}
                    sections={itemInspector.scene.sections}
                    alignment={alignment}
                    frame={selectionLayer?.frame}
                    pictureExtent={pictureExtent}
                    linkedLayoutCount={selectedTrack.layoutLinked ? selectedTrack.layoutCount : undefined}
                    {...writes}
                  />
                  {speed}
                </>
              )}
              {...writes}
            />
          ),
      }];
      if (itemInspector !== undefined && itemInspector.scene.processes.length > 0) {
        inspectorPages.push({
          id: "process",
          label: t("studio.processing"),
          content: <ProcessInspector scene={itemInspector.scene} onProcessEdit={onEditProcess} {...writes}/>,
        });
      }
    }
  }

  const fps = scene.editRate.denominator > 0 ? scene.editRate.numerator / scene.editRate.denominator : 30;
  const compositionDurationSeconds = fps > 0 && playbackEnd > 0 ? playbackEnd / fps : 1;
  const activeValues = inspector?.scene.values
    ?? transitionInspector?.scene.values
    ?? (trackInspector?.scene.kind === "audio" || trackInspector?.scene.kind === "stack" || trackInspector?.scene.kind === "space"
      ? trackInspector.scene.values
      : undefined)
    ?? audioMixInspector?.scene.values
    ?? session.canvas.values;

  return (
    <FieldDriverContext.Provider value={{
      playheadClock,
      fps,
      compositionDurationSeconds,
      ...(activeValues === undefined ? {} : { values: activeValues }),
      onSeekFrame,
      onRemoveAnimation,
    }}>
      <InspectorTabs
        key={JSON.stringify([scene.composition, inspectorPages[0].id, inspectorTarget])}
        pages={inspectorPages}
        requestedTab={inspectorTabRequest?.target === inspectorTarget ? inspectorTabRequest : undefined}
        onTabChange={onTabChange}
      />
    </FieldDriverContext.Provider>
  );
}
