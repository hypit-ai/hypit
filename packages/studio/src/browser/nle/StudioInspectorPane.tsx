import { Plus } from "lucide-react";
import { defaultNleAudioBusId, type NleAudioCrossfadeCurve, type NleAudioSend, type NlePictureExtent } from "@hypit/nle";
import type {
  NleStudioOpenProjection,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioPreviewProjection,
  NleStudioProcessEdit,
} from "@hypit/nle/session/protocol";
import { nlePictureInspectorSections, type NleEditingSurfaceCommand, type NleInspectorAnimateTarget, type NleInspectorEditValue, type NleInspectorTarget } from "@hypit/nle/surface";
import type { TimelineIndex } from "@hypit/nle/timeline";
import type {
  NleAudioMixInspectorScene,
  NleInspectorScene,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "./api.js";
import { AudioCrossfadeInspector, AudioMixInspector, AudioTrackInspector, AudioTrackProcessInspector } from "./AudioInspector.js";
import { canvasFrameBounds, evaluateCanvasLayerFrame, isCanvasFrame25d, isCanvasFrameBackfaceCulled, type CanvasDraft, type CanvasFrame } from "./canvas-geometry.js";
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
  type InspectorFormWrites,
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
  readonly transitionInspector: { readonly scene: NleTransitionInspectorScene; readonly revision: string } | undefined;
  readonly trackInspector: { readonly scene: NleTrackInspectorScene; readonly revision: string } | undefined;
  readonly audioMixInspector: { readonly scene: NleAudioMixInspectorScene; readonly revision: string } | undefined;
  readonly inspector: { readonly scene: NleInspectorScene; readonly revision: string } | undefined;
  readonly focusedBus: { readonly id: string; readonly revealToken?: number } | undefined;
  readonly inspectorTabRequest: { readonly id: string; readonly target: string; readonly token: number } | undefined;
  readonly highlightedBus: string | undefined;
  readonly editVersion: number;
  readonly revisionOrder: (revision: string) => number;
  readonly playheadClock: PlayheadClock;
  readonly frame: number;
  readonly playbackEnd: number;
  readonly canvasDragging: boolean;
  readonly pendingCanvasByItem: ReadonlyMap<string, CanvasFrame>;
  readonly pictureExtentForItem: (itemId: string) => NlePictureExtent | undefined;
  readonly drafts: NleDraftClient;
  readonly operationContext: { readonly composition: string; readonly expectedRevision: string };
  readonly onTabChange: (tabId: string) => void;
  readonly onFocusBus: (busId: string, bumpToken?: boolean) => void;
  readonly onCommand: (value: NleEditingSurfaceCommand) => Promise<void>;
  readonly onSendCommand: (command: NleEditingSurfaceCommand) => Promise<{ readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>;
  readonly onOperateAndAccept: (operation: NleStudioOperation, options?: { readonly waitForInspector?: boolean; readonly onReceipt?: (receipt: NleStudioOperationReceipt) => void }) => Promise<void>;
  readonly onInspectorEdit: (section: string, field: string, value: NleInspectorEditValue) => Promise<void> | undefined;
  readonly onCommitInspectorGesture: (
    submit: (current: NleStudioOpenProjection) => Promise<NleStudioOperationReceipt | { readonly receipt: NleStudioOperationReceipt; readonly preview?: NleStudioPreviewProjection }>,
  ) => Promise<string | undefined>;
  readonly onEditProcess: (edit: NleStudioProcessEdit) => void;
  readonly onEditTrackProcess: (edit: NleStudioProcessEdit) => void;
  readonly onEditBusProcess: (edit: NleStudioProcessEdit) => void;
  readonly onUpdateCrossfade: (id: string, patch: { readonly curve: NleAudioCrossfadeCurve }) => void;
  readonly onCommitCanvasDraft: (draft: CanvasDraft) => void;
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
  revisionOrder,
  playheadClock,
  frame,
  playbackEnd,
  canvasDragging,
  pendingCanvasByItem,
  pictureExtentForItem,
  drafts,
  operationContext,
  onTabChange,
  onFocusBus,
  onCommand,
  onSendCommand,
  onOperateAndAccept,
  onInspectorEdit,
  onCommitInspectorGesture,
  onEditProcess,
  onEditTrackProcess,
  onEditBusProcess,
  onUpdateCrossfade,
  onCommitCanvasDraft,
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

  const makeFormWrites = (target: NleInspectorTarget, revision: string): InspectorFormWrites => ({
    gestures: {
      revision,
      currentRevision: session.status.revision,
      revisionOrder,
      editVersion,
      disabled: false,
      previewCurve: (_id, section, curve, edit) =>
        edit === undefined ? drafts.cancel() : drafts.preview({ kind: "inspector.curve", target, section, curve, edit }),
      previewWheel: (_id, section, edit) =>
        edit === undefined ? drafts.cancel() : drafts.preview({ kind: "inspector.wheel", target, section, edit }),
      submitCurve: (_id, section, curve, edit) => onCommitInspectorGesture(current => onSendCommand({
        kind: "inspector.curve", target, section, curve, edit, expectedRevision: current.status.revision,
      })),
      submitWheel: (_id, section, edit) => onCommitInspectorGesture(current => onSendCommand({
        kind: "inspector.wheel", target, section, edit, expectedRevision: current.status.revision,
      })),
    } satisfies InspectorGestures,
    onInvoke: (_id, section, collection, row, action) => void onCommand({
      kind: "inspector.invoke",
      target,
      section,
      collection,
      row,
      action,
      expectedRevision: session.status.revision,
    }),
    onListEdit: (_id, section, collection, edit) => onCommand({
      kind: "inspector.list",
      target,
      section,
      collection,
      edit,
      expectedRevision: session.status.revision,
    }),
  });

  if (selectedTransition !== undefined) {
    const { id } = selectedTransition;
    const attributes = transitionInspector?.scene.id === id ? transitionInspector : undefined;
    inspectorTarget = id;
    const submitTransitionEdit = (section: string, field: string, value: NleInspectorEditValue) => {
      if (attributes === undefined) return;
      void onCommand({
        kind: "transition-inspector.edit",
        transition: id,
        expectedRevision: attributes.revision,
        section,
        field,
        value,
      });
    };
    const transitionFormWrites = attributes === undefined
      ? undefined
      : makeFormWrites({ kind: "transition", transition: id }, attributes.revision);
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
            disabled={!attributes.scene.editable || attributes.revision !== session.status.revision}
            onEdit={submitTransitionEdit}
            onTextEdit={submitTransitionEdit}
            {...transitionFormWrites}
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
    const trackDisabled = attributes?.revision !== session.status.revision;
    const submitTrackEdit = (process: string, section: string, field: string, value: NleInspectorEditValue) => {
      if (attributes === undefined) return;
      void onCommand({
        kind: "track-inspector.edit",
        track: trackId,
        process,
        section,
        field,
        value,
        expectedRevision: attributes.revision,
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
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "track.update", track: trackId, ...patch }, { waitForInspector: true })}
            />
          );
          break;
        case "picture":
          primaryContent = (
            <PictureTrackInspector
              scene={trackScene}
              disabled={trackDisabled}
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "track.update", track: trackId, ...patch }, { waitForInspector: true })}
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
              onUpdate={patch => onOperateAndAccept({ ...operationContext, kind: "track.update", track: trackId, ...patch }, { waitForInspector: true })}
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
            formWritesForProcess={processId => makeFormWrites({ kind: "track", track: trackId, process: processId }, attributes.revision)}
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
            formWritesForProcess={processId => makeFormWrites({ kind: "track", track: trackId, process: processId }, attributes.revision)}
          />
        ),
      });
    }
  } else if (selectedProjectItem === undefined || selectedTrack === undefined) {
    const mixAttributes = audioMixInspector?.scene.composition === scene.composition ? audioMixInspector : undefined;
    const mixDisabled = mixAttributes?.revision !== session.status.revision;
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
            displayTransform={currentComposition.displayTransform}
            endFrame={playbackEnd}
            editRate={scene.editRate}
            disabled={false}
            onName={name => onOperateAndAccept({ ...operationContext, kind: "composition.update", name })}
            onCanvas={canvas => onOperateAndAccept({ ...operationContext, kind: "composition.update", width: canvas.width, height: canvas.height })}
            onColorSpace={colorSpace => onOperateAndAccept({ ...operationContext, kind: "composition.update", colorSpace })}
            onDisplayTransform={displayTransform => onOperateAndAccept({ ...operationContext, kind: "composition.update", displayTransform })}
            onEditRate={editRate => onOperateAndAccept({ ...operationContext, kind: "project.update", editRate })}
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
                  expectedRevision: mixAttributes.revision,
                });
              }}
              onParameterPreview={(bus, process, section, field, value) => {
                if (value === undefined) drafts.cancel();
                else drafts.preview({ kind: "audio-mix-inspector.edit", bus, process, section, field, value });
              }}
              formWritesForProcess={(bus, processId) => makeFormWrites({ kind: "bus", bus, process: processId }, mixAttributes.revision)}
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
    const itemFormWrites = makeFormWrites({ kind: "item", item: inspectorTarget }, itemInspector?.revision ?? "");
    const writes = {
      disabled: itemInspector?.revision !== session.status.revision,
      onEdit: onInspectorEdit,
      onTextEdit: onInspectorEdit,
      gestures: itemFormWrites.gestures!,
      onInvoke: itemFormWrites.onInvoke!,
      onListEdit: itemFormWrites.onListEdit!,
    };
    const timingSection = itemInspector?.scene.sections.find(section => section.id === nlePictureInspectorSections.timing);
    const timingCap = session.timeline.timingCapabilities[selectedProjectItem.id];
    const trackLocked = timelineIndex.trackOf(selectedProjectItem.id)?.locked === true;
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
        disabled={writes.disabled || trackLocked}
        onEdit={edit => onOperateAndAccept(edit, { waitForInspector: true })}
        timingSection={timingSection}
        canPosterize={timingCap?.posterize ?? false}
        canReconstruct={timingCap?.reconstruction ?? false}
        timingDisabled={writes.disabled || trackLocked}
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
        frame={canvasFrameBounds(canvasPlacementFrame, session.canvas.canvas)}
        disabled={
          canvasDragging
          || !selectionLayer.affordances.translate
          || isCanvasFrame25d(canvasPlacementFrame)
          || isCanvasFrameBackfaceCulled(canvasPlacementFrame, session.canvas.canvas)
        }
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
  const activeValues = session.canvas.values;

  return (
    <FieldDriverContext.Provider value={{
      playheadClock,
      fps,
      frameRate: scene.editRate,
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
