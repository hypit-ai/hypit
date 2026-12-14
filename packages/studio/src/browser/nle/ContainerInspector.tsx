import {
  DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE,
  DEFAULT_NLE_PERSPECTIVE,
  nlePictureBlendModes,
  nlePictureMotionBlurAnchors,
  type NlePictureBlendMode,
  type NlePictureClipRect,
  type NlePictureMotionBlur,
  type NlePictureMotionBlurAnchor,
} from "@hypit/nle";
import type { NlePictureStackTransformPatch, NleStudioProcessEdit } from "@hypit/nle/session/protocol";
import {
  nlePictureProcessMaskSection,
  type NleCameraTrackInspectorScene,
  type NleInspectorEditValue,
  type NleInspectorEffectMaskEdit,
  type NleInspectorProcess,
  type NlePictureTrackInspectorScene,
  type NleRigTrackInspectorScene,
  type NleSignalTrackInspectorScene,
  type NleSpaceTrackInspectorScene,
  type NleStackTrackInspectorScene,
} from "@hypit/nle/surface";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";
import { IconButton } from "./common.js";
import { Check, NumberField, RangeField, Row, Section, SelectField, TextField, Toggle } from "./controls.js";
import { InspectorDraftContext } from "./draft-context.js";
import { EffectMaskSection } from "./EffectMaskSection.js";
import { ExactTimeRangeField } from "./ExactTimeField.js";
import { DrivenNumberField, DrivenRangeField } from "./FieldDriverBadge.js";
import { useNleT } from "./i18n.js";
import { InspectorParameterSection } from "./Inspector.js";

type ContainerPatch = {
  readonly name?: string | null;
  readonly enabled?: boolean;
  readonly transform?: NlePictureStackTransformPatch | null;
  readonly clip?: NlePictureClipRect | null;
  readonly opacity?: number | null;
  readonly blendMode?: NlePictureBlendMode | null;
  readonly motionBlur?: NlePictureMotionBlur | null;
};

const blendModeLabelKey = (mode: NlePictureBlendMode) => `blend.${mode}` as const;

export function PictureTrackInspector({
  scene,
  disabled,
  canvasDragging,
  onUpdate,
  onLayoutLinked,
}: {
  readonly scene: NlePictureTrackInspectorScene;
  readonly disabled: boolean;
  readonly canvasDragging: boolean;
  readonly onUpdate: (patch: { readonly name?: string | null; readonly enabled?: boolean }) => void;
  readonly onLayoutLinked: (linked: boolean) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  return (
    <Section
      title={t("audio.basics")}
      actions={(
        <div className="nle-process-actions">
          <Check disabled={locked} label={t("container.enabled")} checked={scene.enabled}
            onChange={enabled => onUpdate({ enabled })}/>
        </div>
      )}
    >
      <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={scene.name ?? ""} placeholder={t("track.picture")} disabled={locked}
          onCommit={value => {
            const trimmed = value.trim();
            const current = scene.name ?? "";
            if (trimmed !== current) onUpdate({ name: trimmed.length === 0 ? null : trimmed });
          }}/>
      </Row>
      {scene.inSpace === true && (
        <Row label={t("container.spaceContext")}>
          <span className="nle-readout">{t("container.inSpace")}</span>
        </Row>
      )}
      <Row label={t("container.layoutLink")}>
        <Toggle
          label={scene.layoutCount === 0
            ? t("timeline.track.noLinkableLayout")
            : scene.layoutLinked ? t("timeline.track.unlinkLayout") : t("timeline.track.linkLayout")}
          checked={scene.layoutLinked}
          disabled={locked || canvasDragging || scene.layoutCount === 0}
          onChange={onLayoutLinked}
        />
      </Row>
    </Section>
  );
}

export function StackInspector({
  scene,
  canvasSize,
  disabled,
  onUpdate,
  onRemove,
  onMaskEdit,
  onMaskPreview,
}: {
  readonly scene: NleStackTrackInspectorScene;
  readonly canvasSize: { readonly width: number; readonly height: number };
  readonly disabled: boolean;
  readonly onUpdate: (patch: ContainerPatch) => void;
  readonly onRemove: () => void;
  readonly onMaskEdit: (edit: NleInspectorEffectMaskEdit) => void;
  readonly onMaskPreview: (edit: NleInspectorEffectMaskEdit | undefined) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  const tf = scene.transform;
  const drivers = scene.drivers;
  const hasTransform = tf !== undefined || (drivers !== undefined && Object.keys(drivers).some(k => k !== "opacity"));
  const rigParent = tf?.parent ?? "";
  const rigOptions = [
    { value: "", label: t("container.parentNone") },
    ...scene.rigs.map(rig => ({ value: rig.id, label: rig.label })),
    ...(rigParent !== "" && !scene.rigs.some(rig => rig.id === rigParent)
      ? [{ value: rigParent, label: rigParent }] : []),
  ];
  const blendOptions = nlePictureBlendModes.map(mode => ({ value: mode, label: t(blendModeLabelKey(mode)) }));
  const anchorOptions = nlePictureMotionBlurAnchors.map(anchor => ({
    value: anchor,
    label: t(`motionBlur.anchor.${anchor}` as const),
  }));
  const updateTransform = (patch: NlePictureStackTransformPatch) => onUpdate({ transform: patch });
  const updateMotionBlur = (next: NlePictureMotionBlur | null) => onUpdate({ motionBlur: next });
  const clip = scene.clip;

  return <>
    <Section
      title={t("audio.basics")}
      actions={(
        <div className="nle-process-actions">
          <Check disabled={locked} label={t("container.enabled")} checked={scene.enabled}
            onChange={enabled => onUpdate({ enabled })}/>
          <IconButton
            label={scene.canRemove
              ? t("container.delete", { name: scene.name ?? t("track.stack") })
              : t("container.cannotDeleteNonEmpty")}
            disabled={locked || !scene.canRemove}
            onClick={onRemove}
          >
            <Trash2 size={14}/>
          </IconButton>
        </div>
      )}
    >
      <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={scene.name ?? ""} placeholder={t("track.stack")} disabled={locked}
          onCommit={value => {
            const trimmed = value.trim();
            const current = scene.name ?? "";
            if (trimmed !== current) onUpdate({ name: trimmed.length === 0 ? null : trimmed });
          }}/>
      </Row>
      <Row label={t("container.isolation")}>
        <span className="nle-readout">{scene.isolate ? t("container.isolation.isolated") : t("container.isolation.passThrough")}</span>
      </Row>
    </Section>

    <Section title={t("container.transform")} defaultOpen={hasTransform}>
      <Row label={t("inspector.position")}>
        <div className="nle-field-pair" role="group" aria-label={t("inspector.position")}>
          <DrivenNumberField driver={drivers?.x} label="X" prefix="X" value={tf?.x ?? 0} step={1} disabled={locked}
            onCommit={x => updateTransform({ x: x === 0 ? null : x })}/>
          <DrivenNumberField driver={drivers?.y} label="Y" prefix="Y" value={tf?.y ?? 0} step={1} disabled={locked}
            onCommit={y => updateTransform({ y: y === 0 ? null : y })}/>
        </div>
      </Row>
      <Row label={t("container.depthZ")}>
        <DrivenNumberField driver={drivers?.z} label={t("container.depthZ")} value={tf?.z ?? 0} unit="px" step={1} disabled={locked}
          onCommit={z => updateTransform({ z: z === 0 ? null : z })}/>
      </Row>
      {(scene.rigs.length > 0 || rigParent !== "") && (
        <Row label={t("container.parentRig")}>
          <SelectField label={t("container.parentRig")} value={rigParent} options={rigOptions} disabled={locked}
            onChange={value => updateTransform({ parent: value === "" ? null : value })}/>
        </Row>
      )}
      <Row label={t("inspector.scale")}>
        <div className="nle-field-pair" role="group" aria-label={t("inspector.scale")}>
          <DrivenNumberField driver={drivers?.scaleX} label="X" prefix="X" value={(tf?.scaleX ?? 1) * 100} min={0.01} unit="%" step={1} disabled={locked}
            onCommit={scaleX => updateTransform({ scaleX: scaleX === 100 ? null : scaleX / 100 })}/>
          <DrivenNumberField driver={drivers?.scaleY} label="Y" prefix="Y" value={(tf?.scaleY ?? 1) * 100} min={0.01} unit="%" step={1} disabled={locked}
            onCommit={scaleY => updateTransform({ scaleY: scaleY === 100 ? null : scaleY / 100 })}/>
        </div>
      </Row>
      <Row label={t("container.scaleZ")}>
        <DrivenNumberField driver={drivers?.scaleZ} label={t("container.scaleZ")} value={(tf?.scaleZ ?? 1) * 100} min={0.01} unit="%" step={1} disabled={locked}
          onCommit={scaleZ => updateTransform({ scaleZ: scaleZ === 100 ? null : scaleZ / 100 })}/>
      </Row>
      <Row label={t("container.rotationZ")}>
        <DrivenNumberField driver={drivers?.rotationZ} label={t("container.rotationZ")} value={tf?.rotationZ ?? 0} unit="°" step={1} disabled={locked}
          onCommit={rotationZ => updateTransform({ rotationZ: rotationZ === 0 ? null : rotationZ })}/>
      </Row>
      <Row label={t("inspector.perspective3d")}>
        <div className="nle-field-pair" role="group" aria-label={t("inspector.perspective3d")}>
          <DrivenNumberField driver={drivers?.rotationX} label="X" prefix="X" value={tf?.rotationX ?? 0} unit="°" step={1} disabled={locked}
            onCommit={rotationX => updateTransform({ rotationX: rotationX === 0 ? null : rotationX })}/>
          <DrivenNumberField driver={drivers?.rotationY} label="Y" prefix="Y" value={tf?.rotationY ?? 0} unit="°" step={1} disabled={locked}
            onCommit={rotationY => updateTransform({ rotationY: rotationY === 0 ? null : rotationY })}/>
        </div>
      </Row>
      <Row label={t("inspector.anchor")}>
        <div className="nle-field-pair" role="group" aria-label={t("inspector.anchor")}>
          <NumberField label="X" prefix="X" value={tf?.anchorX ?? 0} unit="px" step={1} disabled={locked}
            onCommit={anchorX => updateTransform({ anchorX: anchorX === 0 ? null : anchorX })}/>
          <NumberField label="Y" prefix="Y" value={tf?.anchorY ?? 0} unit="px" step={1} disabled={locked}
            onCommit={anchorY => updateTransform({ anchorY: anchorY === 0 ? null : anchorY })}/>
        </div>
      </Row>
      <Row label={t("container.perspective")}>
        <DrivenNumberField driver={drivers?.perspective} label={t("container.perspective")} value={tf?.perspective ?? DEFAULT_NLE_PERSPECTIVE}
          min={100} max={10000} unit="px" step={10} disabled={locked}
          onCommit={perspective => updateTransform({ perspective: perspective === DEFAULT_NLE_PERSPECTIVE ? null : perspective })}/>
      </Row>
    </Section>

    {scene.isolate && (
      <Section title={t("inspector.blend")}>
        <DrivenRangeField driver={drivers?.opacity} label={t("container.opacity")} value={scene.opacity * 100} unit="%" step={1}
          range={{ minimum: 0, maximum: 100 }} disabled={locked}
          onCommit={opacity => onUpdate({ opacity: opacity >= 100 ? null : opacity / 100 })}/>
        <Row label={t("container.blendMode")}>
          <SelectField label={t("container.blendMode")} value={scene.blendMode} options={blendOptions} disabled={locked}
            onChange={value => onUpdate({ blendMode: value === "normal" ? null : value as NlePictureBlendMode })}/>
        </Row>
        <Row label={t("container.motionBlur")}>
          <Toggle label={t("container.motionBlur")} checked={scene.motionBlur !== undefined} disabled={locked}
            onChange={enabled => updateMotionBlur(enabled ? {} : null)}/>
        </Row>
        {scene.motionBlur !== undefined && <>
          <RangeField label={t("container.shutterAngle")}
            value={scene.motionBlur.shutterAngle ?? DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE}
            unit="°" step={15} range={{ minimum: 15, maximum: 360 }} disabled={locked}
            onCommit={shutterAngle => updateMotionBlur({
              ...(shutterAngle === DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE ? {} : { shutterAngle }),
              ...(scene.motionBlur?.anchor === undefined ? {} : { anchor: scene.motionBlur.anchor }),
            })}/>
          <Row label={t("container.shutterAnchor")}>
            <SelectField label={t("container.shutterAnchor")} value={scene.motionBlur.anchor ?? "centered"}
              options={anchorOptions} disabled={locked}
              onChange={anchor => updateMotionBlur({
                ...(scene.motionBlur?.shutterAngle === undefined ? {} : { shutterAngle: scene.motionBlur.shutterAngle }),
                ...(anchor === "centered" ? {} : { anchor: anchor as NlePictureMotionBlurAnchor }),
              })}/>
          </Row>
        </>}
        <Row label={t("container.clipRect")}>
          <Toggle label={t("container.clipRect")} checked={clip !== undefined} disabled={locked}
            onChange={enabled => onUpdate({
              clip: enabled ? { x: 0, y: 0, width: canvasSize.width, height: canvasSize.height } : null,
            })}/>
        </Row>
        {clip !== undefined && <>
          <Row label={t("inspector.position")}>
            <div className="nle-field-pair" role="group" aria-label={t("container.clipRect")}>
              <NumberField label="X" prefix="X" value={clip.x} step={1} disabled={locked}
                onCommit={x => onUpdate({ clip: { ...clip, x } })}/>
              <NumberField label="Y" prefix="Y" value={clip.y} step={1} disabled={locked}
                onCommit={y => onUpdate({ clip: { ...clip, y } })}/>
            </div>
          </Row>
          <Row label={t("inspector.size")}>
            <div className="nle-field-pair" role="group" aria-label={t("container.clipRect")}>
              <NumberField label="W" prefix="W" value={clip.width} min={1} step={1} disabled={locked}
                onCommit={width => onUpdate({ clip: { ...clip, width } })}/>
              <NumberField label="H" prefix="H" value={clip.height} min={1} step={1} disabled={locked}
                onCommit={height => onUpdate({ clip: { ...clip, height } })}/>
            </div>
          </Row>
        </>}
        {scene.mask !== undefined && (
          <InspectorDraftContext.Provider value={(_section, _field, value) => onMaskPreview(value as NleInspectorEffectMaskEdit | undefined)}>
            <EffectMaskSection key={scene.id} section="mask" mask={scene.mask} disabled={locked} onEdit={onMaskEdit}/>
          </InspectorDraftContext.Provider>
        )}
      </Section>
    )}
  </>;
}

export function StackProcessInspector({
  stackId,
  processes,
  disabled,
  onProcessEdit,
  onParameterEdit,
  onParameterPreview,
}: {
  readonly stackId: string;
  readonly processes: readonly NleInspectorProcess[];
  readonly disabled: boolean;
  readonly onProcessEdit: (edit: NleStudioProcessEdit) => void;
  readonly onParameterEdit: (process: string, section: string, field: string, value: NleInspectorEditValue) => void;
  readonly onParameterPreview: (process: string, section: string, field: string, value: NleInspectorEditValue | undefined) => void;
}) {
  const t = useNleT();
  const target = { kind: "stack" as const, stack: stackId };
  return <>{processes.map((process, index) => {
    const editable = !disabled && process.editable;
    const before = processes[index + 2]?.id;
    const maskSection = nlePictureProcessMaskSection(process.id);
    return (
      <InspectorDraftContext.Provider
        key={process.id}
        value={(section, field, value) => onParameterPreview(process.id, section, field, value)}
      >
        <InspectorParameterSection
          title={process.label}
          item={stackId}
          sections={process.sections}
          disabled={!editable}
          onEdit={(section, field, value) => onParameterEdit(process.id, section, field, value)}
          actions={(
            <div className="nle-process-actions">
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
            </div>
          )}
          footer={process.mask !== undefined ? (
            <EffectMaskSection
              key={`${process.id}:mask`}
              section={maskSection}
              mask={process.mask}
              disabled={!editable}
              onEdit={edit => onParameterEdit(process.id, maskSection, "mask", edit)}
            />
          ) : undefined}
          children={process.activeRange === undefined ? undefined : (
            <ExactTimeRangeField
              label={t("inspector.activeRange")}
              value={process.activeRange}
              disabled={!editable}
              onEdit={activeRange => onProcessEdit({ kind: "process.update", target, process: process.id, activeRange })}
            />
          )}
        />
      </InspectorDraftContext.Provider>
    );
  })}</>;
}

export function SpaceInspector({
  scene,
  disabled,
  onUpdate,
  onRemove,
  onMaskEdit,
  onMaskPreview,
}: {
  readonly scene: NleSpaceTrackInspectorScene;
  readonly disabled: boolean;
  readonly onUpdate: (patch: ContainerPatch) => void;
  readonly onRemove: () => void;
  readonly onMaskEdit: (edit: NleInspectorEffectMaskEdit) => void;
  readonly onMaskPreview: (edit: NleInspectorEffectMaskEdit | undefined) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  const blendOptions = nlePictureBlendModes.map(mode => ({ value: mode, label: t(blendModeLabelKey(mode)) }));
  const anchorOptions = nlePictureMotionBlurAnchors.map(anchor => ({
    value: anchor,
    label: t(`motionBlur.anchor.${anchor}` as const),
  }));
  const updateMotionBlur = (next: NlePictureMotionBlur | null) => onUpdate({ motionBlur: next });

  return <>
    <Section
      title={t("audio.basics")}
      actions={(
        <div className="nle-process-actions">
          <Check disabled={locked} label={t("container.enabled")} checked={scene.enabled}
            onChange={enabled => onUpdate({ enabled })}/>
          <IconButton
            label={scene.canRemove
              ? t("container.delete", { name: scene.name ?? t("track.space") })
              : t("container.cannotDeleteNonEmpty")}
            disabled={locked || !scene.canRemove}
            onClick={onRemove}
          >
            <Trash2 size={14}/>
          </IconButton>
        </div>
      )}
    >
      <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={scene.name ?? ""} placeholder={t("track.space")} disabled={locked}
          onCommit={value => {
            const trimmed = value.trim();
            const current = scene.name ?? "";
            if (trimmed !== current) onUpdate({ name: trimmed.length === 0 ? null : trimmed });
          }}/>
      </Row>
    </Section>

    <Section title={t("inspector.blend")}>
      <DrivenRangeField driver={scene.drivers?.opacity} label={t("container.opacity")} value={scene.opacity * 100} unit="%" step={1}
        range={{ minimum: 0, maximum: 100 }} disabled={locked}
        onCommit={opacity => onUpdate({ opacity: opacity >= 100 ? null : opacity / 100 })}/>
      <Row label={t("container.blendMode")}>
        <SelectField label={t("container.blendMode")} value={scene.blendMode} options={blendOptions} disabled={locked}
          onChange={value => onUpdate({ blendMode: value === "normal" ? null : value as NlePictureBlendMode })}/>
      </Row>
      <Row label={t("container.motionBlur")}>
        <Toggle label={t("container.motionBlur")} checked={scene.motionBlur !== undefined} disabled={locked}
          onChange={enabled => updateMotionBlur(enabled ? {} : null)}/>
      </Row>
      {scene.motionBlur !== undefined && <>
        <RangeField label={t("container.shutterAngle")}
          value={scene.motionBlur.shutterAngle ?? DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE}
          unit="°" step={15} range={{ minimum: 15, maximum: 360 }} disabled={locked}
          onCommit={shutterAngle => updateMotionBlur({
            ...(shutterAngle === DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE ? {} : { shutterAngle }),
            ...(scene.motionBlur?.anchor === undefined ? {} : { anchor: scene.motionBlur.anchor }),
          })}/>
        <Row label={t("container.shutterAnchor")}>
          <SelectField label={t("container.shutterAnchor")} value={scene.motionBlur.anchor ?? "centered"}
            options={anchorOptions} disabled={locked}
            onChange={anchor => updateMotionBlur({
              ...(scene.motionBlur?.shutterAngle === undefined ? {} : { shutterAngle: scene.motionBlur.shutterAngle }),
              ...(anchor === "centered" ? {} : { anchor: anchor as NlePictureMotionBlurAnchor }),
            })}/>
        </Row>
      </>}
      {scene.mask !== undefined && (
        <InspectorDraftContext.Provider value={(_section, _field, value) => onMaskPreview(value as NleInspectorEffectMaskEdit | undefined)}>
          <EffectMaskSection key={scene.id} section="mask" mask={scene.mask} disabled={locked} onEdit={onMaskEdit}/>
        </InspectorDraftContext.Provider>
      )}
    </Section>
  </>;
}

export function CameraTrackInspector({
  scene,
  disabled,
  onUpdate,
}: {
  readonly scene: NleCameraTrackInspectorScene;
  readonly disabled: boolean;
  readonly onUpdate: (patch: { readonly name?: string | null; readonly enabled?: boolean }) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  return (
    <Section
      title={t("audio.basics")}
      actions={(
        <div className="nle-process-actions">
          <Check disabled={locked} label={t("container.enabled")} checked={scene.enabled}
            onChange={enabled => onUpdate({ enabled })}/>
        </div>
      )}
    >
      <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={scene.name ?? ""} placeholder={t("track.camera")} disabled={locked}
          onCommit={value => {
            const trimmed = value.trim();
            const current = scene.name ?? "";
            if (trimmed !== current) onUpdate({ name: trimmed.length === 0 ? null : trimmed });
          }}/>
      </Row>
      <Row label={t("container.shotCount")}>
        <span className="nle-readout">{scene.shotCount}</span>
      </Row>
    </Section>
  );
}

function ReferencedBySection({ referencedBy }: { readonly referencedBy: readonly { readonly label: string }[] }) {
  const t = useNleT();
  return (
    <Section title={t("container.referencedBy")} defaultOpen={referencedBy.length > 0}>
      {referencedBy.length === 0
        ? <p className="nle-inspector-readout">{t("container.unreferenced")}</p>
        : <ul className="nle-ref-list">{referencedBy.map((entry, index) => <li key={index}>{entry.label}</li>)}</ul>}
    </Section>
  );
}

export function SignalTrackInspector({
  scene,
  disabled,
  canvasDragging,
  onUpdate,
  onLayoutLinked,
}: {
  readonly scene: NleSignalTrackInspectorScene;
  readonly disabled: boolean;
  readonly canvasDragging: boolean;
  readonly onUpdate: (patch: { readonly name?: string | null; readonly enabled?: boolean }) => void;
  readonly onLayoutLinked: (linked: boolean) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  return <>
    <Section
      title={t("audio.basics")}
      actions={(
        <div className="nle-process-actions">
          <Check disabled={locked} label={t("container.enabled")} checked={scene.enabled}
            onChange={enabled => onUpdate({ enabled })}/>
        </div>
      )}
    >
      <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={scene.name ?? ""} placeholder={t("track.signal")} disabled={locked}
          onCommit={value => {
            const trimmed = value.trim();
            const current = scene.name ?? "";
            if (trimmed !== current) onUpdate({ name: trimmed.length === 0 ? null : trimmed });
          }}/>
      </Row>
      <Row label={t("container.layoutLink")}>
        <Toggle
          label={scene.layoutCount === 0
            ? t("timeline.track.noLinkableLayout")
            : scene.layoutLinked ? t("timeline.track.unlinkLayout") : t("timeline.track.linkLayout")}
          checked={scene.layoutLinked}
          disabled={locked || canvasDragging || scene.layoutCount === 0}
          onChange={onLayoutLinked}
        />
      </Row>
    </Section>
    <ReferencedBySection referencedBy={scene.referencedBy}/>
  </>;
}

export function RigTrackInspector({
  scene,
  disabled,
  onUpdate,
}: {
  readonly scene: NleRigTrackInspectorScene;
  readonly disabled: boolean;
  readonly onUpdate: (patch: { readonly name?: string | null; readonly enabled?: boolean }) => void;
}) {
  const t = useNleT();
  const locked = disabled || !scene.editable;
  return <>
    <Section
      title={t("audio.basics")}
      actions={(
        <div className="nle-process-actions">
          <Check disabled={locked} label={t("container.enabled")} checked={scene.enabled}
            onChange={enabled => onUpdate({ enabled })}/>
        </div>
      )}
    >
      <Row label={t("audio.name")}>
        <TextField label={t("audio.name")} value={scene.name ?? ""} placeholder={t("track.rig")} disabled={locked}
          onCommit={value => {
            const trimmed = value.trim();
            const current = scene.name ?? "";
            if (trimmed !== current) onUpdate({ name: trimmed.length === 0 ? null : trimmed });
          }}/>
      </Row>
    </Section>
    <ReferencedBySection referencedBy={scene.referencedBy}/>
  </>;
}
