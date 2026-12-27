import { assertProjectRelativePath, assertSystemFontFamily, negotiateLocale } from "@hypit/project";
import { resolveNleItemTitle } from "./item-title.js";
import { nleTransitionMaximumDuration, nleTransitionWindow } from "../transition-cut.js";
import { findNleComposition, nleCompositionDuration } from "../project.js";
import type { NleEditingContext, NleInspectorTarget } from "./types.js";
import type { PackageSymbol } from "../implementation.js";
import { collectFontSlotPaths, fontAssetSlotName } from "../delivery/text.js";
import {
  isSubtreePath,
  parameterRecordOptions,
  parameterRecordUseCounts,
  planNleHostAssetEdit,
  planNleOperatorParameterSource,
  planNleParameterSource,
  resolveNleComponentItem,
  resolveNleProcess,
  resolveNleTransition,
  type NleParameterSourceEdit,
} from "../managed-parameters.js";
import {
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalRational,
  exactTemporalZero,
  isAffineTemporalMapPiece,
  multiplyRational,
  rational,
  rationalToNumber,
  subtractExactTemporalValues,
  type ExactTemporalValue,
  type TemporalRate,
} from "@hypit/temporal/algebra";
import { nleProcessControlDuration } from "../process-time.js";
import { nleLinearTimeMapping } from "../source-time.js";
import { planNleSpatialEdit } from "../spatial-authoring.js";
import { indexNleComposition, indexNleProject } from "../indexing.js";
import { enumerateNleCompositionSignalRefs, projectCompositionParents } from "../references.js";
import {
  DEFAULT_NLE_CAMERA_FAR,
  DEFAULT_NLE_CAMERA_NEAR,
  DEFAULT_NLE_PERSPECTIVE,
  defaultNleCameraFov,
  normalizeNleCameraTransform,
  normalizeNlePictureCropInsets,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
  normalizeNleRigTransform,
  normalizeNleStackTransform,
} from "../picture.js";
import {
  defaultNleAudioBusId,
  DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE,
  findNlePictureSpace,
  findNlePictureStack,
  flattenNlePictureSpaces,
  flattenNlePictureTracks,
  isNlePictureSpace,
  isNlePictureStack,
  nleEffectMaskChannels,
  nlePathEffectMaskModes,
  nlePictureBlendModes,
  nlePictureMotionBlurAnchors,
  type NleAdjustItem,
  type NleAssetReference,
  type NleAudioBus,
  type NleAudioBusProcess,
  type NleAudioItem,
  type NleAudioItemProcess,
  type NleAudioTrack,
  type NleAudioTrackProcess,
  type NleComponentItem,
  type NleComposition,
  type NleEffectMask,
  type NleEffectMaskChannel,
  type NleIsolatedPictureStack,
  type NleItem,
  type NleParameterGroup,
  type NlePathEffectMask,
  type NlePathEffectMaskEntry,
  type NlePathEffectMaskMode,
  type NlePictureBlendMode,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureCameraTransform,
  type NlePictureCropInsets,
  type NlePictureEffectMask,
  type NlePictureFit,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureItem,
  type NlePictureLayer,
  type NlePictureMotionBlur,
  type NlePictureMotionBlurAnchor,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureRigTransform,
  type NlePictureSpace,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProcess,
  type NleProject,
  type NleTimeMapping,
  type NleValueChannel,
} from "../types.js";
import { formatNlePathString, type NleAnimatedPath, type NleAnimatedTrack, type NleAnimatedValueType, type NleAnimationMap } from "../animated.js";
import type { NleComponentDefinitions } from "./component-definition.js";
import { applyNleTransaction, type NleCommand, type NleTransaction } from "../transaction.js";
import type {
  NleAuthoringHost,
  NleComponentAuthoringContext,
  NleProcessAddress,
  NleProcessAuthoringContext,
  NleTransitionAuthoringContext,
} from "./authoring.js";
import { assertContributionOwner, packageSymbolKey } from "./symbol.js";
import { isNleInspectorButtonIcon, nleAudioInspectorSections, nlePictureInspectorSections, nlePictureProcessMaskSectionPrefix } from "./projection-types.js";
import { resolveEffectiveLockedTracks } from "./projection.js";
import type {
  NleAudioMixInspectorScene,
  NleInspectorAnimateTarget,
  NleInspectorAudioBus,
  NleInspectorAudioBusInput,
  NleInspectorColorWheelEdit,
  NleInspectorCurve,
  NleInspectorCurveEdit,
  NleInspectorCurvePlot,
  NleInspectorEffectMask,
  NleInspectorEffectMaskEdit,
  NleInspectorEffectMaskPath,
  NleInspectorField,
  NleInspectorFieldDisplayTransform,
  NleInspectorFieldDraft,
  NleInspectorFieldDriver,
  NleInspectorFontValue,
  NleInspectorListEdit,
  NleInspectorPictureInput,
  NleInspectorPictureInputEdit,
  NleInspectorPictureInputOption,
  NleInspectorPictureInputValue,
  NleInspectorProcess,
  NleInspectorScene,
  NleInspectorSection,
  NleInspectorFormDraft,
  NleInspectorOperatorDraft,
  NleInspectorTextEdit,
  NleInspectorEditValue,
  NleInspectorTimeRange,
  NleInspectorValue,
  NleObservedAudioStream,
  NleTimelineItemObservation,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "./projection-types.js";

export const nleInspectorPresentationContributionKind = "hypit.nle-inspector-presentation";

export type NleInspectorText = ((key: string, fallback: string) => string) & { readonly locale?: string };
export type NleInspectorPackageMessage = (packageName: string, locale: string | undefined, key: string, fallback: string) => string;

export type NleAnimatablePathDeclaration = import("./animation-authoring.js").NleAnimationProperty;

export type NleInspectorPictureInputDeclaration = {
  readonly name: string;
  readonly label: string;
  readonly labelMessage?: string;
  readonly required?: boolean;
  readonly defaultFit?: import("../types.js").NlePictureFit;
  readonly space?: "frame" | "source";
};

export type NleInspectorComponentPresentation = {
  readonly component: PackageSymbol;
  readonly title: string;
  readonly titleMessage?: string;
  readonly pictureInputs?: readonly NleInspectorPictureInputDeclaration[];
  readonly animatablePaths?: readonly NleAnimatablePathDeclaration[];
  readonly project?: (context: NleComponentAuthoringContext, text: NleInspectorText) => NleInspectorFormDraft;
};

export type NleInspectorBusInputDeclaration = {
  readonly name: string;
  readonly label: string;
  readonly labelMessage?: string;
};

export type NleInspectorOperatorPresentation = {
  readonly operator: PackageSymbol;
  readonly title: string;
  readonly titleMessage?: string;
  /** Omit occurrence timing controls for a time-invariant treatment. */
  readonly processTiming?: false;
  /** Optional auxiliary Bus input ports consumed by this Audio Bus Operator (e.g. sidechain). */
  readonly busInputs?: readonly NleInspectorBusInputDeclaration[];
  /** Optional typed Picture signal input ports consumed by this Picture Operator. */
  readonly pictureInputs?: readonly NleInspectorPictureInputDeclaration[];
  readonly animatablePaths?: readonly NleAnimatablePathDeclaration[];
  readonly processTitle?: (process: NleProcess, text: NleInspectorText) => string;
  readonly project?: (context: NleProcessAuthoringContext, text: NleInspectorText) => NleInspectorOperatorDraft;
};

export type NleInspectorTransitionPresentation = {
  readonly operator: PackageSymbol;
  readonly title: string;
  readonly titleMessage?: string;
  readonly pictureInputs?: readonly NleInspectorPictureInputDeclaration[];
  readonly animatablePaths?: readonly NleAnimatablePathDeclaration[];
  readonly project?: (context: NleTransitionAuthoringContext, text: NleInspectorText) => NleInspectorFormDraft;
};

export type NleInspectorReconstructionPresentation = {
  readonly operator: PackageSymbol;
  readonly kind: "nearest" | "frame-blend" | "optical-flow";
  readonly title?: string;
  readonly titleMessage?: string;
};

export type NleInspectorPresentationContribution = {
  readonly kind: typeof nleInspectorPresentationContributionKind;
  readonly package: string;
  readonly components: readonly NleInspectorComponentPresentation[];
  readonly operators: readonly NleInspectorOperatorPresentation[];
  readonly transitions?: readonly NleInspectorTransitionPresentation[];
  readonly reconstructions?: readonly NleInspectorReconstructionPresentation[];
};

export type NleInspectorPresentationHost = {
  readonly scene: (
    project: NleProject,
    editing: NleEditingContext,
    item: string,
    observations?: readonly NleTimelineItemObservation[],
    locale?: string,
  ) => NleInspectorScene;
  readonly planEdit: (
    project: NleProject,
    editing: NleEditingContext,
    item: string,
    section: string,
    field: string,
    value: NleInspectorEditValue,
  ) => NleTransaction;
  readonly planRowAction: (
    project: NleProject,
    editing: NleEditingContext,
    target: NleInspectorTarget,
    address: { readonly section: string; readonly collection: string; readonly row: string | null; readonly action: string },
  ) => NleTransaction;
  readonly planListEdit: (
    project: NleProject,
    editing: NleEditingContext,
    target: NleInspectorTarget,
    address: { readonly section: string; readonly collection: string; readonly edit: NleInspectorListEdit },
  ) => NleTransaction;
  readonly planCurveEdit: (
    project: NleProject,
    editing: NleEditingContext,
    target: NleInspectorTarget,
    address: { readonly section: string; readonly curve: string; readonly edit: NleInspectorCurveEdit },
  ) => NleTransaction;
  readonly planWheelEdit: (
    project: NleProject, editing: NleEditingContext, target: NleInspectorTarget, section: string, edit: NleInspectorColorWheelEdit,
  ) => NleTransaction;
  readonly itemTitle: (item: NleItem, locale?: string) => string | undefined;
  readonly transitionTitle: (transition: NlePictureTransition, locale?: string) => string;
  readonly transitionScene: (project: NleProject, editing: NleEditingContext, transition: string, locale?: string) => NleTransitionInspectorScene;
  readonly planTransitionEdit: (
    project: NleProject, editing: NleEditingContext, transition: string, section: string, field: string, value: NleInspectorEditValue,
  ) => NleTransaction;
  readonly trackScene: (project: NleProject, editing: NleEditingContext, track: string, locale?: string) => NleTrackInspectorScene;
  readonly planTrackProcessEdit: (
    project: NleProject, editing: NleEditingContext, track: string, process: string, section: string, field: string, value: NleInspectorEditValue,
  ) => NleTransaction;
  readonly audioMixScene: (project: NleProject, editing: NleEditingContext, locale?: string) => NleAudioMixInspectorScene;
  readonly planBusProcessEdit: (
    project: NleProject, editing: NleEditingContext, bus: string, process: string, section: string, field: string, value: NleInspectorEditValue,
  ) => NleTransaction;
};

const controls = new Set(["readout", "text", "multiline", "number", "boolean", "select", "color", "font-stack", "managed-parameter", "asset-input", "picture-input", "exact-time", "exact-time-range"]);
const assetKinds = new Set(["image", "video", "audio", "lut", "font", "lottie", "model-3d", "data"]);
const curveInputs = new Set(["lightness", "red", "green", "blue", "hue", "saturation"]);
const formKeys = new Set(["fields", "pairs", "toggleRows", "groups", "collections", "curvePlot", "colorWheels"]);
const inspectorMessages = {
  "zh-CN": {
    "frame": "定格", "frame.asset": "素材", "frame.sample": "源取样时间",
    "placement": "画面布局", "width": "宽度", "height": "高度", "z": "深度 Z", "parent": "父级变换轨", "parent.none": "无", "scaleX": "缩放 X", "scaleY": "缩放 Y", "rotation": "旋转",
    "rotationX": "X 旋转", "rotationY": "Y 旋转", "perspective": "透视距离", "backfaceVisible": "显示背面", "anchorX": "锚点 X", "anchorY": "锚点 Y",
    "mirrored": "镜像", "fit": "适配方式", "fit.fill": "拉伸填满", "fit.contain": "等比适应",
    "fit.cover": "等比铺满", "contentX": "内容水平对齐", "contentY": "内容垂直对齐", "opacity": "不透明度", "blend": "混合模式",
    "blend.normal": "正常", "blend.multiply": "正片叠底", "blend.screen": "滤色", "blend.overlay": "叠加", "blend.darken": "变暗",
    "blend.lighten": "变亮", "blend.add": "线性减淡", "blend.difference": "差值", "blend.soft-light": "柔光",
    "blend.hard-light": "强光", "blend.hue": "色相", "blend.saturation": "饱和度", "blend.color": "颜色", "blend.luminosity": "明度",
    "blend.source-atop": "剪贴蒙版", "blend.stencil-alpha": "模板 Alpha", "blend.silhouette-alpha": "轮廓镂空 Alpha",
    "blend.stencil-luma": "模板亮度", "blend.silhouette-luma": "轮廓镂空亮度",
    "crop": "裁剪", "crop.left": "左侧", "crop.top": "上侧", "crop.right": "右侧", "crop.bottom": "下侧", "audioBus.master": "主输出",
    "motionBlur": "运动模糊", "motionBlur.shutterAngle": "快门角度", "motionBlur.anchor": "快门对齐",
    "motionBlur.anchor.centered": "居中", "motionBlur.anchor.trailing": "拖尾", "motionBlur.anchor.leading": "前导",
    "audio": "声音", "audio.gain": "音量", "audio.pan": "声像", "audio.stream": "音轨流", "audio.stream.default": "默认", "audio.stream.track": "音轨",
    "timing": "时间", "timing.posterize": "抽帧率", "timing.posterize.off": "关闭", "timing.reconstruction": "帧重建", "timing.reconstruction.default": "默认", "timing.reconstruction.frameBlend": "帧混合", "timing.reconstruction.opticalFlow": "光流补帧",
    "scaleZ": "缩放 Z", "position": "位置", "scale": "缩放", "rotationXY": "3D 旋转", "anchor": "锚点", "camera": "镜头参数", "camera.targeting": "朝向模式", "camera.targeting.free": "自由朝向", "camera.targeting.lookAt": "目标注视",
    "camera.target": "目标", "camera.targetX": "目标 X", "camera.targetY": "目标 Y", "camera.targetZ": "目标 Z", "camera.roll": "滚转", "camera.fov": "视场角", "camera.near": "近裁面", "camera.far": "远裁面",
    "rig": "变换节点",
  },
  "zh-TW": {
    "frame": "定格", "frame.asset": "素材", "frame.sample": "來源取樣時間",
    "placement": "畫面版面", "width": "寬度", "height": "高度", "z": "深度 Z", "parent": "父級變換軌", "parent.none": "無", "scaleX": "縮放 X", "scaleY": "縮放 Y", "rotation": "旋轉",
    "rotationX": "X 旋轉", "rotationY": "Y 旋轉", "perspective": "透視距離", "backfaceVisible": "顯示背面", "anchorX": "錨點 X", "anchorY": "錨點 Y",
    "mirrored": "鏡像", "fit": "適配方式", "fit.fill": "拉伸填滿", "fit.contain": "等比適應",
    "fit.cover": "等比鋪滿", "contentX": "內容水平對齊", "contentY": "內容垂直對齊", "opacity": "不透明度", "blend": "混合模式",
    "blend.normal": "正常", "blend.multiply": "色彩增值", "blend.screen": "濾色", "blend.overlay": "覆蓋", "blend.darken": "變暗",
    "blend.lighten": "變亮", "blend.add": "線性加亮", "blend.difference": "差異化", "blend.soft-light": "柔光",
    "blend.hard-light": "強光", "blend.hue": "色相", "blend.saturation": "飽和度", "blend.color": "顏色", "blend.luminosity": "明度",
    "blend.source-atop": "剪裁遮色片", "blend.stencil-alpha": "模板 Alpha", "blend.silhouette-alpha": "輪廓鏤空 Alpha",
    "blend.stencil-luma": "模板亮度", "blend.silhouette-luma": "輪廓鏤空亮度",
    "crop": "裁切", "crop.left": "左側", "crop.top": "上側", "crop.right": "右側", "crop.bottom": "下側", "audioBus.master": "主輸出",
    "motionBlur": "動態模糊", "motionBlur.shutterAngle": "快門角度", "motionBlur.anchor": "快門對齊",
    "motionBlur.anchor.centered": "置中", "motionBlur.anchor.trailing": "拖尾", "motionBlur.anchor.leading": "前導",
    "audio": "聲音", "audio.gain": "音量", "audio.pan": "聲像", "audio.stream": "音訊流", "audio.stream.default": "預設", "audio.stream.track": "音軌",
    "timing": "時間", "timing.posterize": "抽幀率", "timing.posterize.off": "關閉", "timing.reconstruction": "幀重建", "timing.reconstruction.default": "預設", "timing.reconstruction.frameBlend": "幀混合", "timing.reconstruction.opticalFlow": "光流補幀",
    "scaleZ": "縮放 Z", "position": "位置", "scale": "縮放", "rotationXY": "3D 旋轉", "anchor": "錨點", "camera": "鏡頭參數", "camera.targeting": "朝向模式", "camera.targeting.free": "自由朝向", "camera.targeting.lookAt": "目標注視",
    "camera.target": "目標", "camera.targetX": "目標 X", "camera.targetY": "目標 Y", "camera.targetZ": "目標 Z", "camera.roll": "滾轉", "camera.fov": "視場角", "camera.near": "近裁面", "camera.far": "遠裁面",
    "rig": "變換節點",
  },
  en: {
    "frame": "Freeze frame", "frame.asset": "Media", "frame.sample": "Source sample time",
    "placement": "Placement", "width": "Width", "height": "Height", "z": "Depth Z", "parent": "Parent rig", "parent.none": "None", "scaleX": "Scale X", "scaleY": "Scale Y", "rotation": "Rotation",
    "rotationX": "Rotate X", "rotationY": "Rotate Y", "perspective": "Perspective", "backfaceVisible": "Backface visible", "anchorX": "Anchor X", "anchorY": "Anchor Y",
    "mirrored": "Mirror", "fit": "Fit", "fit.fill": "Stretch to fill", "fit.contain": "Fit inside",
    "fit.cover": "Fill and crop", "contentX": "Horizontal content alignment", "contentY": "Vertical content alignment",
    "opacity": "Opacity", "blend": "Blend mode", "blend.normal": "Normal", "blend.multiply": "Multiply", "blend.screen": "Screen",
    "blend.overlay": "Overlay", "blend.darken": "Darken", "blend.lighten": "Lighten", "blend.add": "Linear dodge",
    "blend.difference": "Difference", "blend.soft-light": "Soft light", "blend.hard-light": "Hard light",
    "blend.hue": "Hue", "blend.saturation": "Saturation", "blend.color": "Color", "blend.luminosity": "Luminosity",
    "blend.source-atop": "Clipping mask", "blend.stencil-alpha": "Stencil alpha", "blend.silhouette-alpha": "Silhouette alpha",
    "blend.stencil-luma": "Stencil luma", "blend.silhouette-luma": "Silhouette luma", "crop": "Crop",
    "crop.left": "Left", "crop.top": "Top", "crop.right": "Right", "crop.bottom": "Bottom", "audioBus.master": "Master",
    "motionBlur": "Motion blur", "motionBlur.shutterAngle": "Shutter angle", "motionBlur.anchor": "Shutter alignment",
    "motionBlur.anchor.centered": "Centered", "motionBlur.anchor.trailing": "Trailing", "motionBlur.anchor.leading": "Leading",
    "audio": "Sound", "audio.gain": "Volume", "audio.pan": "Pan", "audio.stream": "Audio stream", "audio.stream.default": "Default", "audio.stream.track": "Track",
    "timing": "Timing", "timing.posterize": "Posterize rate", "timing.posterize.off": "Off", "timing.reconstruction": "Frame blending", "timing.reconstruction.default": "Default", "timing.reconstruction.frameBlend": "Frame blend", "timing.reconstruction.opticalFlow": "Optical flow",
    "scaleZ": "Scale Z", "position": "Position", "scale": "Scale", "rotationXY": "3D rotation", "anchor": "Anchor", "camera": "Camera shot", "camera.targeting": "Targeting", "camera.targeting.free": "Free rotation", "camera.targeting.lookAt": "Look at target",
    "camera.target": "Target", "camera.targetX": "Target X", "camera.targetY": "Target Y", "camera.targetZ": "Target Z", "camera.roll": "Roll", "camera.fov": "Field of view", "camera.near": "Near clip", "camera.far": "Far clip",
    "rig": "Rig transform",
  },
  ja: {
    "frame": "フリーズフレーム", "frame.asset": "メディア", "frame.sample": "ソースサンプル時間",
    "placement": "配置", "width": "幅", "height": "高さ", "z": "奥行き Z", "parent": "親リグ", "parent.none": "なし", "scaleX": "スケール X", "scaleY": "スケール Y", "rotation": "回転",
    "rotationX": "X 回転", "rotationY": "Y 回転", "perspective": "遠近感", "backfaceVisible": "背面を表示", "anchorX": "アンカー X", "anchorY": "アンカー Y",
    "mirrored": "反転", "fit": "フィット", "fit.fill": "引き伸ばして埋める", "fit.contain": "比率を維持して収める",
    "fit.cover": "比率を維持して埋める", "contentX": "コンテンツ水平位置", "contentY": "コンテンツ垂直位置",
    "opacity": "不透明度", "blend": "描画モード", "blend.normal": "通常", "blend.multiply": "乗算", "blend.screen": "スクリーン",
    "blend.overlay": "オーバーレイ", "blend.darken": "比較 (暗)", "blend.lighten": "比較 (明)", "blend.add": "覆い焼きリニア",
    "blend.difference": "差の絶対値", "blend.soft-light": "ソフトライト", "blend.hard-light": "ハードライト",
    "blend.hue": "色相", "blend.saturation": "彩度", "blend.color": "カラー", "blend.luminosity": "輝度",
    "blend.source-atop": "クリッピング", "blend.stencil-alpha": "ステンシルアルファ", "blend.silhouette-alpha": "シルエットアルファ",
    "blend.stencil-luma": "ステンシルルミナンス", "blend.silhouette-luma": "シルエットルミナンス", "crop": "クロップ",
    "crop.left": "左", "crop.top": "上", "crop.right": "右", "crop.bottom": "下", "audioBus.master": "マスター",
    "motionBlur": "モーションブラー", "motionBlur.shutterAngle": "シャッター角度", "motionBlur.anchor": "シャッター基準",
    "motionBlur.anchor.centered": "中央", "motionBlur.anchor.trailing": "後方", "motionBlur.anchor.leading": "前方",
    "audio": "サウンド", "audio.gain": "音量", "audio.pan": "パン", "audio.stream": "音声ストリーム", "audio.stream.default": "デフォルト", "audio.stream.track": "トラック",
    "timing": "タイミング", "timing.posterize": "ポスタライズ", "timing.posterize.off": "オフ", "timing.reconstruction": "フレーム補間", "timing.reconstruction.default": "デフォルト", "timing.reconstruction.frameBlend": "フレームブレンド", "timing.reconstruction.opticalFlow": "オプティカルフロー",
    "scaleZ": "スケール Z", "position": "位置", "scale": "スケール", "rotationXY": "3D 回転", "anchor": "アンカー", "camera": "カメラショット", "camera.targeting": "向きモード", "camera.targeting.free": "自由回転", "camera.targeting.lookAt": "ターゲット注視",
    "camera.target": "ターゲット", "camera.targetX": "ターゲット X", "camera.targetY": "ターゲット Y", "camera.targetZ": "ターゲット Z", "camera.roll": "ロール", "camera.fov": "視野角", "camera.near": "ニアクリップ", "camera.far": "ファークリップ",
    "rig": "リグ変形",
  },
  ko: {
    "frame": "정지 프레임", "frame.asset": "미디어", "frame.sample": "소스 샘플 시간",
    "placement": "배치", "width": "너비", "height": "높이", "z": "깊이 Z", "parent": "상위 리그", "parent.none": "없음", "scaleX": "크기 X", "scaleY": "크기 Y", "rotation": "회전",
    "rotationX": "X 회전", "rotationY": "Y 회전", "perspective": "원근감", "backfaceVisible": "뒷면 표시", "anchorX": "앵커 X", "anchorY": "앵커 Y",
    "mirrored": "좌우 반전", "fit": "맞춤", "fit.fill": "늘려서 채우기", "fit.contain": "비율에 맞게 맞추기",
    "fit.cover": "채우고 자르기", "contentX": "콘텐츠 수평 정렬", "contentY": "콘텐츠 수직 정렬",
    "opacity": "불투명도", "blend": "블렌드 모드", "blend.normal": "표준", "blend.multiply": "곱하기", "blend.screen": "스크린",
    "blend.overlay": "오버레이", "blend.darken": "어둡게", "blend.lighten": "밝게", "blend.add": "선형 닷지",
    "blend.difference": "차이", "blend.soft-light": "소프트 라이트", "blend.hard-light": "하드 라이트",
    "blend.hue": "색조", "blend.saturation": "채도", "blend.color": "색상", "blend.luminosity": "광도",
    "blend.source-atop": "클리핑 마스크", "blend.stencil-alpha": "스텐실 알파", "blend.silhouette-alpha": "실루엣 알파",
    "blend.stencil-luma": "스텐실 루마", "blend.silhouette-luma": "실루엣 루마", "crop": "자르기",
    "crop.left": "왼쪽", "crop.top": "위쪽", "crop.right": "오른쪽", "crop.bottom": "아래쪽", "audioBus.master": "마스터",
    "motionBlur": "모션 블러", "motionBlur.shutterAngle": "셔터 각도", "motionBlur.anchor": "셔터 기준",
    "motionBlur.anchor.centered": "중앙", "motionBlur.anchor.trailing": "뒤쪽", "motionBlur.anchor.leading": "앞쪽",
    "audio": "사운드", "audio.gain": "볼륨", "audio.pan": "팬", "audio.stream": "오디오 스트림", "audio.stream.default": "기본값", "audio.stream.track": "트랙",
    "timing": "타이밍", "timing.posterize": "포스터라이즈", "timing.posterize.off": "끄기", "timing.reconstruction": "프레임 보간", "timing.reconstruction.default": "기본값", "timing.reconstruction.frameBlend": "프레임 블렌드", "timing.reconstruction.opticalFlow": "옵티컬 플로우",
    "scaleZ": "크기 Z", "position": "위치", "scale": "크기", "rotationXY": "3D 회전", "anchor": "앵커", "camera": "카메라 샷", "camera.targeting": "조준 모드", "camera.targeting.free": "자유 회전", "camera.targeting.lookAt": "대상 주시",
    "camera.target": "대상", "camera.targetX": "대상 X", "camera.targetY": "대상 Y", "camera.targetZ": "대상 Z", "camera.roll": "롤", "camera.fov": "시야각", "camera.near": "근거리 클립", "camera.far": "원거리 클립",
    "rig": "리그 변환",
  },
  es: {
    "frame": "Congelar fotograma", "frame.asset": "Medios", "frame.sample": "Tiempo de muestra",
    "placement": "Posición", "width": "Ancho", "height": "Alto", "z": "Profundidad Z", "parent": "Rig padre", "parent.none": "Ninguno", "scaleX": "Escala X", "scaleY": "Escala Y", "rotation": "Rotación",
    "rotationX": "Rotar X", "rotationY": "Rotar Y", "perspective": "Perspectiva", "backfaceVisible": "Cara posterior visible", "anchorX": "Ancla X", "anchorY": "Ancla Y",
    "mirrored": "Reflejar", "fit": "Ajuste", "fit.fill": "Estirar para rellenar", "fit.contain": "Ajustar dentro",
    "fit.cover": "Rellenar y recortar", "contentX": "Alineación horizontal", "contentY": "Alineación vertical",
    "opacity": "Opacidad", "blend": "Modo de fusión", "blend.normal": "Normal", "blend.multiply": "Multiplicar", "blend.screen": "Trama",
    "blend.overlay": "Superponer", "blend.darken": "Oscurecer", "blend.lighten": "Aclarar", "blend.add": "Sobreexponer lineal",
    "blend.difference": "Diferencia", "blend.soft-light": "Luz suave", "blend.hard-light": "Luz fuerte",
    "blend.hue": "Tono", "blend.saturation": "Saturación", "blend.color": "Color", "blend.luminosity": "Luminosidad",
    "blend.source-atop": "Máscara de recorte", "blend.stencil-alpha": "Esténcil alfa", "blend.silhouette-alpha": "Silueta alfa",
    "blend.stencil-luma": "Esténcil luma", "blend.silhouette-luma": "Silueta luma", "crop": "Recorte",
    "crop.left": "Izquierda", "crop.top": "Arriba", "crop.right": "Derecha", "crop.bottom": "Abajo", "audioBus.master": "Master",
    "motionBlur": "Desenfoque de movimiento", "motionBlur.shutterAngle": "Ángulo de obturación", "motionBlur.anchor": "Alineación del obturador",
    "motionBlur.anchor.centered": "Centrado", "motionBlur.anchor.trailing": "Estela", "motionBlur.anchor.leading": "Adelanto",
    "audio": "Sonido", "audio.gain": "Volumen", "audio.pan": "Balance", "audio.stream": "Pista de audio", "audio.stream.default": "Predeterminado", "audio.stream.track": "Pista",
    "timing": "Tiempo", "timing.posterize": "Posterizar", "timing.posterize.off": "Desactivado", "timing.reconstruction": "Mezcla de fotogramas", "timing.reconstruction.default": "Predeterminado", "timing.reconstruction.frameBlend": "Mezcla de fotogramas", "timing.reconstruction.opticalFlow": "Flujo óptico",
    "scaleZ": "Escala Z", "position": "Posición", "scale": "Escala", "rotationXY": "Rotación 3D", "anchor": "Ancla", "camera": "Toma de cámara", "camera.targeting": "Enfoque", "camera.targeting.free": "Rotación libre", "camera.targeting.lookAt": "Mirar al objetivo",
    "camera.target": "Objetivo", "camera.targetX": "Objetivo X", "camera.targetY": "Objetivo Y", "camera.targetZ": "Objetivo Z", "camera.roll": "Alabeo", "camera.fov": "Campo de visión", "camera.near": "Plano cercano", "camera.far": "Plano lejano",
    "rig": "Transformación de rig",
  },
  fr: {
    "frame": "Arrêt sur image", "frame.asset": "Média", "frame.sample": "Temps d’échantillonnage",
    "placement": "Placement", "width": "Largeur", "height": "Hauteur", "z": "Profondeur Z", "parent": "Rig parent", "parent.none": "Aucun", "scaleX": "Échelle X", "scaleY": "Échelle Y", "rotation": "Rotation",
    "rotationX": "Rotation X", "rotationY": "Rotation Y", "perspective": "Perspective", "backfaceVisible": "Face arrière visible", "anchorX": "Ancrage X", "anchorY": "Ancrage Y",
    "mirrored": "Miroir", "fit": "Ajustement", "fit.fill": "Étirer pour remplir", "fit.contain": "Adapter à l’intérieur",
    "fit.cover": "Remplir et recadrer", "contentX": "Alignement horizontal", "contentY": "Alignement vertical",
    "opacity": "Opacité", "blend": "Mode de fusion", "blend.normal": "Normal", "blend.multiply": "Produit", "blend.screen": "Superposition",
    "blend.overlay": "Incrustation", "blend.darken": "Obscurcir", "blend.lighten": "Éclaircir", "blend.add": "Densité linéaire",
    "blend.difference": "Différence", "blend.soft-light": "Lumière tamisée", "blend.hard-light": "Lumière crue",
    "blend.hue": "Teinte", "blend.saturation": "Saturation", "blend.color": "Couleur", "blend.luminosity": "Luminosité",
    "blend.source-atop": "Masque d’écrêtage", "blend.stencil-alpha": "Pochoir alpha", "blend.silhouette-alpha": "Silhouette alpha",
    "blend.stencil-luma": "Pochoir luma", "blend.silhouette-luma": "Silhouette luma", "crop": "Recadrage",
    "crop.left": "Gauche", "crop.top": "Haut", "crop.right": "Droite", "crop.bottom": "Bas", "audioBus.master": "Master",
    "motionBlur": "Flou de mouvement", "motionBlur.shutterAngle": "Angle d’obturateur", "motionBlur.anchor": "Alignement d’obturateur",
    "motionBlur.anchor.centered": "Centré", "motionBlur.anchor.trailing": "Traînée", "motionBlur.anchor.leading": "Avant",
    "audio": "Son", "audio.gain": "Volume", "audio.pan": "Panoramique", "audio.stream": "Flux audio", "audio.stream.default": "Par défaut", "audio.stream.track": "Piste",
    "timing": "Temps", "timing.posterize": "Postériser", "timing.posterize.off": "Désactivé", "timing.reconstruction": "Fusion d’images", "timing.reconstruction.default": "Par défaut", "timing.reconstruction.frameBlend": "Fusion d’images", "timing.reconstruction.opticalFlow": "Flux optique",
    "scaleZ": "Échelle Z", "position": "Position", "scale": "Échelle", "rotationXY": "Rotation 3D", "anchor": "Ancrage", "camera": "Plan caméra", "camera.targeting": "Ciblage", "camera.targeting.free": "Rotation libre", "camera.targeting.lookAt": "Viser la cible",
    "camera.target": "Cible", "camera.targetX": "Cible X", "camera.targetY": "Cible Y", "camera.targetZ": "Cible Z", "camera.roll": "Roulis", "camera.fov": "Champ de vision", "camera.near": "Plan proche", "camera.far": "Plan lointain",
    "rig": "Transformation du rig",
  },
  de: {
    "frame": "Standbild", "frame.asset": "Medien", "frame.sample": "Quell-Abtastzeit",
    "placement": "Platzierung", "width": "Breite", "height": "Höhe", "z": "Tiefe Z", "parent": "Übergeordnetes Rig", "parent.none": "Keines", "scaleX": "Skalierung X", "scaleY": "Skalierung Y", "rotation": "Drehung",
    "rotationX": "X-Drehung", "rotationY": "Y-Drehung", "perspective": "Perspektive", "backfaceVisible": "Rückseite sichtbar", "anchorX": "Anker X", "anchorY": "Anker Y",
    "mirrored": "Spiegeln", "fit": "Anpassung", "fit.fill": "Strecken", "fit.contain": "Einpassen",
    "fit.cover": "Ausfüllen & beschneiden", "contentX": "Horizontale Ausrichtung", "contentY": "Vertikale Ausrichtung",
    "opacity": "Deckkraft", "blend": "Mischmodus", "blend.normal": "Normal", "blend.multiply": "Multiplizieren", "blend.screen": "Negativ multiplizieren",
    "blend.overlay": "Ineinanderkopieren", "blend.darken": "Abdunkeln", "blend.lighten": "Aufhellen", "blend.add": "Linear abwedeln",
    "blend.difference": "Differenz", "blend.soft-light": "Weiches Licht", "blend.hard-light": "Hartes Licht",
    "blend.hue": "Farbton", "blend.saturation": "Sättigung", "blend.color": "Farbe", "blend.luminosity": "Luminanz",
    "blend.source-atop": "Schnittmaske", "blend.stencil-alpha": "Schablone Alpha", "blend.silhouette-alpha": "Silhouette Alpha",
    "blend.stencil-luma": "Schablone Luminanz", "blend.silhouette-luma": "Silhouette Luminanz", "crop": "Zuschnitt",
    "crop.left": "Links", "crop.top": "Oben", "crop.right": "Rechts", "crop.bottom": "Unten", "audioBus.master": "Master",
    "motionBlur": "Bewegungsunschärfe", "motionBlur.shutterAngle": "Verschlusswinkel", "motionBlur.anchor": "Verschlussausrichtung",
    "motionBlur.anchor.centered": "Zentriert", "motionBlur.anchor.trailing": "Nachlauf", "motionBlur.anchor.leading": "Vorlauf",
    "audio": "Ton", "audio.gain": "Lautstärke", "audio.pan": "Panorama", "audio.stream": "Audiostream", "audio.stream.default": "Standard", "audio.stream.track": "Spur",
    "timing": "Timing", "timing.posterize": "Posterisieren", "timing.posterize.off": "Aus", "timing.reconstruction": "Frame-Blending", "timing.reconstruction.default": "Standard", "timing.reconstruction.frameBlend": "Frame-Blending", "timing.reconstruction.opticalFlow": "Optischer Fluss",
    "scaleZ": "Skalierung Z", "position": "Position", "scale": "Skalierung", "rotationXY": "3D-Drehung", "anchor": "Anker", "camera": "Kamera-Shot", "camera.targeting": "Ausrichtung", "camera.targeting.free": "Freie Drehung", "camera.targeting.lookAt": "Ziel verfolgen",
    "camera.target": "Ziel", "camera.targetX": "Ziel X", "camera.targetY": "Ziel Y", "camera.targetZ": "Ziel Z", "camera.roll": "Rollen", "camera.fov": "Sichtfeld", "camera.near": "Nah-Clip", "camera.far": "Fern-Clip",
    "rig": "Rig-Transformation",
  },
  pt: {
    "frame": "Congelar quadro", "frame.asset": "Mídia", "frame.sample": "Tempo de amostra",
    "placement": "Posicionamento", "width": "Largura", "height": "Altura", "z": "Profundidade Z", "parent": "Rig pai", "parent.none": "Nenhum", "scaleX": "Escala X", "scaleY": "Escala Y", "rotation": "Rotação",
    "rotationX": "Rotação X", "rotationY": "Rotação Y", "perspective": "Perspectiva", "backfaceVisible": "Verso visível", "anchorX": "Âncora X", "anchorY": "Âncora Y",
    "mirrored": "Espelhar", "fit": "Ajuste", "fit.fill": "Esticar para preencher", "fit.contain": "Ajustar dentro",
    "fit.cover": "Preencher e cortar", "contentX": "Alinhamento horizontal", "contentY": "Alinhamento vertical",
    "opacity": "Opacidade", "blend": "Modo de mesclagem", "blend.normal": "Normal", "blend.multiply": "Multiplicar", "blend.screen": "Divisão",
    "blend.overlay": "Sobrepor", "blend.darken": "Escurecer", "blend.lighten": "Clarear", "blend.add": "Subexposição linear",
    "blend.difference": "Diferença", "blend.soft-light": "Luz indireta", "blend.hard-light": "Luz direta",
    "blend.hue": "Matiz", "blend.saturation": "Saturação", "blend.color": "Cor", "blend.luminosity": "Luminosidade",
    "blend.source-atop": "Máscara de corte", "blend.stencil-alpha": "Estêncil alfa", "blend.silhouette-alpha": "Silhueta alfa",
    "blend.stencil-luma": "Estêncil luma", "blend.silhouette-luma": "Silhueta luma", "crop": "Corte",
    "crop.left": "Esquerda", "crop.top": "Superior", "crop.right": "Direita", "crop.bottom": "Inferior", "audioBus.master": "Master",
    "motionBlur": "Desfoque de movimento", "motionBlur.shutterAngle": "Ângulo do obturador", "motionBlur.anchor": "Alinhamento do obturador",
    "motionBlur.anchor.centered": "Centralizado", "motionBlur.anchor.trailing": "Rastro", "motionBlur.anchor.leading": "Adiantado",
    "audio": "Som", "audio.gain": "Volume", "audio.pan": "Balanço", "audio.stream": "Faixa de áudio", "audio.stream.default": "Padrão", "audio.stream.track": "Faixa",
    "timing": "Tempo", "timing.posterize": "Posterizar", "timing.posterize.off": "Desativado", "timing.reconstruction": "Mesclagem de quadros", "timing.reconstruction.default": "Padrão", "timing.reconstruction.frameBlend": "Mesclagem de quadros", "timing.reconstruction.opticalFlow": "Fluxo óptico",
    "scaleZ": "Escala Z", "position": "Posição", "scale": "Escala", "rotationXY": "Rotação 3D", "anchor": "Âncora", "camera": "Plano de câmera", "camera.targeting": "Alvo", "camera.targeting.free": "Rotação livre", "camera.targeting.lookAt": "Mirar alvo",
    "camera.target": "Alvo", "camera.targetX": "Alvo X", "camera.targetY": "Alvo Y", "camera.targetZ": "Alvo Z", "camera.roll": "Inclinação", "camera.fov": "Campo de visão", "camera.near": "Plano próximo", "camera.far": "Plano distante",
    "rig": "Transformação do rig",
  },
} as const;
type InspectorMessage = keyof typeof inspectorMessages["zh-CN"];

const inspectorMessageLocales = Object.keys(inspectorMessages);

/** NLE-owned Inspector text follows the requested locale via the shared 4-tier negotiation protocol. */
function inspectorText(locale: string | undefined): (key: InspectorMessage) => string {
  const matched = negotiateLocale(locale, inspectorMessageLocales, "zh-CN") as keyof typeof inspectorMessages | undefined;
  const dictionary = inspectorMessages[matched ?? "zh-CN"];
  return key => dictionary[key];
}

const minAudioGainDb = -60;
const maxAudioGainDb = 12;

function audioLinearToDb(gain: number): number {
  if (!Number.isFinite(gain) || gain <= 0) return minAudioGainDb;
  const db = 20 * Math.log10(gain);
  if (db <= minAudioGainDb) return minAudioGainDb;
  return Math.min(maxAudioGainDb, Math.round(db * 10) / 10);
}

function audioDbToLinear(db: number): number {
  if (!Number.isFinite(db) || db <= minAudioGainDb) return 0;
  if (Math.abs(db) < 1e-6) return 1;
  return Number((10 ** (db / 20)).toFixed(6));
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function unitCoordinate(value: number): boolean {
  return Number.isFinite(value) && value >= 0 && value <= 1;
}

function curveOutput(value: number, offset: { readonly maximum: number } | undefined): boolean {
  return offset === undefined ? unitCoordinate(value) : signedOffset(value, offset.maximum);
}

function signedOffset(value: number, maximum: number): boolean {
  return Number.isFinite(value) && Math.abs(value) <= maximum;
}

function assertColorWheels(wheels: NonNullable<NleInspectorFormDraft["colorWheels"]>, label: string): void {
  assert(wheels !== null && typeof wheels === "object" && unitCoordinate(wheels.amount)
    && [wheels.offsetMaximum, wheels.offsetStep, wheels.lightnessMaximum, wheels.lightnessStep]
      .every(value => Number.isFinite(value) && value > 0)
    && wheels.offsetStep <= wheels.offsetMaximum && wheels.lightnessStep <= wheels.lightnessMaximum
    && (wheels.operation === undefined || typeof wheels.operation === "function")
    && Array.isArray(wheels.wheels) && wheels.wheels.length > 0, `${label} color wheels are invalid.`);
  const identities = new Set<string>();
  for (const wheel of wheels.wheels) {
    assert(wheel !== null && typeof wheel === "object" && typeof wheel.id === "string" && wheel.id.length > 0
      && !identities.has(wheel.id) && typeof wheel.label === "string" && wheel.label.length > 0
      && signedOffset(wheel.a, wheels.offsetMaximum) && signedOffset(wheel.b, wheels.offsetMaximum)
      && signedOffset(wheel.lightness, wheels.lightnessMaximum), `${label} contains an invalid color wheel.`);
    identities.add(wheel.id);
  }
}

function assertCurvePoints(curve: NleInspectorCurve, plot: NleInspectorCurvePlot, points: NleInspectorCurve["points"], label: string): void {
  assert(Array.isArray(points) && points.length >= 2 && points.length <= plot.maximumPoints,
    `${label} has an invalid number of points.`);
  const ids = new Set<string>();
  let previousX = -Infinity;
  for (const point of points) {
    assert(point !== null && typeof point === "object" && typeof point.id === "string" && point.id.length > 0 && !ids.has(point.id)
      && unitCoordinate(point.x) && curveOutput(point.y, curve.offset) && point.x - previousX >= plot.minimumSpacing - 1e-12,
    `${label} contains an invalid point.`);
    ids.add(point.id);
    previousX = point.x;
  }
  assert(points[0]?.x === 0 && previousX === 1, `${label} must cover the unit interval.`);
  assert(curve.input !== "hue" || points[0]?.y === points.at(-1)?.y,
    `${label} must join continuously on the hue axis.`);
}

function assertCurvePlot(plot: NonNullable<NleInspectorFormDraft["curvePlot"]>, label: string): void {
  assert(plot !== null && typeof plot === "object" && Number.isSafeInteger(plot.maximumPoints) && plot.maximumPoints >= 2
    && (plot.display === undefined || plot.display === "stacked")
    && Number.isFinite(plot.minimumSpacing) && plot.minimumSpacing > 0 && plot.minimumSpacing <= 1
    && (plot.operation === undefined || typeof plot.operation === "function") && Array.isArray(plot.curves) && plot.curves.length > 0,
  `${label} curve plot is invalid.`);
  const curves = new Set<string>();
  for (const curve of plot.curves) {
    assert(curve !== null && typeof curve === "object" && typeof curve.id === "string" && curve.id.length > 0
      && typeof curve.label === "string" && curve.label.length > 0 && curveInputs.has(curve.input) && !curves.has(curve.id),
    `${label} contains an invalid curve.`);
    curves.add(curve.id);
    const { offset } = curve;
    assert(offset === undefined || (offset !== null && typeof offset === "object"
      && Number.isFinite(offset.maximum) && offset.maximum > 0 && (offset.unit === undefined || typeof offset.unit === "string")),
    `${label} curve ${curve.id} has an invalid output range.`);
    assertCurvePoints(curve, plot, curve.points, `${label} curve ${curve.id}`);
    assertCurvePoints(curve, plot, curve.initialPoints, `${label} curve ${curve.id} initial points`);
  }
}

function assertFontStack(value: unknown): asserts value is NleInspectorFontValue {
  assert(value !== null && typeof value === "object" && !Array.isArray(value),
    "NLE Inspector font stack requires an object with assets and families arrays.");
  const record = value as Readonly<Record<string, unknown>>;
  assert(Object.keys(record).every(key => key === "assets" || key === "families")
    && Array.isArray(record.assets) && Array.isArray(record.families),
    "NLE Inspector font stack requires assets and families arrays.");
  const seenAssets = new Set<string>();
  for (const path of record.assets) {
    assert(typeof path === "string", "NLE Inspector font stack asset paths must be strings.");
    assertProjectRelativePath(path, "NLE Inspector font asset");
    assert(!seenAssets.has(path), `NLE Inspector font stack repeats asset ${path}.`);
    seenAssets.add(path);
  }
  for (const family of record.families) {
    assertSystemFontFamily(family, "NLE Inspector font family");
  }
}

function assertTime(value: unknown, label: string, positive = false): asserts value is ExactTemporalValue {
  assert(value !== null && typeof value === "object" && Object.keys(value).length === 2
    && "ticks" in value && typeof value.ticks === "string" && "timeBase" in value
    && value.timeBase !== null && typeof value.timeBase === "object" && Object.keys(value.timeBase).length === 2,
  `${label} requires an exact time.`);
  assertExactTemporalValue(value as ExactTemporalValue, label);
  assert(BigInt(value.ticks) >= (positive ? 1n : 0n), `${label} requires ${positive ? "positive" : "nonnegative"} time.`);
}

function assertTimeRange(value: unknown, label: string): asserts value is NleInspectorTimeRange | null {
  if (value === null) return;
  assert(typeof value === "object" && value !== null && Object.keys(value).length === 2
    && "start" in value && "end" in value, `${label} requires an exact time range or null.`);
  assertTime(value.start, `${label}.start`);
  assertTime(value.end, `${label}.end`);
  assert(compareExactTemporalValues(value.start, value.end) < 0, `${label} end must be later than start.`);
}

function assertField(value: NleInspectorFieldDraft, label: string): void {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
  assert(typeof value.id === "string" && value.id.length > 0, `${label}.id is invalid.`);
  assert(typeof value.label === "string" && value.label.length > 0, `${label}.label is invalid.`);
  assert(controls.has(value.control), `${label}.control is invalid.`);
  if (value.control === "managed-parameter") {
    const group = value.parameterGroup;
    assert(group !== undefined && group !== null && typeof group.id === "string" && group.id.length > 0
      && value.value === "" && value.operation === undefined && value.fontOperation === undefined && value.textOperation === undefined,
    `${label} requires a parameter group.`);
  } else assert(value.parameterGroup === undefined, `${label}.parameterGroup requires a managed-parameter control.`);
  if (value.control === "asset-input") {
    assert(typeof value.assetSlot === "string" && /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u.test(value.assetSlot)
      && typeof value.value === "string"
      && value.operation === undefined && value.fontOperation === undefined && value.textOperation === undefined
      && value.timeOperation === undefined && value.timeRangeOperation === undefined,
    `${label} requires a declared assetSlot without parameter operations.`);
    if (value.assetKinds !== undefined) {
      assert(Array.isArray(value.assetKinds) && value.assetKinds.length > 0 && value.assetKinds.every(kind => assetKinds.has(kind)),
        `${label}.assetKinds is invalid.`);
    }
  } else {
    assert(value.assetSlot === undefined, `${label}.assetSlot requires an asset-input control.`);
    assert(value.assetKinds === undefined, `${label}.assetKinds requires an asset-input control.`);
  }
  if (value.control === "picture-input") {
    assert(typeof value.picturePort === "string" && /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u.test(value.picturePort)
      && value.picturePort !== "signal"
      && typeof value.value === "string"
      && value.operation === undefined && value.fontOperation === undefined && value.textOperation === undefined
      && value.timeOperation === undefined && value.timeRangeOperation === undefined,
    `${label} requires a declared picturePort without parameter operations.`);
  } else {
    assert(value.picturePort === undefined, `${label}.picturePort requires a picture-input control.`);
  }
  if (value.control === "font-stack") {
    assert(typeof value.fontAssetSlot === "string" && /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u.test(value.fontAssetSlot),
      `${label}.fontAssetSlot requires a valid asset slot name.`);
    assertFontStack(value.value);
  } else {
    assert(value.fontAssetSlot === undefined, `${label}.fontAssetSlot requires a font-stack control.`);
    if (value.control === "exact-time") assertTime(value.value, label, value.positiveTime);
    else if (value.control === "exact-time-range") assertTimeRange(value.value, label);
    else assert(typeof value.value === "string" || typeof value.value === "boolean"
      || typeof value.value === "number" && Number.isFinite(value.value), `${label}.value is invalid.`);
  }
  assert(value.fontOperation === undefined || (value.control === "font-stack" && typeof value.fontOperation === "function"),
    `${label}.fontOperation belongs only to font stack fields.`);
  assert(value.control !== "font-stack" || value.operation === undefined, `${label} font stack must use fontOperation.`);
  assert(value.timeUnit === undefined || (value.control === "exact-time" && value.timeUnit === "frames"), `${label}.timeUnit is invalid.`);
  assert(value.positiveTime === undefined || (value.control === "exact-time" && value.positiveTime === true), `${label}.positiveTime is invalid.`);
  assert(value.timeOperation === undefined || (value.control === "exact-time" && typeof value.timeOperation === "function"),
    `${label}.timeOperation requires an exact time field.`);
  assert(value.timeRangeOperation === undefined || (value.control === "exact-time-range" && typeof value.timeRangeOperation === "function"),
    `${label}.timeRangeOperation requires an exact time range field.`);
  assert((value.control !== "exact-time" && value.control !== "exact-time-range") || value.operation === undefined,
    `${label} exact time fields require a typed operation.`);
  if (value.control === "number") assert(typeof value.value === "number", `${label}.value must be a number.`);
  if (value.control === "boolean") assert(typeof value.value === "boolean", `${label}.value must be boolean.`);
  assert(value.textSize === undefined || value.control === "text" && (value.textSize === "short" || value.textSize === "long"),
    `${label}.textSize belongs only to text fields.`);
  assert(value.display === undefined || value.control === "select" && value.display === "segments",
    `${label}.display belongs only to choice fields.`);
  if (value.control === "select") {
    assert(typeof value.value === "string" && Array.isArray(value.options) && value.options.length > 0,
      `${label} select options are required.`);
    assert(value.options.every((option) => typeof option.value === "string" && typeof option.label === "string"),
      `${label} select options are invalid.`);
    assert(new Set(value.options.map(option => option.value)).size === value.options.length
      && value.options.every(option => option.icon === undefined || value.display === "segments"
        && isNleInspectorButtonIcon(option.icon)),
    `${label} select options contain duplicate values or unsupported icons.`);
    assert(value.options.some((option) => option.value === value.value), `${label} select value is not an option.`);
  } else assert(value.options === undefined, `${label}.options belong only to select fields.`);
  if (value.control !== "number") {
    assert(value.minimum === undefined && value.maximum === undefined && value.step === undefined,
      `${label} numeric bounds belong only to number fields.`);
  } else {
    assert(value.minimum === undefined || Number.isFinite(value.minimum), `${label}.minimum is invalid.`);
    assert(value.maximum === undefined || Number.isFinite(value.maximum), `${label}.maximum is invalid.`);
    assert(value.step === undefined || Number.isFinite(value.step) && value.step > 0, `${label}.step is invalid.`);
    assert(value.minimum === undefined || value.maximum === undefined || value.minimum <= value.maximum,
      `${label} numeric bounds are reversed.`);
  }
  if (value.slider !== undefined) {
    const { minimum, maximum, step, slider } = value;
    assert(value.control === "number" && step !== undefined && minimum !== undefined && maximum !== undefined
      && maximum > minimum && Number.isFinite(maximum - minimum),
      `${label} slider requires a bounded numeric field and step.`);
    assert(slider !== null && typeof slider === "object" && !Array.isArray(slider)
      && Object.keys(slider).every(key => key === "origin" || key === "rail"), `${label} slider is invalid.`);
    const { origin, rail } = slider;
    assert(origin === undefined || (Number.isFinite(origin) && origin >= minimum && origin <= maximum),
      `${label} slider origin must be inside the numeric bounds.`);
    assert(rail === undefined || rail === "temperature" || rail === "tint" || rail === "saturation" || rail === "vibrance"
      || (rail !== null && typeof rail === "object" && !Array.isArray(rail) && "gradient" in rail
        && Object.keys(rail).length === 1 && Array.isArray(rail.gradient) && rail.gradient.length >= 2
        && rail.gradient.every(stop => typeof stop === "string" && stop.trim().length > 0))
      || (rail !== null && typeof rail === "object" && !Array.isArray(rail) && "color" in rail && "channel" in rail
        && Object.keys(rail).every(key => key === "color" || key === "channel")
        && typeof rail.color === "string" && /^#[\da-f]{6}$/iu.test(rail.color)
        && (rail.channel === "hue" || rail.channel === "chroma" || rail.channel === "lightness")),
      `${label} slider rail is invalid.`);
  }
  assert(value.operation === undefined || typeof value.operation === "function", `${label}.operation is not callable.`);
  assert(value.control !== "readout" || value.operation === undefined, `${label} readout cannot define an operation.`);
  assert(value.textOperation === undefined || (value.control === "multiline" && typeof value.textOperation === "function"),
    `${label}.textOperation belongs only to multiline fields.`);
  assert(value.control !== "multiline" || (typeof value.value === "string" && value.operation === undefined),
    `${label} multiline fields require a string and use text replacements.`);
}

function assertActions(actions: NonNullable<NonNullable<NleInspectorFormDraft["collections"]>[number]["actions"]>, label: string): void {
  assert(Array.isArray(actions), `${label} actions must be an array.`);
  const ids = new Set<string>();
  for (const action of actions) {
    assert(action !== null && typeof action === "object" && typeof action.id === "string" && action.id.length > 0
      && typeof action.label === "string" && action.label.length > 0 && typeof action.operation === "function"
      && (action.icon === undefined || ["trash", "arrow-up", "arrow-down", "plus"].includes(action.icon)),
    `${label} has an invalid action.`);
    assert(!ids.has(action.id), `${label} repeats action ${action.id}.`);
    ids.add(action.id);
  }
}

function assertForm(value: NleInspectorFormDraft, label: string): void {
  assert(value !== null && typeof value === "object" && !Array.isArray(value)
    && Object.keys(value).every(key => formKeys.has(key)), `${label} must contain only form fields and control arrangements.`);
  assert(Array.isArray(value.fields), `${label}.fields must be an array.`);
  assert(value.collections === undefined || Array.isArray(value.collections), `${label}.collections must be an array.`);
  assert(value.fields.length > 0 || (value.collections?.length ?? 0) > 0 || value.curvePlot !== undefined || value.colorWheels !== undefined,
    `${label} must contain fields, collections, a curve plot or color wheels.`);
  if (value.curvePlot !== undefined) assertCurvePlot(value.curvePlot, label);
  if (value.colorWheels !== undefined) assertColorWheels(value.colorWheels, label);
  const fields = new Set<string>();
  const validateField = (field: NleInspectorFieldDraft, fieldLabel: string): void => {
    assertField(field, fieldLabel);
    assert(!fields.has(field.id), `${label} repeats field ${field.id}.`);
    fields.add(field.id);
  };
  for (const [index, field] of value.fields.entries()) {
    validateField(field, `${label}.fields[${index}]`);
  }
  const groupedFields = new Map<string, string>();
  if (value.groups !== undefined) {
    assert(Array.isArray(value.groups), `${label}.groups must be an array.`);
    const groups = new Set<string>();
    for (const group of value.groups as NonNullable<NleInspectorFormDraft["groups"]>) {
      assert(group !== null && typeof group === "object" && typeof group.id === "string" && group.id.trim().length > 0
        && typeof group.label === "string" && group.label.trim().length > 0 && (group.collapsed === undefined || group.collapsed === true)
        && Array.isArray(group.fields) && group.fields.length > 0 && !groups.has(group.id), `${label} contains an invalid field group.`);
      groups.add(group.id);
      const start = value.fields.findIndex(field => field.id === group.fields[0]);
      assert(start >= 0, `${label} field group ${group.id} must start at a declared field.`);
      for (const [index, id] of group.fields.entries()) {
        assert(id === value.fields[start + index]?.id && !groupedFields.has(id),
          `${label} field group ${group.id} must contain consecutive ungrouped fields.`);
        groupedFields.set(id, group.id);
      }
    }
  }
  if (value.pairs !== undefined) {
    assert(Array.isArray(value.pairs), `${label}.pairs must be an array.`);
    const paired = new Set<string>();
    for (const pair of value.pairs as NonNullable<NleInspectorFormDraft["pairs"]>) {
      assert(pair !== null && typeof pair === "object" && typeof pair.label === "string" && pair.label.length > 0
        && Array.isArray(pair.fields) && pair.fields.length === 2 && Array.isArray(pair.prefixes) && pair.prefixes.length === 2
        && pair.prefixes.every(prefix => typeof prefix === "string" && prefix.length > 0), `${label} contains an invalid field pair.`);
      const index = value.fields.findIndex(field => field.id === pair.fields[0]);
      const first = value.fields[index], second = value.fields[index + 1];
      assert(first?.control === "number" && second?.control === "number" && second.id === pair.fields[1]
        && first.slider === undefined && second.slider === undefined && !paired.has(first.id) && !paired.has(second.id),
      `${label} field pairs require two consecutive short numeric fields.`);
      assert(groupedFields.get(first.id) === groupedFields.get(second.id), `${label} field pair must stay in the same field group.`);
      paired.add(first.id);
      paired.add(second.id);
    }
  }
  if (value.toggleRows !== undefined) {
    assert(Array.isArray(value.toggleRows), `${label}.toggleRows must be an array.`);
    const arranged = new Set<string>();
    for (const row of value.toggleRows as NonNullable<NleInspectorFormDraft["toggleRows"]>) {
      assert(row !== null && typeof row === "object" && typeof row.label === "string" && row.label.trim().length > 0
        && Array.isArray(row.buttons) && row.buttons.length > 0, `${label} contains an invalid toggle row.`);
      const start = value.fields.findIndex(field => field.id === row.buttons[0]?.field);
      const group = groupedFields.get(row.buttons[0]?.field ?? "");
      for (const [index, button] of row.buttons.entries()) {
        const field = value.fields[start + index];
        assert(start >= 0 && button !== null && typeof button === "object" && typeof button.field === "string"
          && field?.id === button.field && field.control === "boolean" && isNleInspectorButtonIcon(button.icon)
          && !arranged.has(field.id) && groupedFields.get(field.id) === group,
        `${label} toggle rows require consecutive boolean fields in the same group and supported icons.`);
        arranged.add(field.id);
      }
    }
  }
  const collections = new Set<string>();
  for (const [collectionIndex, collection] of (value.collections ?? []).entries()) {
    const collectionLabel = `${label}.collections[${collectionIndex}]`;
    assert(collection !== null && typeof collection === "object" && !Array.isArray(collection),
      `${collectionLabel} must be an object.`);
    assert(typeof collection.id === "string" && collection.id.length > 0, `${collectionLabel}.id is invalid.`);
    assert(typeof collection.label === "string" && collection.label.length > 0,
      `${collectionLabel}.label is invalid.`);
    assert(!collections.has(collection.id), `${label} repeats collection ${collection.id}.`);
    collections.add(collection.id);
    assert(collection.display === undefined || collection.display === "swatches" || collection.display === "timed-text" || collection.display === "disclosures",
      `${collectionLabel}.display is invalid.`);
    if (collection.actions !== undefined) {
      assert(collection.display !== "timed-text" && collection.display !== "swatches", `${collectionLabel} does not use collection actions.`);
      assertActions(collection.actions, collectionLabel);
    }
    if (collection.sample !== undefined) {
      validateField(collection.sample, `${collectionLabel}.sample`);
      assert(collection.display === "swatches" && collection.sample.control === "color"
        && typeof collection.sample.value === "string" && /^#[\da-f]{6}$/iu.test(collection.sample.value),
      `${collectionLabel}.sample requires a swatch collection and an sRGB color field.`);
    }
    assert(Array.isArray(collection.rows), `${collectionLabel}.rows must be an array.`);
    const listEdits = collection.listEdits;
    if (listEdits !== undefined) {
      assert(listEdits !== null && typeof listEdits === "object"
        && Object.keys(listEdits).length === 1 && typeof listEdits.operation === "function"
        && collection.display === "disclosures" && collection.actions === undefined && collection.rows.length > 0,
      `${collectionLabel} list editing requires foldouts, an operation and at least one row.`);
    }
    const rows = new Set<string>();
    for (const [rowIndex, row] of collection.rows.entries()) {
      const rowLabel = `${collectionLabel}.rows[${rowIndex}]`;
      assert(row !== null && typeof row === "object" && !Array.isArray(row), `${rowLabel} must be an object.`);
      assert(typeof row.id === "string" && row.id.length > 0, `${rowLabel}.id is invalid.`);
      assert(row.label === undefined || typeof row.label === "string" && row.label.length > 0,
        `${rowLabel}.label is invalid.`);
      assert(listEdits === undefined || (row.label === undefined && row.actions === undefined),
        `${rowLabel} uses the list's numbered title and standard actions.`);
      assert(collection.display === "swatches"
        ? typeof row.swatch === "string" && /^#[\da-f]{6}$/iu.test(row.swatch)
        : row.swatch === undefined, `${rowLabel}.swatch is invalid.`);
      assert(row.modified === undefined || collection.display === "swatches" && row.modified === true,
        `${rowLabel}.modified belongs to a swatch row.`);
      assert(!rows.has(row.id), `${collectionLabel} repeats row ${row.id}.`);
      rows.add(row.id);
      assert(Array.isArray(row.fields) && (row.actions === undefined || Array.isArray(row.actions)),
        `${rowLabel} fields and actions must be arrays.`);
      assert(row.fields.length > 0 || (row.actions?.length ?? 0) > 0, `${rowLabel} must contain fields or actions.`);
      for (const [fieldIndex, field] of row.fields.entries()) {
        validateField(field, `${rowLabel}.fields[${fieldIndex}]`);
      }
      if (collection.display === "timed-text") {
        const data = row.timedText;
        assert(data !== undefined && data !== null && typeof data === "object" && !Array.isArray(data)
          && Object.keys(data).every(key => ["text", "range", "separator", "moveBefore", "append", "trailingSeparator"].includes(key))
          && row.fields.some((field: NleInspectorFieldDraft) => field.id === data.text && field.control === "multiline")
          && row.fields.some((field: NleInspectorFieldDraft) => field.id === data.range && field.control === "exact-time-range"),
        `${rowLabel} requires a literal-text field and an interval field.`);
        const separatorFields = [data.separator, data.trailingSeparator].filter(id => id !== undefined);
        const commandFields = [data.moveBefore, ...(data.append === undefined ? [] : [data.append])];
        const ids = [data.text, data.range, ...separatorFields, ...commandFields];
        assert(ids.length === row.fields.length && new Set(ids).size === ids.length
          && (data.append === undefined && data.trailingSeparator === undefined || rowIndex === collection.rows.length - 1)
          && [...separatorFields, ...commandFields].every(id => row.fields.some((field: NleInspectorFieldDraft) =>
            field.id === id && field.control === "text" && typeof field.value === "string"
            && (separatorFields.includes(id) || field.value === "") && field.operation !== undefined)),
        `${rowLabel} requires distinct separator and list edit fields.`);
      } else {
        assert(row.timedText === undefined, `${rowLabel}.timedText requires a timed-text collection.`);
      }
      if (row.actions !== undefined) assertActions(row.actions, rowLabel);
    }
  }
}

const animatableValueTypes = new Set(["number", "boolean", "string", "color", "vec2", "vec3", "path"]);
const pictureFitValues = new Set(["fill", "contain", "cover"]);
function assertPictureInputDeclarations(
  inputs: unknown,
  key: string,
  forbiddenPorts: readonly string[] = [],
): void {
  if (inputs === undefined) return;
  const forbidden = new Set(["signal", ...forbiddenPorts]);
  assert(
    Array.isArray(inputs) && inputs.every((input) => {
      if (input === null || typeof input !== "object") return false;
      const decl = input as Partial<NleInspectorPictureInputDeclaration>;
      return typeof decl.name === "string" && /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u.test(decl.name)
        && !forbidden.has(decl.name)
        && typeof decl.label === "string" && decl.label.trim().length > 0
        && (decl.labelMessage === undefined || (typeof decl.labelMessage === "string" && decl.labelMessage.trim().length > 0))
        && (decl.required === undefined || typeof decl.required === "boolean")
        && (decl.defaultFit === undefined || pictureFitValues.has(decl.defaultFit))
        && (decl.space === undefined || decl.space === "frame" || decl.space === "source");
    }),
    `NLE Inspector ${key} has invalid pictureInputs presentation.`,
  );
}
function assertAnimatablePaths(paths: unknown, key: string): void {
  if (paths === undefined) return;
  assert(
    Array.isArray(paths) && paths.every(item =>
      item !== null && typeof item === "object"
      && typeof (item as { path?: unknown }).path === "string"
      && ((item as { path: string }).path.trim().length > 0)
      && typeof (item as { type?: unknown }).type === "string"
      && animatableValueTypes.has((item as { type: string }).type)),
    `NLE Inspector ${key} has invalid animatablePaths presentation.`,
  );
}

function assertContribution(value: NleInspectorPresentationContribution): void {
  assert(value !== null && typeof value === "object", "NLE Inspector contribution must be an object.");
  for (const key of Object.keys(value)) {
    assert(["kind", "package", "components", "operators", "transitions", "reconstructions"].includes(key),
      `Unknown NLE Inspector contribution field: ${key}.`);
  }
  assert(Array.isArray(value.components)
    && Array.isArray(value.operators)
    && (value.transitions === undefined || Array.isArray(value.transitions))
    && (value.reconstructions === undefined || Array.isArray(value.reconstructions)),
    "NLE Inspector contribution declarations must be arrays.");
  assertContributionOwner(value.package, [
    ...value.components.map((entry) => entry.component),
    ...value.operators.map((entry) => entry.operator),
    ...(value.transitions ?? []).map(entry => entry.operator),
    ...(value.reconstructions ?? []).map(entry => entry.operator),
  ], "NLE Inspector contribution");
  const keys = new Set<string>();
  for (const entry of value.components) {
    const key = `component:${packageSymbolKey(entry.component)}`;
    assert(!keys.has(key), `NLE Inspector contribution repeats ${key}.`);
    keys.add(key);
    assert(typeof entry.title === "string" && entry.title.trim().length > 0,
      `NLE Inspector ${key} title must be nonempty text.`);
    assertPictureInputDeclarations(entry.pictureInputs, key);
    assertAnimatablePaths(entry.animatablePaths, key);
    assert(entry.project === undefined || typeof entry.project === "function", `NLE Inspector ${key} projector is not callable.`);
  }
  for (const entry of value.operators) {
    const key = `operator:${packageSymbolKey(entry.operator)}`;
    assert(!keys.has(key), `NLE Inspector contribution repeats ${key}.`);
    keys.add(key);
    assert(typeof entry.title === "string" && entry.title.trim().length > 0,
      `NLE Inspector ${key} title must be nonempty text.`);
    assert(entry.processTiming === undefined || entry.processTiming === false, `NLE Inspector ${key} has invalid Process timing presentation.`);
    assert(entry.busInputs === undefined || (Array.isArray(entry.busInputs) && (entry.busInputs as readonly NleInspectorBusInputDeclaration[]).every(input =>
      input !== null && typeof input === "object"
      && typeof input.name === "string" && input.name.trim().length > 0 && input.name !== "signal"
      && typeof input.label === "string" && input.label.trim().length > 0
      && (input.labelMessage === undefined || (typeof input.labelMessage === "string" && input.labelMessage.trim().length > 0)))),
    `NLE Inspector ${key} has invalid busInputs presentation.`);
    assertPictureInputDeclarations(entry.pictureInputs, key);
    assertAnimatablePaths(entry.animatablePaths, key);
    assert(entry.processTitle === undefined || typeof entry.processTitle === "function", `NLE Inspector ${key} Process title is not callable.`);
    assert(entry.project === undefined || typeof entry.project === "function", `NLE Inspector ${key} projector is not callable.`);
  }
  for (const entry of value.transitions ?? []) {
    const key = `transition:${packageSymbolKey(entry.operator)}`;
    assert(!keys.has(key), `NLE Inspector contribution repeats ${key}.`);
    keys.add(key);
    assert(typeof entry.title === "string" && entry.title.trim().length > 0,
      `NLE Inspector ${key} title must be nonempty text.`);
    assertPictureInputDeclarations(entry.pictureInputs, key, ["outgoing", "incoming"]);
    assertAnimatablePaths(entry.animatablePaths, key);
    assert(entry.project === undefined || typeof entry.project === "function", `NLE Inspector ${key} projector is not callable.`);
  }

  for (const entry of value.reconstructions ?? []) {
    const key = `reconstruction:${packageSymbolKey(entry.operator)}`;
    assert(!keys.has(key), `NLE Inspector contribution repeats ${key}.`);
    keys.add(key);
    assert(entry.kind === "nearest" || entry.kind === "frame-blend" || entry.kind === "optical-flow",
      `NLE Inspector ${key} has unsupported reconstruction kind.`);
  }

}

export function createNleInspectorPresentationContribution(value: {
  readonly package: string;
  readonly components?: readonly NleInspectorComponentPresentation[];
  readonly operators?: readonly NleInspectorOperatorPresentation[];
  readonly transitions?: readonly NleInspectorTransitionPresentation[];
  readonly reconstructions?: readonly NleInspectorReconstructionPresentation[];
}): NleInspectorPresentationContribution {
  const contribution: NleInspectorPresentationContribution = {
    kind: nleInspectorPresentationContributionKind,
    package: value.package,
    components: [...(value.components ?? [])],
    operators: [...(value.operators ?? [])],
    ...(value.transitions === undefined ? {} : { transitions: [...value.transitions] }),
    ...(value.reconstructions === undefined ? {} : { reconstructions: [...value.reconstructions] }),
  };
  assertContribution(contribution);
  return contribution;
}

function frames(value: NleItem["start"], project: NleProject): number {
  const exact = exactTemporalRational(value);
  return rationalToNumber(multiplyRational(exact, rational(BigInt(project.editRate.numerator), BigInt(project.editRate.denominator))));
}

function isLockedTrack(composition: NleComposition, editing: NleEditingContext, trackId: string): boolean {
  return resolveEffectiveLockedTracks(composition, editing.lockedTracks).effective.has(trackId);
}

type LocatedInspectorItem =
  | { readonly medium: "picture"; readonly composition: NleComposition; readonly track: NlePictureTrack; readonly item: NlePictureItem; readonly hostSignalId?: string }
  | { readonly medium: "camera"; readonly composition: NleComposition; readonly space: NlePictureSpace; readonly track: NlePictureCameraTrack; readonly item: NlePictureCameraItem }
  | { readonly medium: "rig"; readonly composition: NleComposition; readonly track: NlePictureRigTrack; readonly item: NlePictureRigItem }
  | { readonly medium: "audio"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly item: NleAudioItem };

function locatedItem(project: NleProject, editing: NleEditingContext, id: string): LocatedInspectorItem {
  const composition = findNleComposition(project, editing.activeComposition);
  for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
    const item = track.items.find((candidate) => candidate.id === id);
    if (item !== undefined) return { medium: "picture", composition, track, item };
  }
  for (const space of flattenNlePictureSpaces(composition.picture.tracks)) {
    if (space.camera === undefined) continue;
    const item = space.camera.items.find((candidate) => candidate.id === id);
    if (item !== undefined) return { medium: "camera", composition, space, track: space.camera, item };
  }
  for (const signal of composition.picture.signals ?? []) {
    const item = signal.items.find((candidate) => candidate.id === id);
    if (item !== undefined) {
      return {
        medium: "picture",
        composition,
        track: { kind: "picture", id: signal.id, ...(signal.name === undefined ? {} : { name: signal.name }), enabled: signal.enabled, items: signal.items },
        item,
        hostSignalId: signal.id,
      };
    }
  }
  for (const rig of composition.picture.rigs ?? []) {
    const item = rig.items.find((candidate) => candidate.id === id);
    if (item !== undefined) return { medium: "rig", composition, track: rig, item };
  }
  for (const track of composition.audio.tracks) {
    const item = track.items.find((candidate) => candidate.id === id);
    if (item !== undefined) return { medium: "audio", composition, track, item };
  }
  throw new Error(`NLE Inspector Item ${id} is not in active Composition ${composition.id}.`);
}

function isRigParentAcyclic(
  rigs: readonly NlePictureRigTrack[],
  childRigId: string,
  candidateParentId: string,
): boolean {
  if (candidateParentId === childRigId) return false;
  const parents = new Map<string, Set<string>>();
  for (const rig of rigs) {
    const set = new Set<string>();
    for (const item of rig.items) {
      if (item.transform.parent !== undefined) set.add(item.transform.parent);
    }
    parents.set(rig.id, set);
  }
  const visited = new Set<string>();
  const stack = [candidateParentId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current === childRigId) return false;
    if (visited.has(current)) continue;
    visited.add(current);
    for (const next of parents.get(current) ?? []) stack.push(next);
  }
  return true;
}

function exactSeconds(value: ExactTemporalValue): number {
  return rationalToNumber(exactTemporalRational(value));
}

function compositionValues(composition: NleComposition): { readonly values?: readonly NleValueChannel[] } {
  return composition.values !== undefined && composition.values.length > 0
    ? { values: structuredClone(composition.values) }
    : {};
}

type DriverClock = {
  readonly clock: "item" | "comp";
  readonly startSeconds?: number;
  readonly durationSeconds?: number;
};

type BuiltinFieldAnimationSpec = {
  readonly scalar: string;
  readonly compound?: { readonly property: string; readonly index: 0 | 1 | 2; readonly requiresVec3?: true };
  readonly display?: NleInspectorFieldDisplayTransform;
};

function isVec3Track(track: NleAnimatedTrack, composition: NleComposition): boolean {
  if (track.type === "vec3") return true;
  if ("keyframes" in track) {
    const sample = track.keyframes[0]?.value;
    return Array.isArray(sample) && sample.length === 3;
  }
  if ("ref" in track) {
    if (track.component !== undefined) return false;
    const channel = composition.values?.find(candidate => candidate.id === track.ref);
    return channel !== undefined && isVec3Track(channel.track, composition);
  }
  return false;
}

function buildFieldDriver(
  project: NleProject,
  composition: NleComposition,
  target: NleInspectorAnimateTarget | undefined,
  property: string,
  track: NleAnimatedTrack,
  clock: DriverClock,
  options?: {
    readonly compound?: { readonly index: 0 | 1 | 2 };
    readonly display?: NleInspectorFieldDisplayTransform;
  },
): NleInspectorFieldDriver {
  let kind: NleInspectorFieldDriver["kind"];
  let valName: string | undefined;
  let spaceName: string | undefined;
  let targetLabel: string | undefined;
  let targetKind: "item" | "rig" | undefined;
  if ("ref" in track) {
    kind = "val";
    const channel = composition.values?.find(candidate => candidate.id === track.ref);
    valName = channel?.name?.trim() || track.ref;
  } else if ("projectSpace" in track) {
    kind = "project-space";
    const space = findNlePictureSpace(composition.picture.tracks, track.projectSpace);
    spaceName = space?.name?.trim() || track.projectSpace;
    if (track.projectTarget !== undefined) {
      targetKind = "item";
      const found = indexNleComposition(composition).item(track.projectTarget);
      targetLabel = found !== undefined ? (found.item.name?.trim() || resolveNleItemTitle(project, found.item)) : track.projectTarget;
    } else if (track.projectRig !== undefined) {
      targetKind = "rig";
      const rig = composition.picture.rigs?.find(candidate => candidate.id === track.projectRig);
      targetLabel = rig?.name?.trim() || track.projectRig;
    }
  } else {
    kind = "keyframes";
  }
  return {
    kind,
    ...(target === undefined ? {} : { target }),
    property,
    ...(options?.compound === undefined ? {} : { compound: options.compound }),
    ...(options?.display === undefined || options.display === "identity" ? {} : { display: options.display }),
    clock: clock.clock,
    ...(clock.startSeconds === undefined ? {} : { startSeconds: clock.startSeconds }),
    ...(clock.durationSeconds === undefined ? {} : { durationSeconds: clock.durationSeconds }),
    track: structuredClone(track),
    ...(valName === undefined ? {} : { valName }),
    ...(spaceName === undefined ? {} : { spaceName }),
    ...(targetLabel === undefined ? {} : { targetLabel }),
    ...(targetKind === undefined ? {} : { targetKind }),
  };
}

function resolveBuiltinFieldDriver(
  project: NleProject,
  composition: NleComposition,
  animations: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined,
  spec: BuiltinFieldAnimationSpec | undefined,
  target: NleInspectorAnimateTarget | undefined,
  clock: DriverClock,
): NleInspectorFieldDriver | undefined {
  if (animations === undefined || spec === undefined) return undefined;
  const direct = animations[spec.scalar];
  if (direct !== undefined) {
    return buildFieldDriver(project, composition, target, spec.scalar, direct, clock, {
      ...(spec.display === undefined ? {} : { display: spec.display }),
    });
  }
  if (spec.compound !== undefined) {
    const compoundTrack = animations[spec.compound.property];
    if (compoundTrack !== undefined && (!spec.compound.requiresVec3 || isVec3Track(compoundTrack, composition))) {
      return buildFieldDriver(project, composition, target, spec.compound.property, compoundTrack, clock, {
        compound: { index: spec.compound.index },
        ...(spec.display === undefined ? {} : { display: spec.display }),
      });
    }
  }
  return undefined;
}

function collectBuiltinDrivers(
  project: NleProject,
  composition: NleComposition,
  animations: Readonly<Record<string, NleAnimatedTrack | undefined>> | undefined,
  specs: Readonly<Record<string, BuiltinFieldAnimationSpec>>,
  target: NleInspectorAnimateTarget | undefined,
  clock: DriverClock,
): Record<string, NleInspectorFieldDriver> {
  const result: Record<string, NleInspectorFieldDriver> = {};
  if (animations === undefined) return result;
  for (const [key, spec] of Object.entries(specs)) {
    const driver = resolveBuiltinFieldDriver(project, composition, animations, spec, target, clock);
    if (driver !== undefined) result[key] = driver;
  }
  return result;
}

const pictureFrameDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  width: { scalar: "width", compound: { property: "size", index: 0 } },
  height: { scalar: "height", compound: { property: "size", index: 1 } },
  contentX: { scalar: "contentX", compound: { property: "content", index: 0 } },
  contentY: { scalar: "contentY", compound: { property: "content", index: 1 } },
  cropLeft: { scalar: "cropLeft", display: "percent" },
  cropTop: { scalar: "cropTop", display: "percent" },
  cropRight: { scalar: "cropRight", display: "percent" },
  cropBottom: { scalar: "cropBottom", display: "percent" },
};

const pictureTransformDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  x: { scalar: "x", compound: { property: "position", index: 0 } },
  y: { scalar: "y", compound: { property: "position", index: 1 } },
  z: { scalar: "z", compound: { property: "position", index: 2, requiresVec3: true } },
  scaleX: { scalar: "scaleX", compound: { property: "scale", index: 0 }, display: "percent" },
  scaleY: { scalar: "scaleY", compound: { property: "scale", index: 1 }, display: "percent" },
  anchorX: { scalar: "anchorX", compound: { property: "anchor", index: 0 }, display: "percent" },
  anchorY: { scalar: "anchorY", compound: { property: "anchor", index: 1 }, display: "percent" },
  rotationX: { scalar: "rotationX" },
  rotationY: { scalar: "rotationY" },
  rotationZ: { scalar: "rotationZ" },
  perspective: { scalar: "perspective" },
  opacity: { scalar: "opacity", display: "percent" },
};

const adjustDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  opacity: { scalar: "opacity", display: "percent" },
};

const audioScalarDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  gain: { scalar: "gain", display: "audio-db" },
  pan: { scalar: "pan", display: "audio-pan" },
};

const cameraDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  x: { scalar: "x", compound: { property: "position", index: 0 } },
  y: { scalar: "y", compound: { property: "position", index: 1 } },
  z: { scalar: "z", compound: { property: "position", index: 2, requiresVec3: true } },
  targetX: { scalar: "targetX", compound: { property: "target", index: 0 } },
  targetY: { scalar: "targetY", compound: { property: "target", index: 1 } },
  targetZ: { scalar: "targetZ", compound: { property: "target", index: 2, requiresVec3: true } },
  roll: { scalar: "roll" },
  rotationX: { scalar: "rotationX" },
  rotationY: { scalar: "rotationY" },
  rotationZ: { scalar: "rotationZ" },
  fov: { scalar: "fov" },
};

const rigDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  x: { scalar: "x", compound: { property: "position", index: 0 } },
  y: { scalar: "y", compound: { property: "position", index: 1 } },
  z: { scalar: "z", compound: { property: "position", index: 2, requiresVec3: true } },
  scaleX: { scalar: "scaleX", compound: { property: "scale", index: 0 }, display: "percent" },
  scaleY: { scalar: "scaleY", compound: { property: "scale", index: 1 }, display: "percent" },
  scaleZ: { scalar: "scaleZ", compound: { property: "scale", index: 2, requiresVec3: true }, display: "percent" },
  rotationX: { scalar: "rotationX" },
  rotationY: { scalar: "rotationY" },
  rotationZ: { scalar: "rotationZ" },
};

const stackDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  ...rigDriverSpecs,
  perspective: { scalar: "perspective" },
  opacity: { scalar: "opacity", display: "percent" },
};

const spaceDriverSpecs: Readonly<Record<string, BuiltinFieldAnimationSpec>> = {
  opacity: { scalar: "opacity", display: "percent" },
};

function itemClock(item: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue }): DriverClock {
  return { clock: "item", startSeconds: exactSeconds(item.start), durationSeconds: exactSeconds(item.duration) };
}

function itemProcessClock(
  item: { readonly start: ExactTemporalValue; readonly duration: ExactTemporalValue },
  process: { readonly activeRange?: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue } },
): DriverClock {
  if (process.activeRange === undefined) return itemClock(item);
  const startSeconds = exactSeconds(item.start) + exactSeconds(process.activeRange.start);
  const durationSeconds = exactSeconds(subtractExactTemporalValues(process.activeRange.end, process.activeRange.start));
  return { clock: "item", startSeconds, durationSeconds };
}

function compClock(
  project: NleProject,
  composition: NleComposition,
  process?: { readonly activeRange?: { readonly start: ExactTemporalValue; readonly end: ExactTemporalValue } },
): DriverClock {
  if (process?.activeRange !== undefined) {
    return {
      clock: "item",
      startSeconds: exactSeconds(process.activeRange.start),
      durationSeconds: exactSeconds(subtractExactTemporalValues(process.activeRange.end, process.activeRange.start)),
    };
  }
  return {
    clock: "comp",
    startSeconds: 0,
    durationSeconds: exactSeconds(compositionScopeDuration(project, composition)),
  };
}

function withBuiltinDriver(field: NleInspectorField, driver: NleInspectorFieldDriver | undefined): NleInspectorField {
  if (driver === undefined) return field;
  const { editable: _editable, ...rest } = field;
  return { ...rest, driver };
}

function projectMaskDrivers(
  project: NleProject,
  composition: NleComposition,
  mask: NleEffectMask,
  target: NleInspectorAnimateTarget | undefined,
  clock: DriverClock,
): Readonly<Record<string, NleInspectorFieldDriver>> | undefined {
  const animations = mask.animations;
  if (animations === undefined) return undefined;
  const drivers: Record<string, NleInspectorFieldDriver> = {};
  if (animations.feather !== undefined) {
    drivers.feather = buildFieldDriver(project, composition, target, "feather", animations.feather, clock);
  }
  if (mask.kind === "path" && animations.expansion !== undefined) {
    drivers.expansion = buildFieldDriver(project, composition, target, "expansion", animations.expansion, clock);
  }
  if (animations.opacity !== undefined) {
    drivers.opacity = buildFieldDriver(project, composition, target, "opacity", animations.opacity, clock, { display: "percent" });
  }
  if (mask.kind === "path") {
    for (const entry of mask.paths) {
      const opacityKey = `paths.${entry.id}.opacity`;
      const pathKey = `paths.${entry.id}.path`;
      if (animations[opacityKey] !== undefined) {
        drivers[opacityKey] = buildFieldDriver(project, composition, target, opacityKey, animations[opacityKey]!, clock, { display: "percent" });
      }
      if (animations[pathKey] !== undefined) {
        drivers[pathKey] = buildFieldDriver(project, composition, target, pathKey, animations[pathKey]!, clock);
      }
    }
  }
  return Object.keys(drivers).length > 0 ? drivers : undefined;
}

function compositionScopeDuration(project: NleProject, composition: NleComposition, process?: NlePictureProcess): ExactTemporalValue {
  if (process?.activeRange !== undefined) {
    return subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
  }
  const duration = nleCompositionDuration(project, composition);
  return compareExactTemporalValues(duration, exactTemporalZero()) > 0
    ? duration
    : { ticks: "1", timeBase: { numerator: 1, denominator: 1 } };
}

function validateEdit(field: NleInspectorFieldDraft, value: string | number | boolean): void {
  if (field.control === "number") {
    assert(typeof value === "number" && Number.isFinite(value),
      `NLE Inspector field ${field.id} requires a finite number.`);
    assert(field.minimum === undefined || value >= field.minimum,
      `NLE Inspector field ${field.id} is below its minimum.`);
    assert(field.maximum === undefined || value <= field.maximum,
      `NLE Inspector field ${field.id} is above its maximum.`);
  } else if (field.control === "boolean") {
    assert(typeof value === "boolean", `NLE Inspector field ${field.id} requires a boolean.`);
  } else {
    assert(typeof value === "string", `NLE Inspector field ${field.id} requires text.`);
  }
  if (field.control === "select") {
    assert(field.options?.some((option) => option.value === value),
      `NLE Inspector field ${field.id} value is not an option.`);
  }
}

function timeFieldOperation(field: NleInspectorFieldDraft, value: unknown): unknown {
  if (field.control === "exact-time") {
    assert(field.timeOperation !== undefined, `NLE Inspector time ${field.id} is read-only.`);
    assertTime(value, field.id, field.positiveTime);
    return field.timeOperation(value);
  }
  assert(field.timeRangeOperation !== undefined, `NLE Inspector time range ${field.id} is read-only.`);
  assertTimeRange(value, field.id);
  return field.timeRangeOperation(value);
}

function validateTextEdit(field: NleInspectorFieldDraft, edit: NleInspectorTextEdit): void {
  assert(edit !== null && typeof edit === "object" && edit.before === field.value
    && Array.isArray(edit.replacements) && edit.replacements.length > 0,
    `NLE Inspector text ${field.id} changed or its replacement is invalid.`);
  let length = edit.before.length;
  for (const replacement of edit.replacements) {
    assert(replacement !== null && typeof replacement === "object"
      && Number.isSafeInteger(replacement.start) && Number.isSafeInteger(replacement.end)
      && replacement.start >= 0 && replacement.end >= replacement.start && replacement.end <= length
      && typeof replacement.text === "string" && !replacement.text.includes("\r"),
      `NLE Inspector text ${field.id} has an invalid replacement range.`);
    length += replacement.text.length - (replacement.end - replacement.start);
  }
}

type ProjectedPackageSection = {
  readonly section: NleInspectorSection;
  readonly draft: NleInspectorFormDraft;
  readonly context?: NleComponentAuthoringContext
    | NleProcessAuthoringContext;
  readonly address?: NleProcessAddress;
  readonly editable: boolean;
  readonly writable?: boolean;
  readonly pictureInput?: {
    readonly hostSignalId?: string;
    readonly declared?: readonly NleInspectorPictureInputDeclaration[];
  };
  /** NLE-owned forms plan their own edits; package forms go through package authoring. */
  readonly plan?: (operation: unknown) => NleTransaction;
};

const DEFAULT_EFFECT_MASK_PATH: NleAnimatedPath = {
  closed: true,
  points: [
    { p: [0.15, 0.15] },
    { p: [0.85, 0.15] },
    { p: [0.85, 0.85] },
    { p: [0.15, 0.85] },
  ],
};

function availablePictureCompositions(
  project: NleProject,
  compositionId: string,
): readonly NleInspectorPictureInputOption[] {
  const parents = projectCompositionParents(project);
  const forbidden = new Set<string>([compositionId]);
  const stack = [compositionId];
  while (stack.length > 0) {
    const current = stack.pop()!;
    for (const parent of parents.get(current) ?? []) {
      if (forbidden.has(parent)) continue;
      forbidden.add(parent);
      stack.push(parent);
    }
  }
  const options: NleInspectorPictureInputOption[] = [];
  for (const candidate of project.compositions) {
    if (forbidden.has(candidate.id)) continue;
    if (exactTemporalRational(nleCompositionDuration(project, candidate)).numerator <= 0n) continue;
    options.push({ id: candidate.id, label: candidate.name?.trim() || candidate.id });
  }
  return options;
}

function availablePictureSignals(
  composition: NleComposition,
  hostSignalId?: string,
): readonly NleInspectorPictureInputOption[] {
  const signals = composition.picture.signals ?? [];
  if (signals.length === 0) return [];
  if (hostSignalId === undefined) {
    return signals.map(signal => ({ id: signal.id, label: signal.name?.trim() || signal.id }));
  }
  const deps = new Map<string, Set<string>>();
  for (const ref of enumerateNleCompositionSignalRefs(composition)) {
    if (ref.owner.container?.kind !== "signal") continue;
    const consumer = ref.owner.container.signal.id;
    let set = deps.get(consumer);
    if (set === undefined) {
      set = new Set();
      deps.set(consumer, set);
    }
    set.add(ref.signal);
  }
  const reachesHost = (start: string): boolean => {
    const visited = new Set<string>();
    const stack = [start];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === hostSignalId) return true;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of deps.get(current) ?? []) stack.push(next);
    }
    return false;
  };
  return signals
    .filter(signal => !reachesHost(signal.id))
    .map(signal => ({ id: signal.id, label: signal.name?.trim() || signal.id }));
}

function projectPictureInputValue(input: NlePictureInput | undefined): NleInspectorPictureInputValue | null {
  if (input === undefined) return null;
  const target = input.source === "signal"
    ? input.signal
    : input.source === "media"
      ? input.asset.path
      : input.composition;
  return {
    source: input.source,
    target,
    ...(input.fit === undefined ? {} : { fit: input.fit }),
    ...(input.cropLeft === undefined ? {} : { cropLeft: input.cropLeft }),
    ...(input.cropTop === undefined ? {} : { cropTop: input.cropTop }),
    ...(input.cropRight === undefined ? {} : { cropRight: input.cropRight }),
    ...(input.cropBottom === undefined ? {} : { cropBottom: input.cropBottom }),
  };
}

function pictureInputTarget(input: NlePictureInput): string {
  return input.source === "signal"
    ? input.signal
    : input.source === "media"
      ? input.asset.path
      : input.composition;
}

function buildLinearPictureInputTime(
  scopeDuration: ExactTemporalValue,
  sourceDuration?: ExactTemporalValue,
): NleTimeMapping {
  if (sourceDuration !== undefined
    && compareExactTemporalValues(sourceDuration, exactTemporalZero()) > 0
    && compareExactTemporalValues(scopeDuration, sourceDuration) > 0) {
    return nleLinearTimeMapping(
      scopeDuration,
      exactTemporalZero(),
      { numerator: 1, denominator: 1 },
      { start: exactTemporalZero(), end: sourceDuration },
    );
  }
  return nleLinearTimeMapping(scopeDuration);
}

function assertPictureInputEdit(value: unknown, label: string): asserts value is NleInspectorPictureInputEdit {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} requires a picture-input edit.`);
  const edit = value as Readonly<Record<string, unknown>>;
  if (edit.pictureAction === "clear") {
    assert(Object.keys(edit).length === 1, `${label} clear edit is invalid.`);
    return;
  }
  if (edit.pictureAction === "set") {
    if (edit.source === "signal") {
      assert(Object.keys(edit).every(key => key === "pictureAction" || key === "source" || key === "signal")
        && typeof edit.signal === "string" && edit.signal.length > 0, `${label} signal set edit is invalid.`);
      return;
    }
    if (edit.source === "media") {
      assert(Object.keys(edit).every(key => key === "pictureAction" || key === "source" || key === "path" || key === "mediaDuration")
        && typeof edit.path === "string" && edit.path.trim().length > 0, `${label} media set edit is invalid.`);
      assertProjectRelativePath(edit.path.trim(), label);
      if (edit.mediaDuration !== undefined) assertTime(edit.mediaDuration, `${label}.mediaDuration`, true);
      return;
    }
    if (edit.source === "composition") {
      assert(Object.keys(edit).every(key => key === "pictureAction" || key === "source" || key === "composition")
        && typeof edit.composition === "string" && edit.composition.length > 0, `${label} composition set edit is invalid.`);
      return;
    }
    throw new Error(`${label} set edit source is invalid.`);
  }
  if (edit.pictureAction === "update") {
    const allowed = new Set(["pictureAction", "fit", "cropLeft", "cropTop", "cropRight", "cropBottom"]);
    assert(Object.keys(edit).every(key => allowed.has(key)), `${label} update edit contains unknown fields.`);
    if (edit.fit !== undefined && edit.fit !== null) {
      assert(typeof edit.fit === "string" && pictureFitValues.has(edit.fit), `${label}.fit is invalid.`);
    }
    for (const key of ["cropLeft", "cropTop", "cropRight", "cropBottom"] as const) {
      const inset = edit[key];
      if (inset !== undefined) {
        assert(typeof inset === "number" && Number.isFinite(inset) && inset >= 0 && inset < 1, `${label}.${key} must be in [0, 1).`);
      }
    }
    return;
  }
  throw new Error(`${label} pictureAction is invalid.`);
}

function applyPictureInputEdit(
  project: NleProject,
  composition: NleComposition,
  current: NlePictureInput | undefined,
  edit: NleInspectorPictureInputEdit,
  scopeDuration: ExactTemporalValue,
  defaultFit: NlePictureFit,
  label: string,
  hostSignalId?: string,
): NlePictureInput | undefined {
  if (edit.pictureAction === "clear") return undefined;
  if (edit.pictureAction === "set") {
    const nextTarget = edit.source === "signal"
      ? edit.signal
      : edit.source === "media"
        ? edit.path.trim()
        : edit.composition;
    if (current !== undefined && current.source === edit.source && pictureInputTarget(current) === nextTarget) {
      return current;
    }
    const fitPatch = current?.fit !== undefined && current.fit !== defaultFit ? { fit: current.fit } : {};
    const cropPatch = normalizeNlePictureCropInsets(current);
    if (edit.source === "signal") {
      const valid = availablePictureSignals(composition, hostSignalId).some(signal => signal.id === edit.signal);
      assert(valid, `${label} cannot reference signal "${edit.signal}".`);
      return { source: "signal", signal: edit.signal, ...fitPatch, ...cropPatch };
    }
    if (edit.source === "media") {
      assertProjectRelativePath(nextTarget, label);
      return {
        source: "media",
        asset: { path: nextTarget },
        sourceTime: edit.mediaDuration === undefined
          ? nleLinearTimeMapping(scopeDuration, exactTemporalZero(), { numerator: 0, denominator: 1 })
          : buildLinearPictureInputTime(scopeDuration, edit.mediaDuration),
        ...fitPatch,
        ...cropPatch,
      };
    }
    const valid = availablePictureCompositions(project, composition.id).some(candidate => candidate.id === edit.composition);
    assert(valid, `${label} cannot reference composition "${edit.composition}".`);
    const targetComp = findNleComposition(project, edit.composition);
    const compDuration = nleCompositionDuration(project, targetComp);
    return {
      source: "composition",
      composition: edit.composition,
      sourceTime: buildLinearPictureInputTime(scopeDuration, compDuration),
      ...fitPatch,
      ...cropPatch,
    };
  }
  assert(current !== undefined, `${label} cannot update fit or crop before selecting a picture source.`);
  const nextFit: NlePictureFit | undefined = edit.fit === null
    ? undefined
    : edit.fit !== undefined
      ? (edit.fit === defaultFit ? undefined : edit.fit)
      : current.fit;
  const mergedCrop: NlePictureCropInsets = {
    ...(edit.cropLeft !== undefined ? { cropLeft: edit.cropLeft } : current.cropLeft !== undefined ? { cropLeft: current.cropLeft } : {}),
    ...(edit.cropTop !== undefined ? { cropTop: edit.cropTop } : current.cropTop !== undefined ? { cropTop: current.cropTop } : {}),
    ...(edit.cropRight !== undefined ? { cropRight: edit.cropRight } : current.cropRight !== undefined ? { cropRight: current.cropRight } : {}),
    ...(edit.cropBottom !== undefined ? { cropBottom: edit.cropBottom } : current.cropBottom !== undefined ? { cropBottom: current.cropBottom } : {}),
  };
  assert((mergedCrop.cropLeft ?? 0) + (mergedCrop.cropRight ?? 0) < 1, `${label} horizontal crop must sum to less than 100%.`);
  assert((mergedCrop.cropTop ?? 0) + (mergedCrop.cropBottom ?? 0) < 1, `${label} vertical crop must sum to less than 100%.`);
  const normalizedCrop = normalizeNlePictureCropInsets(mergedCrop);
  const { fit: _oldFit, cropLeft: _cl, cropTop: _ct, cropRight: _cr, cropBottom: _cb, ...rest } = structuredClone(current);
  return {
    ...rest,
    ...normalizedCrop,
    ...(nextFit === undefined ? {} : { fit: nextFit }),
  } as NlePictureInput;
}

function withUpdatedPictureInputs<T extends { readonly pictureInputs?: NlePictureInputs }>(
  host: T,
  inputs: NlePictureInputs | undefined,
): T {
  const { pictureInputs: _previous, ...rest } = structuredClone(host);
  return (inputs === undefined || Object.keys(inputs).length === 0 ? rest : { ...rest, pictureInputs: structuredClone(inputs) }) as T;
}

function processScopeDuration(item: NlePictureItem, process: NlePictureProcess): ExactTemporalValue {
  return process.activeRange === undefined
    ? item.duration
    : subtractExactTemporalValues(process.activeRange.end, process.activeRange.start);
}

function projectEffectMask(
  mask: NleEffectMask | undefined,
  editable: boolean,
  signals: readonly NleInspectorPictureInputOption[],
  compositions: readonly NleInspectorPictureInputOption[],
  driverContext?: {
    readonly project: NleProject;
    readonly composition: NleComposition;
    readonly target?: NleInspectorAnimateTarget;
    readonly clock: DriverClock;
  },
): NleInspectorEffectMask {
  if (mask === undefined) {
    return { kind: "none", editable, signals, compositions };
  }
  const drivers = driverContext === undefined
    ? undefined
    : projectMaskDrivers(driverContext.project, driverContext.composition, mask, driverContext.target, driverContext.clock);
  if (mask.kind === "path") {
    return {
      kind: "path",
      editable,
      feather: mask.feather ?? 0,
      expansion: mask.expansion ?? 0,
      opacity: Math.round((mask.opacity ?? 1) * 100),
      invert: mask.invert === true,
      paths: mask.paths.map((entry): NleInspectorEffectMaskPath => ({
        id: entry.id,
        mode: entry.mode ?? "add",
        opacity: Math.round((entry.opacity ?? 1) * 100),
        invert: entry.invert === true,
        pointCount: entry.path.points.length,
        closed: entry.path.closed,
        summary: formatNlePathString(entry.path),
      })),
      ...(drivers === undefined ? {} : { drivers }),
      signals,
      compositions,
    };
  }
  return {
    kind: "picture",
    editable,
    input: {
      port: "mask",
      required: true,
      defaultFit: "fill",
      current: projectPictureInputValue(mask.input),
      signals,
      compositions,
    },
    channel: mask.channel ?? "alpha",
    feather: mask.feather ?? 0,
    opacity: Math.round((mask.opacity ?? 1) * 100),
    invert: mask.invert === true,
    ...(drivers === undefined ? {} : { drivers }),
    signals,
    compositions,
  };
}

function assertEffectMaskEdit(value: unknown, label: string): asserts value is NleInspectorEffectMaskEdit {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} requires a mask edit.`);
  const edit = value as Readonly<Record<string, unknown>>;
  if (edit.maskAction === "clear" || edit.maskAction === "set-path") {
    assert(Object.keys(edit).length === 1, `${label} ${edit.maskAction} edit is invalid.`);
    return;
  }
  if (edit.maskAction === "set-picture") {
    assert(Object.keys(edit).every(key => key === "maskAction" || key === "input" || key === "channel"),
      `${label} set-picture edit contains unknown fields.`);
    assertPictureInputEdit(edit.input, `${label}.input`);
    assert((edit.input as NleInspectorPictureInputEdit).pictureAction === "set", `${label}.input must be a set edit.`);
    if (edit.channel !== undefined) {
      assert(typeof edit.channel === "string" && nleEffectMaskChannels.includes(edit.channel as NleEffectMaskChannel),
        `${label}.channel is invalid.`);
    }
    return;
  }
  if (edit.maskAction === "picture-input") {
    assert(Object.keys(edit).length === 2 && "edit" in edit, `${label} picture-input edit is invalid.`);
    assertPictureInputEdit(edit.edit, `${label}.edit`);
    return;
  }
  if (edit.maskAction === "update") {
    const allowed = new Set(["maskAction", "channel", "feather", "expansion", "opacity", "invert"]);
    assert(Object.keys(edit).every(key => allowed.has(key)), `${label} update edit contains unknown fields.`);
    if (edit.channel !== undefined) {
      assert(typeof edit.channel === "string" && nleEffectMaskChannels.includes(edit.channel as NleEffectMaskChannel),
        `${label}.channel is invalid.`);
    }
    if (edit.feather !== undefined) {
      assert(typeof edit.feather === "number" && Number.isFinite(edit.feather) && edit.feather >= 0,
        `${label}.feather must be a non-negative number.`);
    }
    if (edit.expansion !== undefined) {
      assert(typeof edit.expansion === "number" && Number.isFinite(edit.expansion),
        `${label}.expansion must be a finite number.`);
    }
    if (edit.opacity !== undefined) {
      assert(typeof edit.opacity === "number" && Number.isFinite(edit.opacity) && edit.opacity >= 0 && edit.opacity <= 100,
        `${label}.opacity must be a percentage in [0, 100].`);
    }
    if (edit.invert !== undefined) {
      assert(typeof edit.invert === "boolean", `${label}.invert must be a boolean.`);
    }
    return;
  }
  if (edit.maskAction === "path-update") {
    const allowed = new Set(["maskAction", "id", "mode", "opacity", "invert"]);
    assert(Object.keys(edit).every(key => allowed.has(key)) && typeof edit.id === "string" && edit.id.length > 0,
      `${label} path-update edit is invalid.`);
    if (edit.mode !== undefined) {
      assert(typeof edit.mode === "string" && nlePathEffectMaskModes.includes(edit.mode as NlePathEffectMaskMode),
        `${label}.mode is invalid.`);
    }
    if (edit.opacity !== undefined) {
      assert(typeof edit.opacity === "number" && Number.isFinite(edit.opacity) && edit.opacity >= 0 && edit.opacity <= 100,
        `${label}.opacity must be a percentage in [0, 100].`);
    }
    if (edit.invert !== undefined) {
      assert(typeof edit.invert === "boolean", `${label}.invert must be a boolean.`);
    }
    return;
  }
  if (edit.maskAction === "path-remove") {
    assert(Object.keys(edit).length === 2 && typeof edit.id === "string" && edit.id.length > 0,
      `${label} path-remove edit is invalid.`);
    return;
  }
  throw new Error(`${label} maskAction is invalid.`);
}

function applyEffectMaskEdit(
  project: NleProject,
  composition: NleComposition,
  current: NleEffectMask | undefined,
  edit: NleInspectorEffectMaskEdit,
  scopeDuration: ExactTemporalValue,
  label: string,
  hostSignalId?: string,
): NleEffectMask | undefined {
  if (edit.maskAction === "clear") return undefined;
  if (edit.maskAction === "set-path") {
    if (current?.kind === "path") return current;
    const next: NlePathEffectMask = {
      kind: "path",
      paths: [{ id: "mask-1", path: structuredClone(DEFAULT_EFFECT_MASK_PATH) }],
      ...(current?.feather === undefined ? {} : { feather: current.feather }),
      ...(current?.opacity === undefined ? {} : { opacity: current.opacity }),
      ...(current?.invert === true ? { invert: true } : {}),
      ...(current?.animations === undefined ? {} : { animations: structuredClone(current.animations) }),
    };
    return next;
  }
  if (edit.maskAction === "set-picture") {
    const nextInput = applyPictureInputEdit(
      project, composition, current?.kind === "picture" ? current.input : undefined,
      edit.input, scopeDuration, "fill", `${label}.input`, hostSignalId,
    );
    assert(nextInput !== undefined, `${label}.input is required.`);
    const carriedChannel = edit.channel ?? (current?.kind === "picture" ? current.channel : undefined);
    const keptAnimations = current?.animations === undefined ? undefined : Object.fromEntries(
      Object.entries(current.animations).filter(([key]) => key === "feather" || key === "opacity"),
    );
    const next: NlePictureEffectMask = {
      kind: "picture",
      input: nextInput,
      ...(carriedChannel === undefined || carriedChannel === "alpha" ? {} : { channel: carriedChannel }),
      ...(current?.feather === undefined ? {} : { feather: current.feather }),
      ...(current?.opacity === undefined ? {} : { opacity: current.opacity }),
      ...(current?.invert === true ? { invert: true } : {}),
      ...(keptAnimations === undefined || Object.keys(keptAnimations).length === 0 ? {} : { animations: structuredClone(keptAnimations) }),
    };
    return next;
  }
  if (edit.maskAction === "picture-input") {
    assert(current?.kind === "picture", `${label} is not a picture mask.`);
    if (edit.edit.pictureAction === "clear") return undefined;
    const nextInput = applyPictureInputEdit(
      project, composition, current.input, edit.edit, scopeDuration, "fill", `${label}.input`, hostSignalId,
    );
    if (nextInput === undefined) return undefined;
    return { ...structuredClone(current), input: nextInput };
  }
  if (edit.maskAction === "update") {
    assert(current !== undefined, `${label} has no mask to update.`);
    assert(edit.feather === undefined || current.animations?.feather === undefined,
      `${label}.feather is driven by animation; remove its animation before editing.`);
    assert(edit.expansion === undefined || current.animations?.expansion === undefined,
      `${label}.expansion is driven by animation; remove its animation before editing.`);
    assert(edit.opacity === undefined || current.animations?.opacity === undefined,
      `${label}.opacity is driven by animation; remove its animation before editing.`);
    if (current.kind === "path") {
      assert(edit.channel === undefined, `${label}.channel belongs only to picture masks.`);
      const nextFeather = edit.feather ?? current.feather ?? 0;
      const nextExpansion = edit.expansion ?? current.expansion ?? 0;
      const nextOpacity = edit.opacity !== undefined ? edit.opacity / 100 : (current.opacity ?? 1);
      const nextInvert = edit.invert ?? (current.invert === true);
      const { feather: _f, expansion: _e, opacity: _o, invert: _i, ...rest } = structuredClone(current);
      return {
        ...rest,
        ...(nextFeather === 0 ? {} : { feather: nextFeather }),
        ...(nextExpansion === 0 ? {} : { expansion: nextExpansion }),
        ...(nextOpacity === 1 ? {} : { opacity: nextOpacity }),
        ...(nextInvert ? { invert: true } : {}),
      };
    }
    assert(edit.expansion === undefined, `${label}.expansion belongs only to path masks.`);
    const nextChannel = edit.channel ?? current.channel ?? "alpha";
    const nextFeather = edit.feather ?? current.feather ?? 0;
    const nextOpacity = edit.opacity !== undefined ? edit.opacity / 100 : (current.opacity ?? 1);
    const nextInvert = edit.invert ?? (current.invert === true);
    const { channel: _c, feather: _f, opacity: _o, invert: _i, ...rest } = structuredClone(current);
    return {
      ...rest,
      ...(nextChannel === "alpha" ? {} : { channel: nextChannel }),
      ...(nextFeather === 0 ? {} : { feather: nextFeather }),
      ...(nextOpacity === 1 ? {} : { opacity: nextOpacity }),
      ...(nextInvert ? { invert: true } : {}),
    };
  }
  if (edit.maskAction === "path-update") {
    assert(current?.kind === "path", `${label} is not a path mask.`);
    const found = current.paths.some(entry => entry.id === edit.id);
    assert(found, `${label} has no path "${edit.id}".`);
    assert(edit.opacity === undefined || current.animations?.[`paths.${edit.id}.opacity`] === undefined,
      `${label} path "${edit.id}" opacity is driven by animation; remove its animation before editing.`);
    const nextPaths: NlePathEffectMaskEntry[] = current.paths.map((entry) => {
      if (entry.id !== edit.id) return structuredClone(entry);
      const nextMode = edit.mode ?? entry.mode ?? "add";
      const nextOpacity = edit.opacity !== undefined ? edit.opacity / 100 : (entry.opacity ?? 1);
      const nextInvert = edit.invert ?? (entry.invert === true);
      return {
        id: entry.id,
        path: structuredClone(entry.path),
        ...(nextMode === "add" ? {} : { mode: nextMode }),
        ...(nextOpacity === 1 ? {} : { opacity: nextOpacity }),
        ...(nextInvert ? { invert: true } : {}),
      };
    });
    return { ...structuredClone(current), paths: nextPaths };
  }
  assert(current?.kind === "path", `${label} is not a path mask.`);
  assert(current.paths.length > 1, `${label} must retain at least one path.`);
  const nextPaths = current.paths.filter(entry => entry.id !== edit.id).map(entry => structuredClone(entry));
  assert(nextPaths.length === current.paths.length - 1, `${label} has no path "${edit.id}".`);
  const { animations, ...rest } = structuredClone(current);
  const prunedAnimations = animations === undefined ? undefined : Object.fromEntries(
    Object.entries(animations).filter(([key]) => key !== `paths.${edit.id}.path` && key !== `paths.${edit.id}.opacity`),
  );
  return {
    ...rest,
    paths: nextPaths,
    ...(prunedAnimations === undefined || Object.keys(prunedAnimations).length === 0 ? {} : { animations: prunedAnimations }),
  };
}

function withUpdatedMask<T extends { readonly mask?: NleEffectMask }>(
  host: T,
  mask: NleEffectMask | undefined,
): T {
  const { mask: _previous, ...rest } = structuredClone(host);
  return (mask === undefined ? rest : { ...rest, mask: structuredClone(mask) }) as T;
}

function synthesizeMissingPictureInputFields(
  existingDrafts: readonly NleInspectorFormDraft[],
  declared: readonly NleInspectorPictureInputDeclaration[] | undefined,
  bound: NlePictureInputs | undefined,
  text: NleInspectorText,
): readonly NleInspectorFieldDraft[] {
  const present = new Set<string>();
  for (const draft of existingDrafts) {
    for (const field of draft.fields) {
      if (field.control === "picture-input" && field.picturePort !== undefined) {
        present.add(field.picturePort);
      }
    }
  }
  const missing: NleInspectorFieldDraft[] = [];
  for (const decl of declared ?? []) {
    if (present.has(decl.name)) continue;
    present.add(decl.name);
    missing.push({
      id: decl.name,
      label: decl.labelMessage === undefined ? decl.label : text(decl.labelMessage, decl.label),
      control: "picture-input",
      picturePort: decl.name,
      value: "",
    });
  }
  for (const port of Object.keys(bound ?? {})) {
    if (present.has(port)) continue;
    present.add(port);
    missing.push({
      id: port,
      label: port,
      control: "picture-input",
      picturePort: port,
      value: "",
    });
  }
  return missing;
}

function normalizeAssetSlotEditValue(slot: string, value: unknown): string | null {
  assert(typeof value === "string", `NLE Inspector asset-input ${slot} requires a project asset path string.`);
  const trimmed = value.trim();
  if (trimmed === "") return null;
  assertProjectRelativePath(trimmed, `NLE Inspector asset-input ${slot}`);
  return trimmed;
}

function fontSlotAssetUpdates(
  resolvedAssets: Readonly<Record<string, NleAssetReference>> | undefined,
  baseSlot: string,
  nextAssets: readonly string[],
): Readonly<Record<string, string | null>> {
  const updates: Record<string, string | null> = {};
  const prefix = `${baseSlot}.`;
  for (const slot of Object.keys(resolvedAssets ?? {})) {
    if (slot === baseSlot) {
      updates[slot] = null;
    } else if (slot.startsWith(prefix)) {
      const suffix = slot.slice(prefix.length);
      if (/^[1-9]\d*$/u.test(suffix)) {
        updates[slot] = null;
      }
    }
  }
  for (let i = 0; i < nextAssets.length; i += 1) {
    updates[fontAssetSlotName(baseSlot, i)] = nextAssets[i]!;
  }
  return updates;
}

function commandTargetKey(command: NleCommand): string | undefined {
  switch (command.kind) {
    case "picture-item.replace": return `picture-item:${command.item.id}`;
    case "picture-process.replace": return `picture-process:${command.item}:${command.process.id}`;
    case "picture-stack-process.replace": return `picture-stack-process:${command.stack}:${command.process.id}`;
    case "audio-track-process.replace": return `audio-track-process:${command.track}:${command.process.id}`;
    case "audio-item-process.replace": return `audio-item-process:${command.item}:${command.process.id}`;
    case "audio-bus.replace": return `audio-bus:${command.composition}:${command.bus.id}`;
    case "picture-transition.replace": return `picture-transition:${command.transition.id}`;
    case "parameter-record.update": return `parameter-record:${command.id}`;
    default: return undefined;
  }
}

function combineAtomicTransactions(
  project: NleProject,
  first: NleTransaction,
  buildSecond: (draft: NleProject) => NleTransaction,
): NleTransaction {
  const draft = first.commands.length === 0 ? project : applyNleTransaction(project, first);
  const second = buildSecond(draft);
  if (first.commands.length === 0) return second;
  if (second.commands.length === 0) return first;
  const secondByKey = new Map<string, NleCommand>();
  for (const cmd of second.commands) {
    const key = commandTargetKey(cmd);
    if (key !== undefined) secondByKey.set(key, cmd);
  }
  const consumedSecondKeys = new Set<string>();
  const merged: NleCommand[] = [];
  for (const cmd of first.commands) {
    const key = commandTargetKey(cmd);
    const later = key === undefined ? undefined : secondByKey.get(key);
    if (later === undefined) {
      merged.push(cmd);
      continue;
    }
    if (cmd.kind === "parameter-record.update" && later.kind === "parameter-record.update") {
      merged.push({
        kind: "parameter-record.update",
        id: cmd.id,
        ...(later.parameters !== undefined ? { parameters: later.parameters } : cmd.parameters !== undefined ? { parameters: cmd.parameters } : {}),
        ...(later.assets !== undefined ? { assets: later.assets } : cmd.assets !== undefined ? { assets: cmd.assets } : {}),
      });
      consumedSecondKeys.add(key!);
    }
  }
  for (const cmd of second.commands) {
    const key = commandTargetKey(cmd);
    if (key !== undefined && consumedSecondKeys.has(key)) continue;
    merged.push(cmd);
  }
  return { commands: merged };
}

function withUpdatedAssets<T extends { readonly assets?: Readonly<Record<string, NleAssetReference>> }>(
  host: T,
  assets: Readonly<Record<string, NleAssetReference>> | undefined,
): T {
  const { assets: _previous, ...rest } = structuredClone(host);
  return (assets === undefined ? rest : { ...rest, assets: structuredClone(assets) }) as T;
}

function withParameterSource<T extends {
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly assets?: Readonly<Record<string, NleAssetReference>>;
  readonly parameterRefs?: readonly string[];
}>(
  host: T,
  next: {
    readonly parameters: Readonly<Record<string, unknown>>;
    readonly assets?: Readonly<Record<string, NleAssetReference>>;
    readonly parameterRefs?: readonly string[];
  },
): T {
  const { parameterRefs: _previous, assets: _prevAssets, ...rest } = structuredClone(host);
  return {
    ...rest,
    parameters: structuredClone(next.parameters),
    ...(next.assets === undefined || Object.keys(next.assets).length === 0 ? {} : { assets: structuredClone(next.assets) }),
    ...(next.parameterRefs === undefined || next.parameterRefs.length === 0 ? {} : { parameterRefs: [...next.parameterRefs] }),
  } as unknown as T;
}

function assertParameterSourceEdit(value: unknown): asserts value is NleParameterSourceEdit {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), "NLE parameter source edit is invalid.");
  const edit = value as Readonly<Record<string, unknown>>;
  assert(Object.keys(edit).length === (edit.kind === "rename" ? 3 : 2)
    && (edit.kind === "select" && (edit.record === null || typeof edit.record === "string")
      || edit.kind === "create" && typeof edit.name === "string"
      || edit.kind === "rename" && typeof edit.record === "string" && typeof edit.name === "string"
      || edit.kind === "remove" && typeof edit.record === "string"), "NLE parameter source edit is invalid.");
}

function processContexts(
  project: NleProject,
  located: LocatedInspectorItem,
): readonly {
  readonly context: NleProcessAuthoringContext;
  readonly authored: NleProcess;
  readonly address: NleProcessAddress;
}[] {
  if (located.medium === "picture") {
    const { composition, track, item } = located;
    if (item.kind === "adjust") {
      return item.processes.map((process) => {
        const resolved = resolveNleProcess(project, process);
        return {
          context: {
            project, composition, track, item, process: resolved,
            parameters: resolved.parameters,
            scope: { kind: "adjust" as const },
          },
          authored: process,
          address: {
            kind: "occurrence" as const, item: item.id, medium: "picture" as const, process: process.id,
          },
        };
      });
    }
    return (item.picture.processes ?? []).map((process) => {
      const resolved = resolveNleProcess(project, process);
      return {
        context: {
          project, composition, track, item, process: resolved,
          parameters: resolved.parameters,
          scope: { kind: "occurrence" as const, medium: "picture" as const },
        },
        authored: process,
        address: {
          kind: "occurrence" as const, item: item.id, medium: "picture" as const, process: process.id,
        },
      };
    });
  }
  if (located.medium === "camera" || located.medium === "rig") return [];
  const { composition, track, item } = located;
  return (item.processes ?? []).map((process) => {
    const resolved = resolveNleProcess(project, process);
    return {
      context: {
        project, composition, track, item, process: resolved,
        parameters: resolved.parameters,
        scope: { kind: "occurrence" as const, medium: "audio" as const },
      },
      authored: process,
      address: {
        kind: "occurrence" as const, item: item.id, medium: "audio" as const, process: process.id,
      },
    };
  });
}

type InspectorFormChrome = { readonly subId?: string; readonly label?: string; readonly collapsed?: true };

type ManagedParameterContext = {
  readonly project: NleProject;
  readonly target: "component" | "operator";
  readonly symbol: PackageSymbol;
  readonly parameterRefs?: readonly string[] | undefined;
  readonly groups: readonly NleParameterGroup[];
  readonly writable: boolean;
  readonly selectedGroups?: Set<string>;
};

function formEntries(
  draft: NleInspectorOperatorDraft | undefined,
): readonly { readonly form: NleInspectorFormDraft; readonly chrome: InspectorFormChrome }[] {
  if (draft === undefined) return [];
  if (!Array.isArray(draft)) return [{ form: draft as NleInspectorFormDraft, chrome: {} }];
  const seen = new Set<string>();
  return draft.map((entry, index) => {
    assert(entry !== null && typeof entry === "object" && !Array.isArray(entry), `NLE Inspector sub-section ${index} must be an object.`);
    assert(typeof entry.id === "string" && entry.id.trim().length > 0 && !seen.has(entry.id),
      `NLE Inspector sub-section ${index} requires a distinct non-empty id.`);
    assert(entry.label === undefined || (typeof entry.label === "string" && entry.label.trim().length > 0),
      `NLE Inspector sub-section ${entry.id} label must be non-empty when present.`);
    assert(entry.collapsed === undefined || (entry.label !== undefined && entry.collapsed === true),
      `NLE Inspector sub-section ${entry.id}.collapsed must be true and requires a label.`);
    seen.add(entry.id);
    const { id: subId, label, collapsed, ...form } = entry;
    return {
      form: form as NleInspectorFormDraft,
      chrome: {
        subId,
        ...(label === undefined ? {} : { label }),
        ...(collapsed === true ? { collapsed: true as const } : {}),
      },
    };
  });
}

type SectionAnimationContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly animations: NleAnimationMap | undefined;
  readonly target?: NleInspectorAnimateTarget;
  readonly clock: DriverClock;
  readonly animatablePaths?: readonly NleAnimatablePathDeclaration[];
};

function resolvePackageFieldDriver(
  field: Omit<NleInspectorFieldDraft, "operation" | "textOperation" | "fontOperation" | "timeOperation" | "timeRangeOperation" | "parameterGroup">,
  chrome: InspectorFormChrome,
  animationEdit: SectionAnimationContext | undefined,
): NleInspectorFieldDriver | undefined {
  const animations = animationEdit?.animations;
  if (animations === undefined || animationEdit === undefined) return undefined;
  const subPrefix = chrome.subId !== undefined ? `${chrome.subId}.` : undefined;
  let property: string | undefined;
  let track: NleAnimatedTrack | undefined;
  let compound: { readonly index: 0 | 1 | 2 } | undefined;

  if (animations[field.id] !== undefined) {
    property = field.id;
    track = animations[field.id];
  } else if (subPrefix !== undefined && animations[`${subPrefix}${field.id}`] !== undefined) {
    property = `${subPrefix}${field.id}`;
    track = animations[property];
  } else {
    const vecMatch = /^(.*)\.([012])$/u.exec(field.id);
    if (vecMatch !== null) {
      const base = vecMatch[1]!;
      const index = Number(vecMatch[2]) as 0 | 1 | 2;
      if (animations[base] !== undefined) {
        property = base;
        track = animations[base];
        compound = { index };
      } else if (subPrefix !== undefined && animations[`${subPrefix}${base}`] !== undefined) {
        property = `${subPrefix}${base}`;
        track = animations[property];
        compound = { index };
      }
    }
  }
  if (property === undefined || track === undefined) return undefined;
  const decl = animationEdit.animatablePaths?.find(candidate => candidate.path === property);
  const display: NleInspectorFieldDisplayTransform | undefined =
    decl?.max === 1 && field.maximum === 100 && field.unit === "%" ? "percent" : undefined;
  return buildFieldDriver(animationEdit.project, animationEdit.composition, animationEdit.target, property, track, animationEdit.clock, {
    ...(compound === undefined ? {} : { compound }),
    ...(display === undefined ? {} : { display }),
  });
}

function sceneSection(
  id: string,
  draft: NleInspectorFormDraft,
  owner: NleInspectorSection["owner"],
  editable: boolean,
  editRate: TemporalRate,
  chrome: InspectorFormChrome = {},
  managed?: ManagedParameterContext,
  assetEdit?: { readonly writable: boolean; readonly assets?: Readonly<Record<string, NleAssetReference>> | undefined },
  pictureInputEdit?: {
    readonly writable: boolean;
    readonly pictureInputs?: NlePictureInputs | undefined;
    readonly declared?: readonly NleInspectorPictureInputDeclaration[] | undefined;
    readonly signals: readonly NleInspectorPictureInputOption[];
    readonly compositions: readonly NleInspectorPictureInputOption[];
  },
  animationEdit?: SectionAnimationContext,
): NleInspectorSection {
  assertForm(draft, `NLE Inspector section ${id}`);
  const selectedGroups = managed?.selectedGroups ?? new Set<string>();
  const projectActions = (actions: NonNullable<NonNullable<NleInspectorFormDraft["collections"]>[number]["actions"]>) =>
    actions.map(({ id, label, icon }) => ({ id, label, enabled: editable, ...(icon === undefined ? {} : { icon }) }));
  const projectField = ({ operation, textOperation, fontOperation, timeOperation, timeRangeOperation, parameterGroup, ...field }: NleInspectorFieldDraft) => {
    if (field.control === "asset-input" && field.assetSlot !== undefined) {
      const boundPath = assetEdit?.assets?.[field.assetSlot]?.path ?? field.value;
      return {
        ...structuredClone(field),
        value: boundPath,
        ...(assetEdit?.writable === true ? { editable: true as const } : {}),
      };
    }
    if (field.control === "picture-input" && field.picturePort !== undefined) {
      const decl = pictureInputEdit?.declared?.find(candidate => candidate.name === field.picturePort);
      const current = projectPictureInputValue(pictureInputEdit?.pictureInputs?.[field.picturePort]);
      return {
        ...structuredClone(field),
        value: current?.target ?? "",
        pictureInput: {
          port: field.picturePort,
          ...(decl?.required === true ? { required: true } : {}),
          defaultFit: decl?.defaultFit ?? "fill",
          current,
          signals: pictureInputEdit?.signals ?? [],
          compositions: pictureInputEdit?.compositions ?? [],
        },
        ...(pictureInputEdit?.writable === true ? { editable: true as const } : {}),
      };
    }
    if (field.control === "font-stack" && field.fontAssetSlot !== undefined) {
      const boundAssets = collectFontSlotPaths(assetEdit?.assets, field.fontAssetSlot);
      const families = [...(field.value as NleInspectorFontValue).families];
      const driver = resolvePackageFieldDriver(field, chrome, animationEdit);
      return {
        ...structuredClone(field),
        value: { assets: boundAssets, families },
        ...(driver === undefined ? {} : { driver }),
        ...(driver === undefined && editable && fontOperation !== undefined && assetEdit?.writable === true ? { editable: true as const } : {}),
      };
    }
    if (parameterGroup === undefined) {
      const driver = resolvePackageFieldDriver(field, chrome, animationEdit);
      return {
        ...structuredClone(field),
        ...(field.timeUnit === "frames" ? { timeEditRate: editRate } : {}),
        ...(driver === undefined ? {} : { driver }),
        ...(driver === undefined && editable && (operation !== undefined || textOperation !== undefined || fontOperation !== undefined
          || timeOperation !== undefined || timeRangeOperation !== undefined) ? { editable: true as const } : {}),
      };
    }
    const group = managed?.groups.find(group => group.id === parameterGroup.id);
    assert(managed !== undefined && group !== undefined && !selectedGroups.has(group.id),
    `NLE Inspector field ${field.id} requires a matching declared parameter group.`);
    selectedGroups.add(group.id);
    const records = parameterRecordOptions(managed.project, managed.symbol, group.id, managed.target);
    const record = records.find(record => managed.parameterRefs?.includes(record.id))?.id ?? null;
    const uses = parameterRecordUseCounts(managed.project);
    const animatedBlocked = animationEdit?.animations !== undefined
      && Object.entries(animationEdit.animations).some(([path, track]) => track !== undefined && isSubtreePath(path, group.id));
    return {
      ...structuredClone(field), value: record ?? "",
      parameterSource: {
        record,
        options: records.map(({ id, name }) => ({ id, name, uses: uses.get(id) ?? 0 })),
        ...(animatedBlocked ? { animatedBlocked: true as const } : {}),
      },
      ...(managed.writable && !animatedBlocked ? { editable: true as const } : {}),
    };
  };
  const curvePlot = draft.curvePlot;
  const colorWheels = draft.colorWheels;
  return {
    id,
    ...(chrome.label === undefined ? {} : { label: chrome.label }),
    ...(chrome.collapsed === true ? { collapsed: true as const } : {}),
    domain: "how",
    owner: structuredClone(owner),
    fields: draft.fields.map(projectField),
    ...(draft.pairs === undefined ? {} : { pairs: structuredClone(draft.pairs) }),
    ...(draft.toggleRows === undefined ? {} : { toggleRows: structuredClone(draft.toggleRows) }),
    ...(draft.groups === undefined ? {} : { groups: structuredClone(draft.groups) }),
    ...(colorWheels === undefined ? {} : { colorWheels: {
      amount: colorWheels.amount, offsetMaximum: colorWheels.offsetMaximum, offsetStep: colorWheels.offsetStep,
      lightnessMaximum: colorWheels.lightnessMaximum, lightnessStep: colorWheels.lightnessStep,
      wheels: structuredClone(colorWheels.wheels),
      ...(colorWheels.operation !== undefined && editable ? { editable: true as const } : {}),
    } }),
    ...(curvePlot === undefined ? {} : { curvePlot: {
      curves: structuredClone(curvePlot.curves),
      ...(curvePlot.display === undefined ? {} : { display: curvePlot.display }),
      minimumSpacing: curvePlot.minimumSpacing,
      maximumPoints: curvePlot.maximumPoints,
      ...(curvePlot.operation !== undefined && editable ? { editable: true as const } : {}),
    } }),
    ...(draft.collections === undefined ? {} : {
      collections: draft.collections.map((collection) => ({
        id: collection.id,
        label: collection.label,
        ...(collection.display === undefined ? {} : { display: collection.display }),
        ...(collection.sample === undefined ? {} : { sample: projectField(collection.sample) }),
        ...(collection.actions === undefined ? {} : { actions: projectActions(collection.actions) }),
        ...(collection.listEdits === undefined ? {} : { listEdits: { editable } }),
        rows: collection.rows.map((row) => ({
          id: row.id,
          ...(row.label === undefined ? {} : { label: row.label }),
          ...(row.swatch === undefined ? {} : { swatch: row.swatch }),
          ...(row.modified === true ? { modified: true as const } : {}),
          fields: row.fields.map(projectField),
          ...(row.timedText === undefined ? {} : { timedText: structuredClone(row.timedText) }),
          ...(row.actions === undefined ? {} : { actions: projectActions(row.actions) }),
        })),
      })),
    }),
  };
}

export function createNleInspectorPresentationHost(
  contributions: readonly NleInspectorPresentationContribution[],
  authoring?: NleAuthoringHost,
  componentDefinitions?: NleComponentDefinitions,
  packageMessage?: NleInspectorPackageMessage,
): NleInspectorPresentationHost {
  const components = new Map<string, NleInspectorComponentPresentation>();
  const operators = new Map<string, NleInspectorOperatorPresentation>();
  const transitions = new Map<string, NleInspectorTransitionPresentation>();
  const reconstructions = new Map<string, NleInspectorReconstructionPresentation>();
  for (const contribution of contributions) {
    assertContribution(contribution);
    for (const entry of contribution.transitions ?? []) {
      const key = packageSymbolKey(entry.operator);
      assert(!transitions.has(key), `NLE Inspector has multiple Transition presentations for ${key}.`);
      transitions.set(key, entry);
    }
    for (const entry of contribution.reconstructions ?? []) {
      const key = packageSymbolKey(entry.operator);
      assert(!reconstructions.has(key), `NLE Inspector has multiple Reconstruction presentations for ${key}.`);
      reconstructions.set(key, entry);
    }
    for (const entry of contribution.components) {
      const key = packageSymbolKey(entry.component);
      assert(!components.has(key), `NLE Inspector has multiple Component presentations for ${key}.`);
      components.set(key, entry);
    }
    for (const entry of contribution.operators) {
      const key = packageSymbolKey(entry.operator);
      assert(!operators.has(key), `NLE Inspector has multiple Operator presentations for ${key}.`);
      operators.set(key, entry);
    }
  }
  const textFor = (symbol: PackageSymbol, locale?: string): NleInspectorText => {
    const fn = (key: string, fallback: string) => packageMessage?.(symbol.package, locale, key, fallback) ?? fallback;
    return locale === undefined ? fn : Object.assign(fn, { locale });
  };
  const titleFor = (symbol: PackageSymbol, presentation: { title: string; titleMessage?: string } | undefined, locale?: string) => {
    if (presentation === undefined || presentation.titleMessage === undefined) return presentation?.title;
    return textFor(symbol, locale)(presentation.titleMessage, presentation.title);
  };

  const packageSections = (
    project: NleProject,
    editing: NleEditingContext,
    itemId: string,
    locale?: string,
  ): readonly ProjectedPackageSection[] => {
    const located = locatedItem(project, editing, itemId);
    const writable = !isLockedTrack(located.composition, editing, located.track.id);
    const sections: ProjectedPackageSection[] = [];
    const pictureSignals = located.medium === "picture"
      ? availablePictureSignals(located.composition, located.hostSignalId)
      : [];
    const pictureCompositions = located.medium === "picture"
      ? availablePictureCompositions(project, located.composition.id)
      : [];
    if (located.medium === "picture" && located.item.kind === "present" && located.item.source === "component") {
      const { composition, track, item } = located;
      const presentation = components.get(packageSymbolKey(item.component));
      const context: NleComponentAuthoringContext = { project, composition, track, item };
      const text = textFor(item.component, locale);
      const resolvedItem = resolveNleComponentItem(project, item);
      const rawDraft = presentation?.project?.({ ...context, item: resolvedItem }, text);
      const missingPictureFields = synthesizeMissingPictureInputFields(
        rawDraft === undefined ? [] : [rawDraft],
        presentation?.pictureInputs,
        item.pictureInputs,
        text,
      );
      const draft: NleInspectorFormDraft | undefined = rawDraft !== undefined
        ? (missingPictureFields.length === 0 ? rawDraft : { ...rawDraft, fields: [...missingPictureFields, ...rawDraft.fields] })
        : (missingPictureFields.length === 0 ? undefined : { fields: missingPictureFields });
      const editable = writable && authoring?.hasComponentParameterAuthoring(item.component) === true;
      if (draft !== undefined) {
        sections.push({
          section: sceneSection("component:parameters", draft, { kind: "package", symbol: item.component }, editable, project.editRate, {}, {
            project, target: "component", symbol: item.component, parameterRefs: item.parameterRefs, writable,
            groups: componentDefinitions?.definition(item.component).parameterGroups ?? [],
          }, { writable, assets: resolvedItem.assets }, {
            writable,
            pictureInputs: item.pictureInputs,
            declared: presentation?.pictureInputs,
            signals: pictureSignals,
            compositions: pictureCompositions,
          }, {
            project,
            composition,
            animations: item.animations,
            target: { kind: "component", item: item.id },
            clock: itemClock(item),
            ...(presentation?.animatablePaths === undefined ? {} : { animatablePaths: presentation.animatablePaths }),
          }),
          draft, context, editable, writable,
          pictureInput: {
            ...(located.hostSignalId === undefined ? {} : { hostSignalId: located.hostSignalId }),
            ...(presentation?.pictureInputs === undefined ? {} : { declared: presentation.pictureInputs }),
          },
        });
      }
    }
    for (const { context, authored, address } of processContexts(project, located)) {
      const symbol = context.process.operator;
      const presentation = operators.get(packageSymbolKey(symbol));
      const text = textFor(symbol, locale);
      const rawEntries = presentation?.project === undefined
        ? []
        : formEntries(presentation.project(context, text));
      const isPictureProcess = located.medium === "picture";
      const pictureProcess = isPictureProcess ? (authored as NlePictureProcess) : undefined;
      const missingPictureFields = isPictureProcess
        ? synthesizeMissingPictureInputFields(
            rawEntries.map(entry => entry.form),
            presentation?.pictureInputs,
            pictureProcess?.pictureInputs,
            text,
          )
        : [];
      const entries = missingPictureFields.length === 0
        ? rawEntries
        : rawEntries.length > 0
          ? [
              { ...rawEntries[0]!, form: { ...rawEntries[0]!.form, fields: [...missingPictureFields, ...rawEntries[0]!.form.fields] } },
              ...rawEntries.slice(1),
            ]
          : [{ form: { fields: missingPictureFields }, chrome: {} }];
      if (entries.length === 0) continue;
      const selectedGroups = new Set<string>();
      const managed: ManagedParameterContext = {
        project, target: "operator", symbol, parameterRefs: authored.parameterRefs, writable,
        groups: authoring?.operatorParameterGroups(symbol) ?? [],
        selectedGroups,
      };
      for (const { form: draft, chrome } of entries) {
        const scope = address.kind === "occurrence"
          ? `${address.medium}:${address.process}`
          : address.kind === "stack"
            ? `stack:${address.stack}:${address.process}`
            : address.kind === "track"
              ? `track:${address.process}`
              : `bus:${address.bus}:${address.process}`;
        const id = `operator:${scope}:${chrome.subId ?? "parameters"}`;
        const procTarget: NleInspectorAnimateTarget | undefined = address.kind === "occurrence"
          ? { kind: "process", item: address.item, medium: address.medium, process: address.process }
          : address.kind === "track"
            ? { kind: "track-process", track: address.track, process: address.process }
            : address.kind === "bus"
              ? { kind: "bus-process", bus: address.bus, process: address.process }
              : undefined;
        const procClock: DriverClock = located.medium === "picture" || located.medium === "audio"
          ? itemProcessClock(located.item, authored)
          : compClock(project, located.composition, authored);
        sections.push({
          section: sceneSection(id, draft, { kind: "package", symbol },
            writable && authoring?.hasOperatorParameterAuthoring(symbol) === true, project.editRate, chrome, managed,
            { writable, assets: context.process.assets },
            isPictureProcess
              ? {
                  writable,
                  pictureInputs: pictureProcess?.pictureInputs,
                  declared: presentation?.pictureInputs,
                  signals: pictureSignals,
                  compositions: pictureCompositions,
                }
              : undefined,
            {
              project,
              composition: located.composition,
              animations: authored.animations,
              ...(procTarget === undefined ? {} : { target: procTarget }),
              clock: procClock,
              ...(presentation?.animatablePaths === undefined ? {} : { animatablePaths: presentation.animatablePaths }),
            }),
          draft,
          context,
          address,
          editable: writable && authoring?.hasOperatorParameterAuthoring(symbol) === true,
          writable,
          ...(isPictureProcess
            ? {
                pictureInput: {
                  ...(located.hostSignalId === undefined ? {} : { hostSignalId: located.hostSignalId }),
                  ...(presentation?.pictureInputs === undefined ? {} : { declared: presentation.pictureInputs }),
                },
              }
            : {}),
        });
      }
    }
    const ids = new Set<string>();
    for (const entry of sections) {
      assert(!ids.has(entry.section.id), `NLE Inspector repeats section ${entry.section.id}.`);
      ids.add(entry.section.id);
    }
    return sections;
  };

  const planPackageEdit = (section: ProjectedPackageSection, operation: unknown) => {
    if (section.plan !== undefined) return section.plan(operation);
    assert(authoring !== undefined && section.context !== undefined, "NLE Inspector package authoring is not installed.");
    if (section.address === undefined) {
      return authoring.planComponentParameterEdit(section.context as NleComponentAuthoringContext, operation);
    }
    return authoring.planProcessParameterEdit(section.context as NleProcessAuthoringContext, section.address, operation);
  };

  const planSectionAssetSlotsPatch = (
    draftProject: NleProject,
    packageSection: ProjectedPackageSection,
    updates: Readonly<Record<string, string | null>>,
  ): NleTransaction => {
    assert(packageSection.writable === true && packageSection.context !== undefined,
      "NLE Inspector asset-input is not editable in this session.");
    if (packageSection.address === undefined) {
      const componentContext = packageSection.context as NleComponentAuthoringContext;
      const freshLoc = indexNleProject(draftProject).item(componentContext.item.id);
      const freshItem = (freshLoc !== undefined && (freshLoc.medium === "picture" || freshLoc.medium === "signal")
        && freshLoc.item.kind === "present" && freshLoc.item.source === "component")
        ? freshLoc.item
        : componentContext.item;
      return planNleHostAssetEdit({
        project: draftProject,
        target: "component",
        symbol: freshItem.component,
        id: freshItem.id,
        localAssets: freshItem.assets,
        parameterRefs: freshItem.parameterRefs,
        updates,
        replaceHostAssets: nextAssets => ({ kind: "picture-item.replace", item: withUpdatedAssets(freshItem, nextAssets) }),
      });
    }
    const processContext = packageSection.context as NleProcessAuthoringContext;
    const address = packageSection.address;
    const freshComposition = findNleComposition(draftProject, processContext.composition.id);
    if (address.kind === "stack") {
      const stack = findNlePictureStack(freshComposition.picture.tracks, address.stack);
      const stackProcesses = stack?.isolate ? stack.processes : undefined;
      const authoredProcess = (stackProcesses?.find(candidate => candidate.id === address.process) ?? processContext.process) as NlePictureProcess;
      return planNleHostAssetEdit({
        project: draftProject,
        target: "operator",
        symbol: authoredProcess.operator,
        id: authoredProcess.id,
        localAssets: authoredProcess.assets,
        parameterRefs: authoredProcess.parameterRefs,
        updates,
        replaceHostAssets: nextAssets => ({
          kind: "picture-stack-process.replace",
          stack: address.stack,
          process: withUpdatedAssets(authoredProcess, nextAssets),
        }),
      });
    }
    if (address.kind === "track") {
      const audioTrack = freshComposition.audio.tracks.find(candidate => candidate.id === address.track);
      const authoredProcess = (audioTrack?.processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NleAudioTrackProcess;
      return planNleHostAssetEdit({
        project: draftProject,
        target: "operator",
        symbol: authoredProcess.operator,
        id: authoredProcess.id,
        localAssets: authoredProcess.assets,
        parameterRefs: authoredProcess.parameterRefs,
        updates,
        replaceHostAssets: nextAssets => ({
          kind: "audio-track-process.replace",
          track: address.track,
          process: withUpdatedAssets(authoredProcess, nextAssets),
        }),
      });
    }
    if (address.kind === "bus") {
      const bus = freshComposition.audio.buses.find(candidate => candidate.id === address.bus);
      assert(bus !== undefined, `Unknown NLE Audio Bus ${address.bus}.`);
      const authoredProcess: NleAudioBusProcess = bus.processes?.find(candidate => candidate.id === address.process) ?? processContext.process;
      return planNleHostAssetEdit({
        project: draftProject,
        target: "operator",
        symbol: authoredProcess.operator,
        id: authoredProcess.id,
        localAssets: authoredProcess.assets,
        parameterRefs: authoredProcess.parameterRefs,
        updates,
        replaceHostAssets: nextAssets => ({
          kind: "audio-bus.replace",
          composition: address.composition,
          bus: {
            ...structuredClone(bus),
            processes: (bus.processes ?? []).map(candidate =>
              candidate.id === address.process ? withUpdatedAssets(authoredProcess, nextAssets) : structuredClone(candidate)),
          },
        }),
      });
    }
    if (address.medium === "picture") {
      const freshLoc = indexNleProject(draftProject).item(address.item);
      const pictureItem = freshLoc !== undefined && (freshLoc.medium === "picture" || freshLoc.medium === "signal")
        ? freshLoc.item as NlePictureItem
        : processContext.item as NlePictureItem | undefined;
      const processes = pictureItem?.kind === "adjust" ? pictureItem.processes : pictureItem?.picture.processes;
      const authoredProcess = (processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NlePictureProcess;
      return planNleHostAssetEdit({
        project: draftProject,
        target: "operator",
        symbol: authoredProcess.operator,
        id: authoredProcess.id,
        localAssets: authoredProcess.assets,
        parameterRefs: authoredProcess.parameterRefs,
        updates,
        replaceHostAssets: nextAssets => ({
          kind: "picture-process.replace",
          item: address.item,
          process: withUpdatedAssets(authoredProcess, nextAssets),
        }),
      });
    }
    const freshLoc = indexNleProject(draftProject).item(address.item);
    const audioItem = freshLoc !== undefined && freshLoc.medium === "audio"
      ? freshLoc.item
      : processContext.item as NleAudioItem | undefined;
    const authoredProcess = (audioItem?.processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NleAudioItemProcess;
    return planNleHostAssetEdit({
      project: draftProject,
      target: "operator",
      symbol: authoredProcess.operator,
      id: authoredProcess.id,
      localAssets: authoredProcess.assets,
      parameterRefs: authoredProcess.parameterRefs,
      updates,
      replaceHostAssets: nextAssets => ({
        kind: "audio-item-process.replace",
        item: address.item,
        process: withUpdatedAssets(authoredProcess, nextAssets),
      }),
    });
  };

  const resolvedSectionAssets = (draftProject: NleProject, packageSection: ProjectedPackageSection): Readonly<Record<string, NleAssetReference>> | undefined => {
    if (packageSection.context === undefined) return undefined;
    if (packageSection.address === undefined) {
      const componentContext = packageSection.context as NleComponentAuthoringContext;
      const freshLoc = indexNleProject(draftProject).item(componentContext.item.id);
      const freshItem = (freshLoc !== undefined && (freshLoc.medium === "picture" || freshLoc.medium === "signal")
        && freshLoc.item.kind === "present" && freshLoc.item.source === "component")
        ? freshLoc.item
        : componentContext.item;
      return resolveNleComponentItem(draftProject, freshItem).assets;
    }
    const processContext = packageSection.context as NleProcessAuthoringContext;
    const address = packageSection.address;
    const freshComposition = findNleComposition(draftProject, processContext.composition.id);
    if (address.kind === "stack") {
      const stack = findNlePictureStack(freshComposition.picture.tracks, address.stack);
      const proc = stack?.isolate ? stack.processes?.find(c => c.id === address.process) : undefined;
      return resolveNleProcess(draftProject, proc ?? processContext.process).assets;
    }
    if (address.kind === "track") {
      const track = freshComposition.audio.tracks.find(c => c.id === address.track);
      const proc = track?.processes?.find(c => c.id === address.process);
      return resolveNleProcess(draftProject, proc ?? processContext.process).assets;
    }
    if (address.kind === "bus") {
      const bus = freshComposition.audio.buses.find(c => c.id === address.bus);
      const proc = bus?.processes?.find(c => c.id === address.process);
      return resolveNleProcess(draftProject, proc ?? processContext.process).assets;
    }
    if (address.medium === "picture") {
      const freshLoc = indexNleProject(draftProject).item(address.item);
      const pictureItem = freshLoc !== undefined && (freshLoc.medium === "picture" || freshLoc.medium === "signal")
        ? freshLoc.item as NlePictureItem
        : undefined;
      const procs = pictureItem?.kind === "adjust" ? pictureItem.processes : pictureItem?.picture.processes;
      const proc = procs?.find(c => c.id === address.process);
      return resolveNleProcess(draftProject, proc ?? processContext.process).assets;
    }
    const freshLoc = indexNleProject(draftProject).item(address.item);
    const audioItem = freshLoc !== undefined && freshLoc.medium === "audio" ? freshLoc.item : undefined;
    const proc = audioItem?.processes?.find(c => c.id === address.process);
    return resolveNleProcess(draftProject, proc ?? processContext.process).assets;
  };

  const planSectionAssetSlotEdit = (
    packageSection: ProjectedPackageSection,
    slot: string,
    value: unknown,
  ): NleTransaction => {
    assert(packageSection.writable === true && packageSection.context !== undefined,
      `NLE Inspector asset-input ${slot} is not editable in this session.`);
    const normalized = normalizeAssetSlotEditValue(slot, value);
    return planSectionAssetSlotsPatch(packageSection.context.project, packageSection, { [slot]: normalized });
  };

  const planSectionParameterSourceEdit = (
    packageSection: ProjectedPackageSection,
    group: NleParameterGroup,
    value: unknown,
  ): NleTransaction => {
    assert(packageSection.writable === true && packageSection.context !== undefined,
      `NLE Inspector parameter group ${group.id} is not editable in this session.`);
    assertParameterSourceEdit(value);
    if (packageSection.address === undefined) {
      const componentContext = packageSection.context as NleComponentAuthoringContext;
      return planNleParameterSource(componentContext.project, componentContext.item, group, value);
    }
    const processContext = packageSection.context as NleProcessAuthoringContext;
    const address = packageSection.address;
    if (address.kind === "stack") {
      const stackProcesses = processContext.stack?.isolate ? processContext.stack.processes : undefined;
      const authoredProcess = (stackProcesses?.find(candidate => candidate.id === address.process) ?? processContext.process) as NlePictureProcess;
      return planNleOperatorParameterSource(processContext.project, authoredProcess, group, value, next => ({
        kind: "picture-stack-process.replace",
        stack: address.stack,
        process: withParameterSource(authoredProcess, next),
      }));
    }
    if (address.kind === "track") {
      const audioTrack = processContext.track as NleAudioTrack | undefined;
      const authoredProcess = (audioTrack?.processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NleAudioTrackProcess;
      return planNleOperatorParameterSource(processContext.project, authoredProcess, group, value, next => ({
        kind: "audio-track-process.replace",
        track: address.track,
        process: withParameterSource(authoredProcess, next),
      }));
    }
    if (address.kind === "bus") {
      const bus = processContext.bus ?? processContext.composition.audio.buses.find(candidate => candidate.id === address.bus);
      assert(bus !== undefined, `Unknown NLE Audio Bus ${address.bus}.`);
      const authoredProcess: NleAudioBusProcess = bus.processes?.find(candidate => candidate.id === address.process) ?? processContext.process;
      return planNleOperatorParameterSource(processContext.project, authoredProcess, group, value, next => ({
        kind: "audio-bus.replace",
        composition: address.composition,
        bus: {
          ...structuredClone(bus),
          processes: (bus.processes ?? []).map(candidate =>
            candidate.id === address.process ? withParameterSource(authoredProcess, next) : structuredClone(candidate)),
        },
      }));
    }
    if (address.medium === "picture") {
      const pictureItem = processContext.item as NlePictureItem | undefined;
      const processes = pictureItem?.kind === "adjust" ? pictureItem.processes : pictureItem?.picture.processes;
      const authoredProcess = (processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NlePictureProcess;
      return planNleOperatorParameterSource(processContext.project, authoredProcess, group, value, next => ({
        kind: "picture-process.replace",
        item: address.item,
        process: withParameterSource(authoredProcess, next),
      }));
    }
    const audioItem = processContext.item as NleAudioItem | undefined;
    const authoredProcess = (audioItem?.processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NleAudioItemProcess;
    return planNleOperatorParameterSource(processContext.project, authoredProcess, group, value, next => ({
      kind: "audio-item-process.replace",
      item: address.item,
      process: withParameterSource(authoredProcess, next),
    }));
  };

  const planSectionPictureInputEdit = (
    packageSection: ProjectedPackageSection,
    port: string,
    value: unknown,
  ): NleTransaction => {
    assert(packageSection.writable === true && packageSection.context !== undefined,
      `NLE Inspector picture-input ${port} is not editable in this session.`);
    assertPictureInputEdit(value, `NLE Inspector picture-input ${port}`);
    const defaultFit = packageSection.pictureInput?.declared?.find(candidate => candidate.name === port)?.defaultFit ?? "fill";
    const hostSignalId = packageSection.pictureInput?.hostSignalId;
    if (packageSection.address === undefined) {
      const componentContext = packageSection.context as NleComponentAuthoringContext;
      const current = componentContext.item.pictureInputs?.[port];
      const nextValue = applyPictureInputEdit(
        componentContext.project,
        componentContext.composition,
        current,
        value,
        componentContext.item.duration,
        defaultFit,
        `NLE Inspector picture-input ${port}`,
        hostSignalId,
      );
      const nextInputs: Record<string, NlePictureInput> = { ...(componentContext.item.pictureInputs ?? {}) };
      if (nextValue === undefined) delete nextInputs[port];
      else nextInputs[port] = nextValue;
      return {
        commands: [{
          kind: "picture-item.replace",
          item: withUpdatedPictureInputs(componentContext.item, Object.keys(nextInputs).length > 0 ? nextInputs : undefined),
        }],
      };
    }
    const processContext = packageSection.context as NleProcessAuthoringContext;
    const address = packageSection.address;
    if (address.kind === "stack") {
      const stackProcesses = processContext.stack?.isolate ? processContext.stack.processes : undefined;
      const authoredProcess = (stackProcesses?.find(candidate => candidate.id === address.process) ?? processContext.process) as NlePictureProcess;
      const nextValue = applyPictureInputEdit(
        processContext.project,
        processContext.composition,
        authoredProcess.pictureInputs?.[port],
        value,
        compositionScopeDuration(processContext.project, processContext.composition, authoredProcess),
        defaultFit,
        `NLE Inspector picture-input ${port}`,
      );
      const nextInputs: Record<string, NlePictureInput> = { ...(authoredProcess.pictureInputs ?? {}) };
      if (nextValue === undefined) delete nextInputs[port];
      else nextInputs[port] = nextValue;
      return {
        commands: [{
          kind: "picture-stack-process.replace",
          stack: address.stack,
          process: withUpdatedPictureInputs(authoredProcess, Object.keys(nextInputs).length > 0 ? nextInputs : undefined),
        }],
      };
    }
    assert(address.kind === "occurrence" && address.medium === "picture",
      `NLE Inspector picture-input ${port} belongs only to Picture Processes.`);
    const pictureItem = processContext.item as NlePictureItem | undefined;
    assert(pictureItem !== undefined, `NLE Inspector picture-input ${port} requires a Picture Item.`);
    const processes = pictureItem.kind === "adjust" ? pictureItem.processes : pictureItem.picture.processes;
    const authoredProcess = (processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NlePictureProcess;
    const nextValue = applyPictureInputEdit(
      processContext.project,
      processContext.composition,
      authoredProcess.pictureInputs?.[port],
      value,
      processScopeDuration(pictureItem, authoredProcess),
      defaultFit,
      `NLE Inspector picture-input ${port}`,
      hostSignalId,
    );
    const nextInputs: Record<string, NlePictureInput> = { ...(authoredProcess.pictureInputs ?? {}) };
    if (nextValue === undefined) delete nextInputs[port];
    else nextInputs[port] = nextValue;
    return {
      commands: [{
        kind: "picture-process.replace",
        item: address.item,
        process: withUpdatedPictureInputs(authoredProcess, Object.keys(nextInputs).length > 0 ? nextInputs : undefined),
      }],
    };
  };

  const planSectionFieldEdit = (
    packageSection: ProjectedPackageSection,
    sectionId: string,
    fieldId: string,
    value: NleInspectorEditValue,
  ): NleTransaction => {
    const sample = packageSection.draft.collections?.find((collection) => collection.sample?.id === fieldId)?.sample;
    const field = sample ?? packageSection.draft.fields.find((candidate) => candidate.id === fieldId)
      ?? packageSection.draft.collections?.flatMap((collection) => collection.rows)
        .flatMap((row) => row.fields).find((candidate) => candidate.id === fieldId);
    assert(field !== undefined, `NLE Inspector field ${sectionId}.${fieldId} is unknown.`);
    const projectedField = packageSection.section.fields.find((candidate) => candidate.id === fieldId)
      ?? packageSection.section.collections?.flatMap((collection) => collection.rows)
        .flatMap((row) => row.fields).find((candidate) => candidate.id === fieldId);
    assert(projectedField?.driver === undefined,
      `NLE Inspector field ${sectionId}.${fieldId} is driven by animation; remove its animation before editing.`);
    if (field.control === "managed-parameter") {
      assert(field.parameterGroup !== undefined, `NLE Inspector field ${sectionId}.${fieldId} has no parameter group.`);
      return planSectionParameterSourceEdit(packageSection, field.parameterGroup, value);
    }
    if (field.control === "asset-input" && field.assetSlot !== undefined) {
      return planSectionAssetSlotEdit(packageSection, field.assetSlot, value);
    }
    if (field.control === "picture-input" && field.picturePort !== undefined) {
      return planSectionPictureInputEdit(packageSection, field.picturePort, value);
    }
    assert(packageSection.editable, `NLE Inspector section ${sectionId} is not editable in this session.`);
    if (field.control === "exact-time" || field.control === "exact-time-range") {
      return planPackageEdit(packageSection, timeFieldOperation(field, value));
    }
    if (field.control === "font-stack") {
      assert(field.fontOperation !== undefined && field.fontAssetSlot !== undefined && packageSection.context !== undefined,
        `NLE Inspector field ${sectionId}.${fieldId} requires an editable font stack.`);
      assertFontStack(value);
      const paramTx = planPackageEdit(packageSection, field.fontOperation(value.families));
      const baseSlot = field.fontAssetSlot;
      return combineAtomicTransactions(packageSection.context.project, paramTx, draft => {
        const updates = fontSlotAssetUpdates(resolvedSectionAssets(draft, packageSection), baseSlot, value.assets);
        return planSectionAssetSlotsPatch(draft, packageSection, updates);
      });
    }
    if (field.control === "multiline") {
      assert(field.textOperation !== undefined && value !== null && typeof value === "object" && "before" in value,
        `NLE Inspector field ${sectionId}.${fieldId} requires editable text replacements.`);
      validateTextEdit(field, value);
      return planPackageEdit(packageSection, field.textOperation(value));
    }
    assert(field.operation !== undefined && typeof value !== "object",
      `NLE Inspector field ${sectionId}.${fieldId} requires an editable scalar value.`);
    validateEdit(field, value);
    if (sample !== undefined) {
      assert(typeof value === "string" && /^#[\da-f]{6}$/iu.test(value),
        `NLE Inspector field ${field.id} requires an sRGB hex color.`);
    }
    return planPackageEdit(packageSection, field.operation(value));
  };

  const isAudioBusEdgeAcyclic = (
    buses: readonly NleAudioBus[],
    add: { readonly consumer: string; readonly producer: string },
    exclude?: { readonly kind: "output"; readonly bus: string }
      | { readonly kind: "send"; readonly bus: string; readonly to: string }
      | { readonly kind: "busInput"; readonly bus: string; readonly process: string; readonly port: string },
  ): boolean => {
    if (add.consumer === add.producer) return false;
    const deps = new Map<string, Set<string>>();
    const link = (consumer: string, producer: string) => {
      let set = deps.get(consumer);
      if (set === undefined) {
        set = new Set();
        deps.set(consumer, set);
      }
      set.add(producer);
    };
    for (const bus of buses) {
      if (bus.id !== defaultNleAudioBusId && !(exclude?.kind === "output" && exclude.bus === bus.id)) {
        link(bus.output ?? defaultNleAudioBusId, bus.id);
      }
      for (const send of bus.sends ?? []) {
        if (exclude?.kind === "send" && exclude.bus === bus.id && exclude.to === send.to) continue;
        link(send.to, bus.id);
      }
      for (const process of bus.processes ?? []) {
        for (const [port, source] of Object.entries(process.busInputs ?? {})) {
          if (exclude?.kind === "busInput" && exclude.bus === bus.id && exclude.process === process.id && exclude.port === port) continue;
          link(bus.id, source);
        }
      }
    }
    const visited = new Set<string>();
    const stack = [add.producer];
    while (stack.length > 0) {
      const current = stack.pop()!;
      if (current === add.consumer) return false;
      if (visited.has(current)) continue;
      visited.add(current);
      for (const next of deps.get(current) ?? []) stack.push(next);
    }
    return true;
  };

  const projectAudioProcessSections = (
    project: NleProject,
    context: NleProcessAuthoringContext,
    authored: NleProcess,
    address: NleProcessAddress,
    writable: boolean,
    locale?: string,
  ): readonly ProjectedPackageSection[] => {
    const symbol = context.process.operator;
    const presentation = operators.get(packageSymbolKey(symbol));
    if (presentation?.project === undefined) return [];
    const editable = writable && authoring?.hasOperatorParameterAuthoring(symbol) === true;
    const scope = address.kind === "track" ? `track:${address.process}`
      : address.kind === "bus" ? `bus:${address.bus}:${address.process}` : address.kind;
    const selectedGroups = new Set<string>();
    const managed: ManagedParameterContext = {
      project, target: "operator", symbol, parameterRefs: authored.parameterRefs, writable,
      groups: authoring?.operatorParameterGroups(symbol) ?? [],
      selectedGroups,
    };
    const animTarget: NleInspectorAnimateTarget | undefined = address.kind === "track"
      ? { kind: "track-process", track: address.track, process: address.process }
      : address.kind === "bus"
        ? { kind: "bus-process", bus: address.bus, process: address.process }
        : undefined;
    const animClock = compClock(project, context.composition, authored);
    return formEntries(presentation.project(context, textFor(symbol, locale))).map(({ form: draft, chrome }) => ({
      section: sceneSection(`operator:${scope}:${chrome.subId ?? "parameters"}`, draft, { kind: "package", symbol }, editable, project.editRate, chrome,
        managed, { writable, assets: context.process.assets }, undefined, {
          project,
          composition: context.composition,
          animations: authored.animations,
          ...(animTarget === undefined ? {} : { target: animTarget }),
          clock: animClock,
          ...(presentation.animatablePaths === undefined ? {} : { animatablePaths: presentation.animatablePaths }),
        }),
      draft, context, address, editable, writable,
    }));
  };

  const projectStackProcessSections = (
    project: NleProject,
    composition: NleComposition,
    stack: NleIsolatedPictureStack,
    authored: NlePictureProcess,
    writable: boolean,
    locale?: string,
  ): readonly ProjectedPackageSection[] => {
    const resolved = resolveNleProcess(project, authored);
    const context: NleProcessAuthoringContext = {
      project,
      composition,
      stack,
      process: resolved,
      parameters: resolved.parameters,
      scope: { kind: "stack" },
    };
    const address: NleProcessAddress = { kind: "stack", stack: stack.id, process: authored.id };
    const symbol = authored.operator;
    const presentation = operators.get(packageSymbolKey(symbol));
    const text = textFor(symbol, locale);
    const rawEntries = presentation?.project === undefined
      ? []
      : formEntries(presentation.project(context, text));
    const missingPictureFields = synthesizeMissingPictureInputFields(
      rawEntries.map(entry => entry.form),
      presentation?.pictureInputs,
      authored.pictureInputs,
      text,
    );
    const entries = missingPictureFields.length === 0
      ? rawEntries
      : rawEntries.length > 0
        ? [
            { ...rawEntries[0]!, form: { ...rawEntries[0]!.form, fields: [...missingPictureFields, ...rawEntries[0]!.form.fields] } },
            ...rawEntries.slice(1),
          ]
        : [{ form: { fields: missingPictureFields }, chrome: {} }];
    if (entries.length === 0) return [];
    const editable = writable && authoring?.hasOperatorParameterAuthoring(symbol) === true;
    const pictureSignals = availablePictureSignals(composition);
    const pictureCompositions = availablePictureCompositions(project, composition.id);
    const selectedGroups = new Set<string>();
    const managed: ManagedParameterContext = {
      project, target: "operator", symbol, parameterRefs: authored.parameterRefs, writable,
      groups: authoring?.operatorParameterGroups(symbol) ?? [],
      selectedGroups,
    };
    return entries.map(({ form: draft, chrome }) => ({
      section: sceneSection(
        `operator:stack:${stack.id}:${authored.id}:${chrome.subId ?? "parameters"}`,
        draft,
        { kind: "package", symbol },
        editable,
        project.editRate,
        chrome,
        managed,
        { writable, assets: resolved.assets },
        {
          writable,
          pictureInputs: authored.pictureInputs,
          declared: presentation?.pictureInputs,
          signals: pictureSignals,
          compositions: pictureCompositions,
        },
        {
          project,
          composition,
          animations: authored.animations,
          target: { kind: "stack-process", stack: stack.id, process: authored.id },
          clock: compClock(project, composition, authored),
          ...(presentation?.animatablePaths === undefined ? {} : { animatablePaths: presentation.animatablePaths }),
        },
      ),
      draft,
      context,
      address,
      editable,
      writable,
      pictureInput: {
        ...(presentation?.pictureInputs === undefined ? {} : { declared: presentation.pictureInputs }),
      },
    }));
  };

  const transitionSections = (project: NleProject, editing: NleEditingContext, id: string, locale?: string) => {
    const composition = findNleComposition(project, editing.activeComposition);
    const transition = composition.picture.transitions.find(value => value.id === id);
    assert(transition !== undefined, `NLE Transition ${id} is not in active Composition ${composition.id}.`);
    const outgoingLoc = locatedItem(project, editing, transition.outgoing);
    const incomingLoc = locatedItem(project, editing, transition.incoming);
    assert(outgoingLoc.medium === "picture" && incomingLoc.medium === "picture", `NLE Transition ${id} requires Picture Items.`);
    const { track, item: outgoing } = outgoingLoc;
    const { item: incoming } = incomingLoc;
    const editable = !isLockedTrack(composition, editing, track.id);
    const resolved = resolveNleTransition(project, transition);
    const context: NleTransitionAuthoringContext = { project, composition, track, transition: resolved };
    const presentation = transitions.get(packageSymbolKey(transition.operator));
    const text = textFor(transition.operator, locale);
    const rawDraft = presentation?.project?.(context, text);
    const missingPictureFields = synthesizeMissingPictureInputFields(
      rawDraft === undefined ? [] : [rawDraft],
      presentation?.pictureInputs,
      transition.pictureInputs,
      text,
    );
    const draft = rawDraft !== undefined
      ? (missingPictureFields.length === 0 ? rawDraft : { ...rawDraft, fields: [...missingPictureFields, ...rawDraft.fields] })
      : (missingPictureFields.length === 0 ? undefined : { fields: missingPictureFields });
    const writeParameters = editable && authoring?.hasTransitionParameterAuthoring(transition.operator) === true;
    const managed: ManagedParameterContext = {
      project, target: "operator", symbol: transition.operator, parameterRefs: transition.parameterRefs, writable: editable,
      groups: authoring?.transitionParameterGroups(transition.operator) ?? [],
    };
    const pictureSignals = availablePictureSignals(composition, incomingLoc.hostSignalId);
    const pictureCompositions = availablePictureCompositions(project, composition.id);
    const transWin = nleTransitionWindow(incoming.start, transition.duration);
    const transClock: DriverClock = {
      clock: "item",
      startSeconds: exactSeconds(transWin.start),
      durationSeconds: exactSeconds(transition.duration),
    };
    const sections = draft === undefined ? []
      : [sceneSection("parameters", draft, { kind: "package", symbol: transition.operator }, writeParameters, project.editRate,
        {}, managed, { writable: editable, assets: resolved.assets }, {
          writable: editable,
          pictureInputs: transition.pictureInputs,
          declared: presentation?.pictureInputs,
          signals: pictureSignals,
          compositions: pictureCompositions,
        }, {
          project,
          composition,
          animations: transition.animations,
          target: { kind: "transition", transition: transition.id },
          clock: transClock,
          ...(presentation?.animatablePaths === undefined ? {} : { animatablePaths: presentation.animatablePaths }),
        })];
    const durationFrames = frames(transition.duration, project);
    const maximumDurationFrames = frames(nleTransitionMaximumDuration(composition, outgoing, incoming), project);
    return {
      context, authoredTransition: transition, presentation, hostSignalId: incomingLoc.hostSignalId,
      editable, sections, draft, writeParameters, durationFrames, maximumDurationFrames,
    };
  };

  const resolveEditableHostSection = (
    project: NleProject,
    editing: NleEditingContext,
    target: NleInspectorTarget,
    sectionId: string,
  ): ProjectedPackageSection | undefined => {
    assert(target !== null && typeof target === "object" && !Array.isArray(target), "NLE Inspector target is invalid.");
    switch (target.kind) {
      case "item": {
        const { composition, track } = locatedItem(project, editing, target.item);
        assert(!isLockedTrack(composition, editing, track.id),
          `NLE Track ${track.id} in Composition ${composition.id} is locked.`);
        return packageSections(project, editing, target.item).find(entry => entry.section.id === sectionId);
      }
      case "transition": {
        const { context, sections, draft, writeParameters } = transitionSections(project, editing, target.transition);
        const section = sections.find(entry => entry.id === sectionId);
        if (section === undefined || draft === undefined) return undefined;
        return {
          section,
          draft,
          editable: writeParameters && authoring !== undefined,
          writable: writeParameters,
          plan: operation => authoring!.planTransitionParameterEdit(context, operation),
        };
      }
      case "track": {
        const composition = findNleComposition(project, editing.activeComposition);
        const audioTrack = composition.audio.tracks.find(candidate => candidate.id === target.track);
        if (audioTrack !== undefined) {
          assert(!isLockedTrack(composition, editing, audioTrack.id),
            `NLE Track ${audioTrack.id} in Composition ${composition.id} is locked.`);
          const process = audioTrack.processes?.find(candidate => candidate.id === target.process);
          assert(process !== undefined, `Unknown NLE Track Process ${target.process} on Track ${audioTrack.id}.`);
          const resolved = resolveNleProcess(project, process);
          const context: NleProcessAuthoringContext = {
            project, composition, track: audioTrack, process: resolved, parameters: resolved.parameters, scope: { kind: "track" },
          };
          const address: NleProcessAddress = { kind: "track", track: audioTrack.id, process: process.id };
          return projectAudioProcessSections(project, context, process, address, true)
            .find(entry => entry.section.id === sectionId);
        }
        const stack = findNlePictureStack(composition.picture.tracks, target.track);
        if (stack !== undefined) {
          assert(!isLockedTrack(composition, editing, stack.id),
            `NLE Picture Stack ${stack.id} in Composition ${composition.id} is locked.`);
          assert(stack.isolate, `Non-isolated NLE Picture Stack ${stack.id} does not support process edits.`);
          const process = stack.processes?.find(candidate => candidate.id === target.process);
          assert(process !== undefined, `Unknown NLE Stack Process ${target.process} on Stack ${stack.id}.`);
          return projectStackProcessSections(project, composition, stack, process, true)
            .find(entry => entry.section.id === sectionId);
        }
        throw new Error(`NLE Track or Container ${target.track} does not support Inspector edits in Composition ${composition.id}.`);
      }
      case "bus": {
        const composition = findNleComposition(project, editing.activeComposition);
        const bus = composition.audio.buses.find(candidate => candidate.id === target.bus);
        assert(bus !== undefined, `Unknown NLE Audio Bus ${target.bus} in Composition ${composition.id}.`);
        const process = bus.processes?.find(candidate => candidate.id === target.process);
        assert(process !== undefined, `Unknown NLE Bus Process ${target.process} on Audio Bus ${bus.id}.`);
        const resolved = resolveNleProcess(project, process);
        const context: NleProcessAuthoringContext = {
          project, composition, bus, process: resolved, parameters: resolved.parameters, scope: { kind: "bus" },
        };
        const address: NleProcessAddress = { kind: "bus", composition: composition.id, bus: bus.id, process: process.id };
        return projectAudioProcessSections(project, context, process, address, true)
          .find(entry => entry.section.id === sectionId);
      }
      default: {
        const unreachable: never = target;
        throw new Error(`Unknown NLE Inspector target kind: ${String((unreachable as { kind?: unknown }).kind)}.`);
      }
    }
  };

  const transitionTitle = (transition: NlePictureTransition, locale?: string): string =>
    titleFor(transition.operator, transitions.get(packageSymbolKey(transition.operator)), locale) ?? transition.operator.symbol;

  return {
    itemTitle(item, locale) {
      if (item.kind === "adjust") {
        const first = item.processes[0];
        return first === undefined ? undefined : titleFor(first.operator, operators.get(packageSymbolKey(first.operator)), locale);
      }
      if (item.kind === "present" && item.source === "component") {
        return titleFor(item.component, components.get(packageSymbolKey(item.component)), locale);
      }
    },
    transitionTitle,
    transitionScene(project, editing, id, locale) {
      const { context: { composition, track, transition }, editable, sections, durationFrames, maximumDurationFrames } = transitionSections(project, editing, id, locale);
      const title = transitionTitle(transition, locale);
      return {
        id, enabled: transition.enabled !== false,
        title, track: track.id, editable, sections, durationFrames, maximumDurationFrames, operator: transition.operator,
        outgoing: transition.outgoing, incoming: transition.incoming,
        ...compositionValues(composition),
      };
    },
    planTransitionEdit(project, editing, id, section, field, value) {
      const { context, authoredTransition, presentation, hostSignalId, editable, sections, draft, writeParameters } = transitionSections(project, editing, id);
      const sample = section === "parameters"
        ? draft?.collections?.find(collection => collection.sample?.id === field)?.sample
        : undefined;
      const selected = section === "parameters"
        ? (sample ?? draft?.fields.find(candidate => candidate.id === field)
          ?? draft?.collections?.flatMap(collection => collection.rows)
            .flatMap(row => row.fields).find(candidate => candidate.id === field))
        : undefined;
      const projectedSection = sections.find(entry => entry.id === section);
      const projectedField = projectedSection?.fields.find(candidate => candidate.id === field)
        ?? projectedSection?.collections?.flatMap(collection => collection.rows)
          .flatMap(row => row.fields).find(candidate => candidate.id === field);
      assert(projectedField?.driver === undefined,
        `NLE Transition field ${section}.${field} is driven by animation; remove its animation before editing.`);
      if (selected?.control === "managed-parameter") {
        assert(editable && selected.parameterGroup !== undefined, `NLE Transition ${id} has no editable parameter selector for ${field}.`);
        assertParameterSourceEdit(value);
        return planNleOperatorParameterSource(project, authoredTransition, selected.parameterGroup, value, next => ({
          kind: "picture-transition.replace",
          transition: withParameterSource(authoredTransition, next),
        }));
      }
      if (selected?.control === "asset-input" && selected.assetSlot !== undefined) {
        assert(editable, `NLE Transition ${id} is not editable in this session.`);
        const normalized = normalizeAssetSlotEditValue(selected.assetSlot, value);
        return planNleHostAssetEdit({
          project,
          target: "operator",
          symbol: authoredTransition.operator,
          id: authoredTransition.id,
          localAssets: authoredTransition.assets,
          parameterRefs: authoredTransition.parameterRefs,
          updates: { [selected.assetSlot]: normalized },
          replaceHostAssets: nextAssets => ({ kind: "picture-transition.replace", transition: withUpdatedAssets(authoredTransition, nextAssets) }),
        });
      }
      if (selected?.control === "picture-input" && selected.picturePort !== undefined) {
        assert(editable, `NLE Transition ${id} is not editable in this session.`);
        const port = selected.picturePort;
        assert(port !== "signal" && port !== "outgoing" && port !== "incoming",
          `NLE Transition ${id} cannot bind reserved picture-input port "${port}".`);
        assertPictureInputEdit(value, `NLE Transition ${id} picture-input ${port}`);
        const defaultFit = presentation?.pictureInputs?.find(candidate => candidate.name === port)?.defaultFit ?? "fill";
        const nextValue = applyPictureInputEdit(
          project,
          context.composition,
          authoredTransition.pictureInputs?.[port],
          value,
          authoredTransition.duration,
          defaultFit,
          `NLE Transition ${id} picture-input ${port}`,
          hostSignalId,
        );
        const nextInputs: Record<string, NlePictureInput> = { ...(authoredTransition.pictureInputs ?? {}) };
        if (nextValue === undefined) delete nextInputs[port];
        else nextInputs[port] = nextValue;
        return {
          commands: [{
            kind: "picture-transition.replace",
            transition: withUpdatedPictureInputs(authoredTransition, Object.keys(nextInputs).length > 0 ? nextInputs : undefined),
          }],
        };
      }
      assert(writeParameters && authoring !== undefined, `NLE Transition ${id} parameters are not editable in this session.`);
      if (selected?.control === "exact-time" || selected?.control === "exact-time-range") {
        return authoring.planTransitionParameterEdit(context, timeFieldOperation(selected, value));
      }
      if (selected?.control === "font-stack") {
        assert(selected.fontOperation !== undefined && selected.fontAssetSlot !== undefined,
          `NLE Transition field ${section}.${field} requires an editable font stack.`);
        assertFontStack(value);
        const paramTx = authoring.planTransitionParameterEdit(context, selected.fontOperation(value.families));
        const baseSlot = selected.fontAssetSlot;
        return combineAtomicTransactions(project, paramTx, draft => {
          const freshComp = findNleComposition(draft, context.composition.id);
          const freshTransition = freshComp.picture.transitions.find(candidate => candidate.id === authoredTransition.id) ?? authoredTransition;
          const resolvedFresh = resolveNleTransition(draft, freshTransition);
          const updates = fontSlotAssetUpdates(resolvedFresh.assets, baseSlot, value.assets);
          return planNleHostAssetEdit({
            project: draft,
            target: "operator",
            symbol: freshTransition.operator,
            id: freshTransition.id,
            localAssets: freshTransition.assets,
            parameterRefs: freshTransition.parameterRefs,
            updates,
            replaceHostAssets: nextAssets => ({ kind: "picture-transition.replace", transition: withUpdatedAssets(freshTransition, nextAssets) }),
          });
        });
      }
      if (selected?.control === "multiline") {
        assert(selected.textOperation !== undefined && value !== null && typeof value === "object" && "before" in value,
          `NLE Transition field ${section}.${field} requires editable text replacements.`);
        validateTextEdit(selected, value);
        return authoring.planTransitionParameterEdit(context, selected.textOperation(value));
      }
      assert(selected?.operation !== undefined, `NLE Transition field ${section}.${field} is read-only.`);
      assert(typeof value !== "object", `NLE Transition field ${section}.${field} requires a scalar value.`);
      validateEdit(selected, value);
      if (sample !== undefined) {
        assert(typeof value === "string" && /^#[\da-f]{6}$/iu.test(value),
          `NLE Transition field ${selected.id} requires an sRGB hex color.`);
      }
      return authoring.planTransitionParameterEdit(context, selected.operation(value));
    },
    trackScene(project, editing, trackId, locale) {
      const composition = findNleComposition(project, editing.activeComposition);
      const audioTrack = composition.audio.tracks.find(candidate => candidate.id === trackId);
      if (audioTrack !== undefined) {
        const writable = !isLockedTrack(composition, editing, audioTrack.id);
        const processes = (audioTrack.processes ?? []).map((process): NleInspectorProcess => {
          const resolved = resolveNleProcess(project, process);
          const context: NleProcessAuthoringContext = {
            project, composition, track: audioTrack, process: resolved, parameters: resolved.parameters, scope: { kind: "track" },
          };
          const address: NleProcessAddress = { kind: "track", track: audioTrack.id, process: process.id };
          const presentation = operators.get(packageSymbolKey(process.operator));
          const sections = projectAudioProcessSections(project, context, process, address, writable, locale).map(entry => entry.section);
          return {
            medium: "audio",
            id: process.id,
            label: presentation?.processTitle?.(process, textFor(process.operator, locale))
              ?? titleFor(process.operator, presentation, locale) ?? process.operator.symbol,
            enabled: process.enabled,
            editable: writable,
            ...(process.activeRange === undefined ? {} : { activeRange: structuredClone(process.activeRange) }),
            sections,
          };
        });
        const trackClock = compClock(project, composition);
        const trackDrivers = collectBuiltinDrivers(
          project,
          composition,
          audioTrack.animations,
          audioScalarDriverSpecs,
          { kind: "track", track: audioTrack.id },
          trackClock,
        );
        for (const send of audioTrack.sends ?? []) {
          if (send.animations?.gain !== undefined) {
            trackDrivers[`send:${send.to}:gain`] = buildFieldDriver(
              project,
              composition,
              { kind: "track-send", track: audioTrack.id, to: send.to },
              "gain",
              send.animations.gain,
              trackClock,
              { display: "audio-db" },
            );
          }
        }
        return {
          id: audioTrack.id,
          ...(audioTrack.name === undefined ? {} : { name: audioTrack.name }),
          kind: "audio",
          enabled: audioTrack.enabled,
          editable: writable,
          gain: audioTrack.gain ?? 1,
          pan: audioTrack.pan ?? 0,
          ...(audioTrack.audioBus === undefined ? {} : { audioBus: audioTrack.audioBus }),
          sends: (audioTrack.sends ?? []).map(send => ({
            to: send.to,
            gain: send.gain ?? 1,
            ...(send.animations === undefined ? {} : { animations: send.animations }),
          })),
          ...(Object.keys(trackDrivers).length > 0 ? { drivers: trackDrivers } : {}),
          processes,
          ...compositionValues(composition),
        };
      }
      const pictureTrack = flattenNlePictureTracks(composition.picture.tracks).find(candidate => candidate.id === trackId);
      if (pictureTrack !== undefined) {
        const writable = !isLockedTrack(composition, editing, pictureTrack.id);
        return {
          id: pictureTrack.id,
          ...(pictureTrack.name === undefined ? {} : { name: pictureTrack.name }),
          kind: "picture",
          enabled: pictureTrack.enabled,
          editable: writable,
        };
      }
      const stack = findNlePictureStack(composition.picture.tracks, trackId);
      if (stack !== undefined) {
        const writable = !isLockedTrack(composition, editing, stack.id);
        const rigs = (composition.picture.rigs ?? []).map(rig => ({ id: rig.id, label: rig.name?.trim() || rig.id }));
        const signals = availablePictureSignals(composition);
        const compositions = availablePictureCompositions(project, composition.id);
        const stackClock = compClock(project, composition);
        const processes: NleInspectorProcess[] = stack.isolate
          ? (stack.processes ?? []).map((process): NleInspectorProcess => {
              const presentation = operators.get(packageSymbolKey(process.operator));
              const sections = projectStackProcessSections(project, composition, stack, process, writable, locale).map(entry => entry.section);
              return {
                medium: "picture",
                id: process.id,
                label: presentation?.processTitle?.(process, textFor(process.operator, locale))
                  ?? titleFor(process.operator, presentation, locale) ?? process.operator.symbol,
                enabled: process.enabled,
                editable: writable,
                ...(process.activeRange === undefined ? {} : { activeRange: structuredClone(process.activeRange) }),
                mask: projectEffectMask(process.mask, writable, signals, compositions, {
                  project,
                  composition,
                  target: { kind: "stack-mask", stack: stack.id, process: process.id },
                  clock: compClock(project, composition, process),
                }),
                sections,
              };
            })
          : [];
        const normalizedTransform = normalizeNleStackTransform(stack.transform);
        const stackDrivers = collectBuiltinDrivers(
          project,
          composition,
          stack.animations,
          stack.isolate ? stackDriverSpecs : rigDriverSpecs,
          { kind: "stack", stack: stack.id },
          stackClock,
        );
        return {
          id: stack.id,
          ...(stack.name === undefined ? {} : { name: stack.name }),
          kind: "stack",
          enabled: stack.enabled,
          editable: writable,
          canRemove: stack.tracks.length === 0,
          isolate: stack.isolate,
          ...(normalizedTransform === undefined ? {} : { transform: normalizedTransform }),
          rigs,
          ...(stack.isolate && stack.clip !== undefined ? { clip: structuredClone(stack.clip) } : {}),
          opacity: stack.isolate ? (stack.opacity ?? 1) : 1,
          blendMode: stack.isolate ? (stack.blendMode ?? "normal") : "normal",
          ...(stack.isolate && stack.motionBlur !== undefined ? { motionBlur: structuredClone(stack.motionBlur) } : {}),
          ...(stack.isolate ? {
            mask: projectEffectMask(stack.mask, writable, signals, compositions, {
              project,
              composition,
              target: { kind: "stack-mask", stack: stack.id },
              clock: stackClock,
            }),
          } : {}),
          ...(Object.keys(stackDrivers).length > 0 ? { drivers: stackDrivers } : {}),
          processes,
          ...compositionValues(composition),
        };
      }
      const space = findNlePictureSpace(composition.picture.tracks, trackId);
      if (space !== undefined) {
        const writable = !isLockedTrack(composition, editing, space.id);
        const signals = availablePictureSignals(composition);
        const compositions = availablePictureCompositions(project, composition.id);
        const spaceClock = compClock(project, composition);
        const spaceDrivers = collectBuiltinDrivers(
          project,
          composition,
          space.animations,
          spaceDriverSpecs,
          { kind: "space", space: space.id },
          spaceClock,
        );
        const canRemoveSpace = space.tracks.length === 0
          && (space.camera?.items.length ?? 0) === 0
          && indexNleComposition(composition).projectionSpaceUsers(space.id).length === 0;
        return {
          id: space.id,
          ...(space.name === undefined ? {} : { name: space.name }),
          kind: "space",
          enabled: space.enabled,
          editable: writable,
          canRemove: canRemoveSpace,
          opacity: space.opacity ?? 1,
          blendMode: space.blendMode ?? "normal",
          ...(space.motionBlur !== undefined ? { motionBlur: structuredClone(space.motionBlur) } : {}),
          mask: projectEffectMask(space.mask, writable, signals, compositions, {
            project,
            composition,
            target: { kind: "space-mask", space: space.id },
            clock: spaceClock,
          }),
          ...(Object.keys(spaceDrivers).length > 0 ? { drivers: spaceDrivers } : {}),
          ...compositionValues(composition),
        };
      }
      const cameraSpace = flattenNlePictureSpaces(composition.picture.tracks).find(candidate => candidate.camera?.id === trackId);
      if (cameraSpace?.camera !== undefined) {
        const camera = cameraSpace.camera;
        const writable = !isLockedTrack(composition, editing, camera.id);
        return {
          id: camera.id,
          spaceId: cameraSpace.id,
          ...(camera.name === undefined ? {} : { name: camera.name }),
          kind: "camera",
          enabled: camera.enabled,
          editable: writable,
        };
      }
      const signalTrack = composition.picture.signals?.find(candidate => candidate.id === trackId);
      if (signalTrack !== undefined) {
        const writable = !isLockedTrack(composition, editing, signalTrack.id);
        const seenLabels = new Set<string>();
        const referencedBy: { readonly label: string }[] = [];
        for (const entry of enumerateNleCompositionSignalRefs(composition)) {
          if (entry.signal !== signalTrack.id) continue;
          const { owner } = entry;
          let label: string;
          switch (owner.kind) {
            case "component":
            case "process":
            case "adjust":
              label = resolveNleItemTitle(project, owner.item);
              break;
            case "stack":
              label = owner.stack.name ?? owner.stack.id;
              break;
            case "space":
              label = owner.space.name ?? owner.space.id;
              break;
            case "transition": {
              const presentation = transitions.get(packageSymbolKey(owner.transition.operator));
              label = titleFor(owner.transition.operator, presentation, locale) ?? owner.transition.operator.symbol;
              break;
            }
          }
          if (!seenLabels.has(label)) {
            seenLabels.add(label);
            referencedBy.push({ label });
          }
        }
        return {
          id: signalTrack.id,
          ...(signalTrack.name === undefined ? {} : { name: signalTrack.name }),
          kind: "signal",
          enabled: signalTrack.enabled,
          editable: writable,
          referencedBy,
        };
      }
      const rigTrack = composition.picture.rigs?.find(candidate => candidate.id === trackId);
      if (rigTrack !== undefined) {
        const writable = !isLockedTrack(composition, editing, rigTrack.id);
        const seenLabels = new Set<string>();
        const referencedBy: { readonly label: string }[] = [];
        for (const entry of indexNleComposition(composition).rigUsers(rigTrack.id)) {
          let label: string;
          switch (entry.kind) {
            case "item":
              label = resolveNleItemTitle(project, entry.item);
              break;
            case "picture-stack":
              label = entry.stack.name ?? entry.stack.id;
              break;
            case "camera-item":
              label = entry.item.name ?? entry.space.name ?? entry.item.id;
              break;
            case "rig-item":
              label = entry.item.name ?? entry.rig.name ?? entry.item.id;
              break;
            case "projection":
              label = entry.owner.label;
              break;
          }
          if (!seenLabels.has(label)) {
            seenLabels.add(label);
            referencedBy.push({ label });
          }
        }
        return {
          id: rigTrack.id,
          ...(rigTrack.name === undefined ? {} : { name: rigTrack.name }),
          kind: "rig",
          enabled: rigTrack.enabled,
          editable: writable,
          referencedBy,
        };
      }
      throw new Error(`NLE Track or Container ${trackId} is not in active Composition ${composition.id}.`);
    },
    planTrackProcessEdit(project, editing, trackId, processId, sectionId, fieldId, value) {
      const composition = findNleComposition(project, editing.activeComposition);
      const audioTrack = composition.audio.tracks.find(candidate => candidate.id === trackId);
      if (audioTrack !== undefined) {
        assert(!isLockedTrack(composition, editing, audioTrack.id), `NLE Track ${audioTrack.id} in Composition ${composition.id} is locked.`);
        const process = audioTrack.processes?.find(candidate => candidate.id === processId);
        assert(process !== undefined, `Unknown NLE Track Process ${processId} on Track ${audioTrack.id}.`);
        const resolved = resolveNleProcess(project, process);
        const context: NleProcessAuthoringContext = {
          project, composition, track: audioTrack, process: resolved, parameters: resolved.parameters, scope: { kind: "track" },
        };
        const address: NleProcessAddress = { kind: "track", track: audioTrack.id, process: process.id };
        const section = projectAudioProcessSections(project, context, process, address, true).find(entry => entry.section.id === sectionId);
        assert(section !== undefined, `Unknown NLE Track Inspector section: ${sectionId}.`);
        return planSectionFieldEdit(section, sectionId, fieldId, value);
      }
      const stack = findNlePictureStack(composition.picture.tracks, trackId);
      if (stack !== undefined) {
        assert(!isLockedTrack(composition, editing, stack.id), `NLE Picture Stack ${stack.id} in Composition ${composition.id} is locked.`);
        assert(stack.isolate, `Non-isolated NLE Picture Stack ${stack.id} does not support mask or process edits.`);
        if (processId === "__mask__" && fieldId === "mask") {
          assertEffectMaskEdit(value, `NLE Inspector stack ${stack.id} mask`);
          const nextMask = applyEffectMaskEdit(
            project,
            composition,
            stack.mask,
            value,
            compositionScopeDuration(project, composition),
            `NLE Inspector stack ${stack.id} mask`,
          );
          return { commands: [{ kind: "picture-stack.replace", stack: withUpdatedMask(stack, nextMask) }] };
        }
        const process = stack.processes?.find(candidate => candidate.id === processId);
        assert(process !== undefined, `Unknown NLE Stack Process ${processId} on Stack ${stack.id}.`);
        if (sectionId.startsWith(nlePictureProcessMaskSectionPrefix) && fieldId === "mask") {
          assertEffectMaskEdit(value, `NLE Inspector stack process ${processId} mask`);
          const nextMask = applyEffectMaskEdit(
            project,
            composition,
            process.mask,
            value,
            compositionScopeDuration(project, composition, process),
            `NLE Inspector stack process ${processId} mask`,
          );
          return {
            commands: [{
              kind: "picture-stack-process.replace",
              stack: stack.id,
              process: withUpdatedMask(process, nextMask),
            }],
          };
        }
        const section = projectStackProcessSections(project, composition, stack, process, true)
          .find(entry => entry.section.id === sectionId);
        assert(section !== undefined, `Unknown NLE Stack Process Inspector section: ${sectionId}.`);
        return planSectionFieldEdit(section, sectionId, fieldId, value);
      }
      const space = findNlePictureSpace(composition.picture.tracks, trackId);
      if (space !== undefined) {
        assert(!isLockedTrack(composition, editing, space.id), `NLE Picture Space ${space.id} in Composition ${composition.id} is locked.`);
        if (processId === "__mask__" && fieldId === "mask") {
          assertEffectMaskEdit(value, `NLE Inspector space ${space.id} mask`);
          const nextMask = applyEffectMaskEdit(
            project,
            composition,
            space.mask,
            value,
            compositionScopeDuration(project, composition),
            `NLE Inspector space ${space.id} mask`,
          );
          return { commands: [{ kind: "picture-space.replace", space: withUpdatedMask(space, nextMask) }] };
        }
        throw new Error(`Unknown NLE Space Inspector edit: ${sectionId}.${fieldId}.`);
      }
      throw new Error(`NLE Track or Container ${trackId} does not support track-inspector.edit in Composition ${composition.id}.`);
    },
    audioMixScene(project, editing, locale) {
      const composition = findNleComposition(project, editing.activeComposition);
      const t = inspectorText(locale);
      const declared = composition.audio.buses;
      const masterDecl = declared.find(bus => bus.id === defaultNleAudioBusId);
      const masterName = masterDecl?.name ?? t("audioBus.master");
      const allBusIds = [defaultNleAudioBusId, ...declared.filter(bus => bus.id !== defaultNleAudioBusId).map(bus => bus.id)];
      const busLabel = (id: string) => id === defaultNleAudioBusId
        ? masterName
        : declared.find(bus => bus.id === id)?.name ?? id;
      const projectBus = (bus: NleAudioBus | undefined, id: string, master: boolean): NleInspectorAudioBus => {
        const busObj: NleAudioBus = bus ?? { id, name: masterName, enabled: true };
        const processes = (busObj.processes ?? []).map((process: NleAudioBusProcess): NleInspectorProcess => {
          const resolved = resolveNleProcess(project, process);
          const context: NleProcessAuthoringContext = {
            project, composition, bus: busObj, process: resolved, parameters: resolved.parameters, scope: { kind: "bus" },
          };
          const address: NleProcessAddress = { kind: "bus", composition: composition.id, bus: id, process: process.id };
          const presentation = operators.get(packageSymbolKey(process.operator));
          const sections = projectAudioProcessSections(project, context, process, address, true, locale).map(entry => entry.section);
          const declaredPorts = presentation?.busInputs ?? [];
          const portNames = new Set(declaredPorts.map(port => port.name));
          const extraPorts = Object.keys(process.busInputs ?? {}).filter(name => !portNames.has(name))
            .map(name => ({ name, label: name }));
          const allPorts = [...declaredPorts, ...extraPorts];
          const busInputs: readonly NleInspectorAudioBusInput[] | undefined = allPorts.length === 0 ? undefined : allPorts.map(port => {
            const label = "labelMessage" in port && port.labelMessage !== undefined
              ? textFor(process.operator, locale)(port.labelMessage, port.label)
              : port.label;
            const currentBus = process.busInputs?.[port.name];
            const options = allBusIds
              .filter(candidate => isAudioBusEdgeAcyclic(declared, { consumer: id, producer: candidate }, {
                kind: "busInput", bus: id, process: process.id, port: port.name,
              }))
              .map(candidate => ({ value: candidate, label: busLabel(candidate) }));
            return {
              name: port.name,
              label,
              ...(currentBus === undefined ? {} : { bus: currentBus }),
              options,
            };
          });
          return {
            medium: "audio",
            id: process.id,
            label: presentation?.processTitle?.(process, textFor(process.operator, locale))
              ?? titleFor(process.operator, presentation, locale) ?? process.operator.symbol,
            enabled: process.enabled,
            editable: true,
            ...(process.activeRange === undefined ? {} : { activeRange: structuredClone(process.activeRange) }),
            ...(busInputs === undefined ? {} : { busInputs }),
            sections,
          };
        });
        const validOutputs = master ? [] : allBusIds.filter(candidate =>
          isAudioBusEdgeAcyclic(declared, { consumer: candidate, producer: id }, { kind: "output", bus: id }));
        const validSendTargets = allBusIds.filter(candidate =>
          isAudioBusEdgeAcyclic(declared, { consumer: candidate, producer: id }, { kind: "send", bus: id, to: candidate }));
        const busClock = compClock(project, composition);
        const busDrivers = collectBuiltinDrivers(
          project,
          composition,
          busObj.animations,
          audioScalarDriverSpecs,
          { kind: "bus", bus: id },
          busClock,
        );
        for (const send of busObj.sends ?? []) {
          if (send.animations?.gain !== undefined) {
            busDrivers[`send:${send.to}:gain`] = buildFieldDriver(
              project,
              composition,
              { kind: "bus-send", bus: id, to: send.to },
              "gain",
              send.animations.gain,
              busClock,
              { display: "audio-db" },
            );
          }
        }
        return {
          id,
          name: busObj.name,
          declared: bus !== undefined,
          master,
          enabled: busObj.enabled,
          ...(master || busObj.output === undefined ? {} : { output: busObj.output }),
          gain: busObj.gain ?? 1,
          pan: busObj.pan ?? 0,
          sends: (busObj.sends ?? []).map(send => ({
            to: send.to,
            gain: send.gain ?? 1,
            ...(send.animations === undefined ? {} : { animations: send.animations }),
          })),
          ...(Object.keys(busDrivers).length > 0 ? { drivers: busDrivers } : {}),
          validOutputs,
          validSendTargets,
          processes,
        };
      };
      return {
        composition: composition.id,
        buses: [
          projectBus(masterDecl, defaultNleAudioBusId, true),
          ...declared.filter(bus => bus.id !== defaultNleAudioBusId).map(bus => projectBus(bus, bus.id, false)),
        ],
        ...compositionValues(composition),
      };
    },
    planBusProcessEdit(project, editing, busId, processId, sectionId, fieldId, value) {
      const composition = findNleComposition(project, editing.activeComposition);
      const bus = composition.audio.buses.find(candidate => candidate.id === busId);
      assert(bus !== undefined, `Unknown NLE Audio Bus ${busId} in Composition ${composition.id}.`);
      const process = bus.processes?.find(candidate => candidate.id === processId);
      assert(process !== undefined, `Unknown NLE Bus Process ${processId} on Audio Bus ${bus.id}.`);
      const resolved = resolveNleProcess(project, process);
      const context: NleProcessAuthoringContext = {
        project, composition, bus, process: resolved, parameters: resolved.parameters, scope: { kind: "bus" },
      };
      const address: NleProcessAddress = { kind: "bus", composition: composition.id, bus: bus.id, process: process.id };
      const section = projectAudioProcessSections(project, context, process, address, true).find(entry => entry.section.id === sectionId);
      assert(section !== undefined, `Unknown NLE Audio Mix Inspector section: ${sectionId}.`);
      return planSectionFieldEdit(section, sectionId, fieldId, value);
    },
    scene(project, editing, id, observations = [], locale) {
      const located = locatedItem(project, editing, id);
      const { track } = located;
      const writable = !isLockedTrack(located.composition, editing, track.id);
      const observedTitle = observations.find((observation) => observation.item === id)?.title;
      const displayedTitle = located.medium === "camera" || located.medium === "rig"
        ? (located.item.name?.trim() || located.item.id)
        : located.medium === "picture" && located.item.kind === "present" && located.item.source === "component"
          ? (titleFor(located.item.component, components.get(packageSymbolKey(located.item.component)), locale) ?? located.item.component.symbol)
          : resolveNleItemTitle(project, located.item, observedTitle);
      const sections: NleInspectorSection[] = [];
      const t = inspectorText(locale);
      if (located.medium === "camera") {
        const cam = normalizeNleCameraTransform(located.item.camera);
        const camDrivers = collectBuiltinDrivers(
          project,
          located.composition,
          located.item.animations,
          cameraDriverSpecs,
          { kind: "item", item: located.item.id },
          itemClock(located.item),
        );
        const rigs = located.composition.picture.rigs ?? [];
        const rigParent = cam.parent;
        const rigOptions = [
          { value: "", label: t("parent.none") },
          ...rigs.map(rig => ({ value: rig.id, label: rig.name?.trim() || rig.id })),
          ...(rigParent !== undefined && !rigs.some(rig => rig.id === rigParent)
            ? [{ value: rigParent, label: rigParent }] : []),
        ];
        const camAnims = located.item.animations;
        const hasLookAtAnim = camAnims?.target !== undefined || camAnims?.targetX !== undefined
          || camAnims?.targetY !== undefined || camAnims?.targetZ !== undefined || camAnims?.roll !== undefined;
        const hasFreeAnim = camAnims?.rotationX !== undefined || camAnims?.rotationY !== undefined || camAnims?.rotationZ !== undefined;
        const lookAt = cam.targetX !== undefined || cam.targetY !== undefined || cam.targetZ !== undefined
          || camAnims?.target !== undefined || camAnims?.targetX !== undefined
          || camAnims?.targetY !== undefined || camAnims?.targetZ !== undefined;
        const targetingEditable = writable && !(lookAt ? hasLookAtAnim : hasFreeAnim);
        const defaultFov = Number(defaultNleCameraFov(located.composition.picture.canvas.height).toFixed(2));
        const defaultTargetX = located.composition.picture.canvas.width * 0.5;
        const defaultTargetY = located.composition.picture.canvas.height * 0.5;
        const cameraFields: NleInspectorField[] = [
          { id: "x", label: "X", control: "number", value: cam.x, step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "y", label: "Y", control: "number", value: cam.y, step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "z", label: t("z"), control: "number", value: cam.z, step: 1, ...(writable ? { editable: true as const } : {}) },
          ...(rigs.length > 0 || rigParent !== undefined ? [
            { id: "parent", label: t("parent"), control: "select" as const, value: rigParent ?? "", options: rigOptions,
              ...(writable ? { editable: true as const } : {}) },
          ] : []),
          {
            id: "targeting",
            label: t("camera.targeting"),
            control: "select",
            value: lookAt ? "look-at" : "free",
            options: [
              { value: "free", label: t("camera.targeting.free") },
              { value: "look-at", label: t("camera.targeting.lookAt") },
            ],
            ...(targetingEditable ? { editable: true as const } : {}),
          },
          ...(lookAt ? [
            { id: "targetX", label: t("camera.targetX"), control: "number" as const, value: cam.targetX ?? defaultTargetX, step: 1, ...(writable ? { editable: true as const } : {}) },
            { id: "targetY", label: t("camera.targetY"), control: "number" as const, value: cam.targetY ?? defaultTargetY, step: 1, ...(writable ? { editable: true as const } : {}) },
            { id: "targetZ", label: t("camera.targetZ"), control: "number" as const, value: cam.targetZ ?? 0, step: 1, ...(writable ? { editable: true as const } : {}) },
            { id: "roll", label: t("camera.roll"), control: "number" as const, value: cam.roll ?? 0, unit: "°", step: 1, ...(writable ? { editable: true as const } : {}) },
          ] : [
            { id: "rotationX", label: t("rotationX"), control: "number" as const, value: cam.rotationX ?? 0, unit: "°", step: 1, ...(writable ? { editable: true as const } : {}) },
            { id: "rotationY", label: t("rotationY"), control: "number" as const, value: cam.rotationY ?? 0, unit: "°", step: 1, ...(writable ? { editable: true as const } : {}) },
            { id: "rotationZ", label: t("rotation"), control: "number" as const, value: cam.rotationZ ?? 0, unit: "°", step: 1, ...(writable ? { editable: true as const } : {}) },
          ]),
          { id: "fov", label: t("camera.fov"), control: "number", value: cam.fov ?? defaultFov, minimum: 1, maximum: 179, unit: "°", step: 0.5, ...(writable ? { editable: true as const } : {}) },
          { id: "near", label: t("camera.near"), control: "number", value: cam.near ?? DEFAULT_NLE_CAMERA_NEAR, minimum: 0.01, step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "far", label: t("camera.far"), control: "number", value: cam.far ?? DEFAULT_NLE_CAMERA_FAR, minimum: 1, step: 100, ...(writable ? { editable: true as const } : {}) },
        ];
        sections.push({
          id: nlePictureInspectorSections.camera,
          label: t("camera"),
          domain: "where",
          owner: { kind: "nle" },
          fields: cameraFields.map(field => withBuiltinDriver(field, camDrivers[field.id])),
          pairs: [
            { label: t("position"), fields: ["x", "y"], prefixes: ["X", "Y"] },
            ...(lookAt
              ? [{ label: t("camera.target"), fields: ["targetX", "targetY"] as const, prefixes: ["X", "Y"] as const }]
              : [{ label: t("rotationXY"), fields: ["rotationX", "rotationY"] as const, prefixes: ["X", "Y"] as const }]),
          ],
        });
        return { item: id, title: displayedTitle, sections, processes: [], ...compositionValues(located.composition) };
      }
      if (located.medium === "rig") {
        const tf = normalizeNleRigTransform(located.item.transform);
        const rigDrivers = collectBuiltinDrivers(
          project,
          located.composition,
          located.item.animations,
          rigDriverSpecs,
          { kind: "item", item: located.item.id },
          itemClock(located.item),
        );
        const rigs = located.composition.picture.rigs ?? [];
        const validParents = rigs.filter(candidate => isRigParentAcyclic(rigs, located.track.id, candidate.id));
        const rigParent = tf.parent;
        const rigOptions = [
          { value: "", label: t("parent.none") },
          ...validParents.map(rig => ({ value: rig.id, label: rig.name?.trim() || rig.id })),
          ...(rigParent !== undefined && !validParents.some(rig => rig.id === rigParent)
            ? [{ value: rigParent, label: rigParent }] : []),
        ];
        const rigFields: NleInspectorField[] = [
          { id: "x", label: "X", control: "number", value: tf.x, step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "y", label: "Y", control: "number", value: tf.y, step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "z", label: t("z"), control: "number", value: tf.z ?? 0, step: 1, ...(writable ? { editable: true as const } : {}) },
          ...(validParents.length > 0 || rigParent !== undefined ? [
            { id: "parent", label: t("parent"), control: "select" as const, value: rigParent ?? "", options: rigOptions,
              ...(writable ? { editable: true as const } : {}) },
          ] : []),
          { id: "scaleX", label: t("scaleX"), control: "number", value: (tf.scaleX ?? 1) * 100, minimum: 0.01, unit: "%", step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "scaleY", label: t("scaleY"), control: "number", value: (tf.scaleY ?? 1) * 100, minimum: 0.01, unit: "%", step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "scaleZ", label: t("scaleZ"), control: "number", value: (tf.scaleZ ?? 1) * 100, minimum: 0.01, unit: "%", step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "rotationX", label: t("rotationX"), control: "number", value: tf.rotationX ?? 0, unit: "°", step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "rotationY", label: t("rotationY"), control: "number", value: tf.rotationY ?? 0, unit: "°", step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "rotationZ", label: t("rotation"), control: "number", value: tf.rotationZ ?? 0, unit: "°", step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "anchorX", label: t("anchorX"), control: "number", value: tf.anchorX ?? 0, step: 1, ...(writable ? { editable: true as const } : {}) },
          { id: "anchorY", label: t("anchorY"), control: "number", value: tf.anchorY ?? 0, step: 1, ...(writable ? { editable: true as const } : {}) },
        ];
        sections.push({
          id: nlePictureInspectorSections.rig,
          label: t("rig"),
          domain: "where",
          owner: { kind: "nle" },
          fields: rigFields.map(field => withBuiltinDriver(field, rigDrivers[field.id])),
          pairs: [
            { label: t("position"), fields: ["x", "y"], prefixes: ["X", "Y"] },
            { label: t("scale"), fields: ["scaleX", "scaleY"], prefixes: ["X", "Y"] },
            { label: t("rotationXY"), fields: ["rotationX", "rotationY"], prefixes: ["X", "Y"] },
            { label: t("anchor"), fields: ["anchorX", "anchorY"], prefixes: ["X", "Y"] },
          ],
        });
        return { item: id, title: displayedTitle, sections, processes: [], ...compositionValues(located.composition) };
      }
      if (located.medium === "picture" && located.item.kind === "present"
          && located.item.source === "media" && located.item.sourceTime.pieces.length === 1) {
        const frozenPiece = located.item.sourceTime.pieces[0]!;
        if (isAffineTemporalMapPiece(frozenPiece)
            && frozenPiece.rate.numerator === 0 && frozenPiece.wrap === undefined && frozenPiece.holdSide === undefined) {
          const { numerator, denominator } = exactTemporalRational(frozenPiece.sourceAtStart);
          const time = denominator === 1n ? String(numerator) : `${numerator}/${denominator}`;
          const assetDisplay = observedTitle
            ?? located.item.asset.path.split("/").at(-1)!;
          sections.push({
            id: "nle-source-frame", label: t("frame"), domain: "when", owner: { kind: "nle" },
            fields: [
              { id: "asset", label: t("frame.asset"), control: "readout", value: assetDisplay },
              { id: "sample", label: t("frame.sample"), control: "readout", value: `${time} s` },
            ],
          });
        }
      }
      if (located.medium === "picture" && located.item.kind === "adjust") {
        const adjustDrivers = collectBuiltinDrivers(
          project,
          located.composition,
          located.item.animations,
          adjustDriverSpecs,
          { kind: "item", item: located.item.id },
          itemClock(located.item),
        );
        sections.push({
          id: nlePictureInspectorSections.adjust,
          label: t("blend"),
          domain: "how",
          owner: { kind: "nle" },
          fields: [
            withBuiltinDriver({
              id: "opacity", label: t("opacity"), control: "number", value: (located.item.opacity ?? 1) * 100,
              minimum: 0, maximum: 100, step: 1, unit: "%", slider: {},
              ...(writable ? { editable: true as const } : {}),
            }, adjustDrivers.opacity),
            { id: "blendMode", label: t("blend"), control: "select", value: located.item.blendMode ?? "normal",
              options: nlePictureBlendModes.map(mode => ({ value: mode, label: t(`blend.${mode}`) })),
              ...(writable ? { editable: true as const } : {}) },
          ],
        });
      }
      if (located.medium === "picture" && located.item.kind === "present") {
        const frame = normalizeNlePictureFrame(located.item.picture.frame);
        const transform = normalizeNlePictureTransform(located.item.picture.transform);
        const pictureClock = itemClock(located.item);
        const pictureTarget: NleInspectorAnimateTarget = { kind: "item", item: located.item.id };
        const frameDrivers = collectBuiltinDrivers(
          project,
          located.composition,
          located.item.picture.animations,
          pictureFrameDriverSpecs,
          pictureTarget,
          pictureClock,
        );
        const transformDrivers = collectBuiltinDrivers(
          project,
          located.composition,
          located.item.picture.animations,
          pictureTransformDriverSpecs,
          pictureTarget,
          pictureClock,
        );
        const rigs = located.composition.picture.rigs ?? [];
        const rigParent = transform?.parent;
        const rigOptions = [
          { value: "", label: t("parent.none") },
          ...rigs.map(rig => ({ value: rig.id, label: rig.name?.trim() || rig.id })),
          ...(rigParent !== undefined && !rigs.some(rig => rig.id === rigParent)
            ? [{ value: rigParent, label: rigParent }] : []),
        ];
        const frameFields: NleInspectorField[] = [
          { id: "width", label: t("width"), control: "number", value: frame.width, minimum: 1, step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "height", label: t("height"), control: "number", value: frame.height, minimum: 1, step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "fit", label: t("fit"), control: "select", value: frame.fit, options: [
            { value: "fill", label: t("fit.fill") }, { value: "contain", label: t("fit.contain") },
            { value: "cover", label: t("fit.cover") },
          ], ...(writable ? { editable: true as const } : {}) },
          ...(frame.fit === "fill" ? [] : [
            { id: "contentX", label: t("contentX"), control: "number" as const, value: frame.contentX ?? 0.5,
              minimum: 0, maximum: 1, step: 0.01, ...(writable ? { editable: true as const } : {}) },
            { id: "contentY", label: t("contentY"), control: "number" as const, value: frame.contentY ?? 0.5,
              minimum: 0, maximum: 1, step: 0.01, ...(writable ? { editable: true as const } : {}) },
          ]),
          ...([
            ["cropLeft", "crop.left", frame.cropLeft],
            ["cropTop", "crop.top", frame.cropTop],
            ["cropRight", "crop.right", frame.cropRight],
            ["cropBottom", "crop.bottom", frame.cropBottom],
          ] as const).map(([fieldId, labelKey, inset]) => ({
            id: fieldId, label: t(labelKey), control: "number" as const,
            value: (inset ?? 0) * 100, unit: "%", minimum: 0, maximum: 100, step: 0.1,
            ...(writable ? { editable: true as const } : {}),
          })),
        ];
        sections.push({
          id: nlePictureInspectorSections.frame,
          label: t("crop"),
          domain: "where",
          owner: { kind: "nle" },
          fields: frameFields.map(field => withBuiltinDriver(field, frameDrivers[field.id])),
        });
        const transformFields: NleInspectorField[] = [
          { id: "x", label: "X", control: "number", value: transform?.x ?? 0, step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "y", label: "Y", control: "number", value: transform?.y ?? 0, step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "z", label: t("z"), control: "number", value: transform?.z ?? 0, step: 1,
            ...(writable ? { editable: true as const } : {}) },
          ...(rigs.length > 0 || rigParent !== undefined ? [
            { id: "parent", label: t("parent"), control: "select" as const, value: rigParent ?? "", options: rigOptions,
              ...(writable ? { editable: true as const } : {}) },
          ] : []),
          { id: "scaleX", label: t("scaleX"), control: "number", value: (transform?.scaleX ?? 1) * 100, minimum: 1, unit: "%", step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "scaleY", label: t("scaleY"), control: "number", value: (transform?.scaleY ?? 1) * 100, minimum: 1, unit: "%", step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "rotationZ", label: t("rotation"), control: "number", value: transform?.rotationZ ?? 0, unit: "°", step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "rotationX", label: t("rotationX"), control: "number", value: transform?.rotationX ?? 0, unit: "°", step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "rotationY", label: t("rotationY"), control: "number", value: transform?.rotationY ?? 0, unit: "°", step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "perspective", label: t("perspective"), control: "number", value: transform?.perspective ?? DEFAULT_NLE_PERSPECTIVE,
            minimum: 100, maximum: 10000, step: 10,
            ...(writable ? { editable: true as const } : {}) },
          { id: "backfaceVisible", label: t("backfaceVisible"), control: "boolean", value: transform?.backfaceVisible !== false,
            ...(writable ? { editable: true as const } : {}) },
          { id: "anchorX", label: t("anchorX"), control: "number", value: (transform?.anchorX ?? 0.5) * 100, unit: "%", step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "anchorY", label: t("anchorY"), control: "number", value: (transform?.anchorY ?? 0.5) * 100, unit: "%", step: 1,
            ...(writable ? { editable: true as const } : {}) },
          { id: "mirrored", label: t("mirrored"), control: "boolean", value: transform?.mirrored === true,
            ...(writable ? { editable: true as const } : {}) },
          { id: "opacity", label: t("opacity"), control: "number", value: (located.item.picture.opacity ?? 1) * 100,
            minimum: 0, maximum: 100, step: 1, unit: "%", slider: {},
            ...(writable ? { editable: true as const } : {}) },
          { id: "blendMode", label: t("blend"), control: "select", value: located.item.picture.blendMode ?? "normal", options: nlePictureBlendModes
            .map(mode => ({ value: mode, label: t(`blend.${mode}`) })), ...(writable ? { editable: true as const } : {}) },
          { id: "motionBlur", label: t("motionBlur"), control: "boolean", value: located.item.picture.motionBlur !== undefined,
            ...(writable ? { editable: true as const } : {}) },
          ...(located.item.picture.motionBlur === undefined ? [] : [
            { id: "shutterAngle", label: t("motionBlur.shutterAngle"), control: "number" as const,
              value: located.item.picture.motionBlur.shutterAngle ?? DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE,
              minimum: 15, maximum: 360, step: 15, unit: "°", slider: {},
              ...(writable ? { editable: true as const } : {}) },
            { id: "shutterAnchor", label: t("motionBlur.anchor"), control: "select" as const,
              value: located.item.picture.motionBlur.anchor ?? "centered",
              options: nlePictureMotionBlurAnchors.map(anchor => ({ value: anchor, label: t(`motionBlur.anchor.${anchor}`) })),
              ...(writable ? { editable: true as const } : {}) },
          ]),
        ];
        sections.push({
          id: nlePictureInspectorSections.transform,
          label: t("placement"),
          domain: "where",
          owner: { kind: "nle" },
          fields: transformFields.map(field => withBuiltinDriver(field, transformDrivers[field.id])),
        });
        const posterize = located.item.sourceTime.posterize;
        const posterizeKey = posterize === undefined ? "" : `${posterize.numerator}/${posterize.denominator}`;
        const posterizeOptions: { readonly value: string; readonly label: string }[] = [
          { value: "", label: t("timing.posterize.off") },
          { value: "12/1", label: "12 fps" },
          { value: "8/1", label: "8 fps" },
          { value: "6/1", label: "6 fps" },
          { value: "4/1", label: "4 fps" },
        ];
        if (posterize !== undefined && !posterizeOptions.some(option => option.value === posterizeKey)) {
          const hz = posterize.numerator / posterize.denominator;
          posterizeOptions.push({
            value: posterizeKey,
            label: `${Number.isInteger(hz) ? hz : Number(hz.toFixed(2))} fps`,
          });
        }
        const timingFields: NleInspectorField[] = [
          {
            id: "posterize",
            label: t("timing.posterize"),
            control: "select",
            value: posterizeKey,
            options: posterizeOptions,
            ...(writable ? { editable: true as const } : {}),
          },
        ];
        if (located.item.source === "media") {
          const recon = located.item.reconstruction?.using;
          const reconKey = recon === undefined ? "" : packageSymbolKey(recon);
          const reconOptions: { readonly value: string; readonly label: string }[] = [
            { value: "", label: t("timing.reconstruction.default") },
          ];
          const reconOrder: readonly ("frame-blend" | "optical-flow")[] = ["frame-blend", "optical-flow"];
          for (const targetKind of reconOrder) {
            for (const [key, entry] of reconstructions) {
              if (entry.kind !== targetKind) continue;
              const fallbackLabel = targetKind === "optical-flow"
                ? t("timing.reconstruction.opticalFlow")
                : t("timing.reconstruction.frameBlend");
              const label = entry.title !== undefined
                ? (entry.titleMessage !== undefined ? textFor(entry.operator, locale)(entry.titleMessage, entry.title) : entry.title)
                : fallbackLabel;
              reconOptions.push({ value: key, label });
            }
          }
          if (reconKey !== "" && !reconOptions.some(option => option.value === reconKey)) {
            reconOptions.push({ value: reconKey, label: recon!.symbol });
          }
          timingFields.push({
            id: "reconstruction",
            label: t("timing.reconstruction"),
            control: "select",
            value: reconKey,
            options: reconOptions,
            ...(writable ? { editable: true as const } : {}),
          });
        }
        sections.push({
          id: nlePictureInspectorSections.timing,
          label: t("timing"),
          domain: "when",
          owner: { kind: "nle" },
          fields: timingFields,
        });
      }
      if (located.medium === "audio") {
        const audioItem = located.item;
        const audioDrivers = collectBuiltinDrivers(
          project,
          located.composition,
          audioItem.animations,
          audioScalarDriverSpecs,
          { kind: "item", item: audioItem.id },
          itemClock(audioItem),
        );
        const observedStreams = observations.find((observation) => observation.item === id)?.audioStreams;
        const audioFields: NleInspectorField[] = [
          withBuiltinDriver({
            id: "gain", label: t("audio.gain"), control: "number",
            value: audioLinearToDb(audioItem.gain ?? 1), unit: "dB",
            minimum: minAudioGainDb, maximum: maxAudioGainDb, step: 0.5, slider: { origin: 0 },
            ...(writable ? { editable: true as const } : {}),
          }, audioDrivers.gain),
          withBuiltinDriver({
            id: "pan", label: t("audio.pan"), control: "number",
            value: Math.round((audioItem.pan ?? 0) * 100),
            minimum: -100, maximum: 100, step: 1, slider: { origin: 0 },
            ...(writable ? { editable: true as const } : {}),
          }, audioDrivers.pan),
        ];
        if (audioItem.source === "media" && observedStreams !== undefined && observedStreams.length > 1) {
          const streamName = (stream: NleObservedAudioStream, idx: number) =>
            stream.title?.trim() || `${t("audio.stream.track")} ${idx + 1}`;
          const formatStream = (stream: NleObservedAudioStream, idx: number) => {
            const base = streamName(stream, idx);
            const details = [
              stream.language?.trim(),
              stream.channels !== undefined ? `${stream.channels}ch` : undefined,
            ].filter((part): part is string => Boolean(part));
            return details.length > 0 ? `${base} (${details.join(", ")})` : base;
          };
          const defaultStreamIndex = observedStreams.findIndex(stream => stream.selected);
          const defaultLabel = defaultStreamIndex < 0
            ? t("audio.stream.default")
            : `${t("audio.stream.default")} (${streamName(observedStreams[defaultStreamIndex]!, defaultStreamIndex)})`;
          const selectedValue = audioItem.audioStream === undefined ? "" : String(audioItem.audioStream);
          const options: { readonly value: string; readonly label: string }[] = [
            { value: "", label: defaultLabel },
            ...observedStreams.map((stream, idx) => ({
              value: String(stream.streamIndex),
              label: formatStream(stream, idx),
            })),
          ];
          if (selectedValue !== "" && !options.some(option => option.value === selectedValue)) {
            options.push({ value: selectedValue, label: `${t("audio.stream.track")} #${selectedValue}` });
          }
          audioFields.push({
            id: "audioStream", label: t("audio.stream"), control: "select",
            value: selectedValue, options,
            ...(writable ? { editable: true as const } : {}),
          });
        }
        sections.push({
          id: nleAudioInspectorSections.sound,
          label: t("audio"),
          domain: "how",
          owner: { kind: "nle" },
          fields: audioFields,
        });
      }
      const contributed = packageSections(project, editing, id, locale);
      for (const { address, section } of contributed) {
        if (address?.kind === "occurrence") continue;
        sections.push(section);
      }
      const itemProcesses = located.medium === "picture"
        ? (located.item.kind === "adjust" ? located.item.processes : (located.item.picture.processes ?? []))
        : (located.item.processes ?? []);
      const isAdjustItem = located.medium === "picture" && located.item.kind === "adjust";
      const maskSignals = located.medium === "picture"
        ? availablePictureSignals(located.composition, located.hostSignalId)
        : [];
      const maskCompositions = located.medium === "picture"
        ? availablePictureCompositions(project, located.composition.id)
        : [];
      const processes = itemProcesses.map((process): NleInspectorScene["processes"][number] => {
        const presentation = operators.get(packageSymbolKey(process.operator));
        return {
          medium: located.medium, id: process.id, label: presentation?.processTitle?.(process, textFor(process.operator, locale))
            ?? titleFor(process.operator, presentation, locale) ?? process.operator.symbol,
          enabled: process.enabled, editable: writable,
          ...(process.activeRange === undefined ? {} : { activeRange: structuredClone(process.activeRange) }),
          ...(isAdjustItem && itemProcesses.length <= 1 ? { removable: false } : {}),
          ...(located.medium === "picture"
            ? {
                mask: projectEffectMask((process as NlePictureProcess).mask, writable, maskSignals, maskCompositions, {
                  project,
                  composition: located.composition,
                  target: { kind: "mask", item: located.item.id, process: process.id },
                  clock: itemProcessClock(located.item, process),
                }),
              }
            : {}),
          sections: contributed.filter(({ address }) =>
            address?.kind === "occurrence" && address.medium === located.medium && address.process === process.id,
          ).map(entry => entry.section),
          ...(presentation?.processTiming === false || process.controlTime === undefined ? {} : { timing: "edge" in process.controlTime
            ? { edge: process.controlTime.edge, durationFrames: frames(process.controlTime.duration, project) }
            : { edge: "mapping", canAlign: exactTemporalRational(nleProcessControlDuration(process.controlTime)).numerator > 0n } }),
        };
      });
      return {
        item: id,
        title: displayedTitle,
        sections,
        processes,
        ...(isAdjustItem
          ? {
              adjustMask: projectEffectMask(located.item.mask, writable, maskSignals, maskCompositions, {
                project,
                composition: located.composition,
                target: { kind: "mask", item: located.item.id },
                clock: itemClock(located.item),
              }),
            }
          : {}),
        ...compositionValues(located.composition),
      };
    },
    planEdit(project, editing, id, sectionId, fieldId, value) {
      const located = locatedItem(project, editing, id);
      const { composition, track } = located;
      assert(!isLockedTrack(composition, editing, track.id),
        `NLE Track ${track.id} in Composition ${composition.id} is locked.`);
      if (sectionId === nlePictureInspectorSections.camera) {
        assert(located.medium === "camera", `NLE Item ${id} is not a Camera Shot.`);
        assert(resolveBuiltinFieldDriver(project, composition, located.item.animations, cameraDriverSpecs[fieldId], undefined, itemClock(located.item)) === undefined,
          `NLE Inspector field ${sectionId}.${fieldId} is driven by animation; remove its animation before editing.`);
        const nextCamera: Record<string, unknown> = { ...structuredClone(located.item.camera) };
        if (fieldId === "targeting") {
          assert(value === "free" || value === "look-at", "NLE Inspector camera targeting must be free or look-at.");
          const camAnims = located.item.animations;
          if (value === "look-at") {
            assert(
              camAnims?.rotationX === undefined && camAnims?.rotationY === undefined && camAnims?.rotationZ === undefined,
              "Cannot switch Camera Shot to look-at while rotation animations are active; remove those animations first.",
            );
            delete nextCamera.rotationX;
            delete nextCamera.rotationY;
            delete nextCamera.rotationZ;
            nextCamera.targetX ??= composition.picture.canvas.width * 0.5;
            nextCamera.targetY ??= composition.picture.canvas.height * 0.5;
            nextCamera.targetZ ??= 0;
          } else {
            assert(
              camAnims?.target === undefined && camAnims?.targetX === undefined && camAnims?.targetY === undefined
                && camAnims?.targetZ === undefined && camAnims?.roll === undefined,
              "Cannot switch Camera Shot to free rotation while look-at animations are active; remove those animations first.",
            );
            delete nextCamera.targetX;
            delete nextCamera.targetY;
            delete nextCamera.targetZ;
            delete nextCamera.roll;
          }
        } else if (fieldId === "parent") {
          assert(typeof value === "string", "NLE Inspector camera parent requires a Rig Track ID string.");
          if (value === "") {
            delete nextCamera.parent;
          } else {
            assert((composition.picture.rigs ?? []).some(rig => rig.id === value),
              `Unknown NLE Picture Rig Track ${value} in Composition ${composition.id}.`);
            nextCamera.parent = value;
          }
        } else if (fieldId === "x" || fieldId === "y" || fieldId === "z"
          || fieldId === "targetX" || fieldId === "targetY" || fieldId === "targetZ"
          || fieldId === "roll" || fieldId === "rotationX" || fieldId === "rotationY" || fieldId === "rotationZ") {
          assert(typeof value === "number" && Number.isFinite(value), `NLE Inspector camera ${fieldId} requires a finite number.`);
          nextCamera[fieldId] = value;
        } else if (fieldId === "fov") {
          assert(typeof value === "number" && Number.isFinite(value) && value > 0 && value < 180,
            "NLE Inspector camera fov must be in (0, 180).");
          nextCamera.fov = value;
        } else if (fieldId === "near") {
          const far = typeof nextCamera.far === "number" ? nextCamera.far : DEFAULT_NLE_CAMERA_FAR;
          assert(typeof value === "number" && Number.isFinite(value) && value > 0 && value < far,
            "NLE Inspector camera near must be positive and less than far.");
          nextCamera.near = value;
        } else if (fieldId === "far") {
          const near = typeof nextCamera.near === "number" ? nextCamera.near : DEFAULT_NLE_CAMERA_NEAR;
          assert(typeof value === "number" && Number.isFinite(value) && value > near,
            "NLE Inspector camera far must be greater than near.");
          nextCamera.far = value;
        } else {
          throw new Error(`Unknown NLE Inspector Camera Shot field: ${fieldId}.`);
        }
        const nextItem: NlePictureCameraItem = {
          ...structuredClone(located.item),
          camera: normalizeNleCameraTransform(nextCamera as NlePictureCameraTransform),
        };
        return { commands: [{ kind: "camera-shot.replace", item: nextItem }] };
      }
      if (sectionId === nlePictureInspectorSections.rig) {
        assert(located.medium === "rig", `NLE Item ${id} is not a Picture Rig Item.`);
        assert(resolveBuiltinFieldDriver(project, composition, located.item.animations, rigDriverSpecs[fieldId], undefined, itemClock(located.item)) === undefined,
          `NLE Inspector field ${sectionId}.${fieldId} is driven by animation; remove its animation before editing.`);
        const nextTransform: Record<string, unknown> = { ...structuredClone(located.item.transform) };
        if (fieldId === "parent") {
          assert(typeof value === "string", "NLE Inspector rig parent requires a Rig Track ID string.");
          if (value === "") {
            delete nextTransform.parent;
          } else {
            const rigs = composition.picture.rigs ?? [];
            assert(rigs.some(rig => rig.id === value), `Unknown NLE Picture Rig Track ${value} in Composition ${composition.id}.`);
            assert(isRigParentAcyclic(rigs, located.track.id, value),
              `NLE Picture Rig Track ${located.track.id} cannot parent to ${value} without creating a cycle.`);
            nextTransform.parent = value;
          }
        } else if (fieldId === "x" || fieldId === "y" || fieldId === "z"
          || fieldId === "rotationX" || fieldId === "rotationY" || fieldId === "rotationZ"
          || fieldId === "anchorX" || fieldId === "anchorY") {
          assert(typeof value === "number" && Number.isFinite(value), `NLE Inspector rig ${fieldId} requires a finite number.`);
          nextTransform[fieldId] = value;
        } else if (fieldId === "scaleX" || fieldId === "scaleY" || fieldId === "scaleZ") {
          assert(typeof value === "number" && Number.isFinite(value) && value > 0,
            `NLE Inspector rig ${fieldId} requires a positive percentage.`);
          nextTransform[fieldId] = value / 100;
        } else {
          throw new Error(`Unknown NLE Inspector Rig Item field: ${fieldId}.`);
        }
        const nextItem: NlePictureRigItem = {
          ...structuredClone(located.item),
          transform: normalizeNleRigTransform(nextTransform as NlePictureRigTransform),
        };
        return { commands: [{ kind: "rig-item.replace", item: nextItem }] };
      }
      if (sectionId === nleAudioInspectorSections.sound) {
        assert(located.medium === "audio", `NLE Item ${id} is not an Audio Item.`);
        const audioItem = located.item;
        assert(resolveBuiltinFieldDriver(project, composition, audioItem.animations, audioScalarDriverSpecs[fieldId], undefined, itemClock(audioItem)) === undefined,
          `NLE Inspector field ${sectionId}.${fieldId} is driven by animation; remove its animation before editing.`);
        if (fieldId === "gain") {
          assert(typeof value === "number" && Number.isFinite(value), "NLE Inspector audio gain requires a finite dB number.");
          const nextGain = audioDbToLinear(value);
          const { gain: _old, ...rest } = audioItem;
          const nextItem: NleAudioItem = nextGain === 1 ? rest : { ...rest, gain: nextGain };
          return { commands: [{ kind: "audio-item.replace", item: nextItem }] };
        }
        if (fieldId === "pan") {
          assert(typeof value === "number" && Number.isFinite(value) && value >= -100 && value <= 100,
            "NLE Inspector audio pan requires a number in [-100, 100].");
          const rounded = Math.round(value);
          const nextPan = rounded === 0 ? 0 : Math.max(-1, Math.min(1, Number((rounded / 100).toFixed(4))));
          const { pan: _old, ...rest } = audioItem;
          const nextItem: NleAudioItem = nextPan === 0 ? rest : { ...rest, pan: nextPan };
          return { commands: [{ kind: "audio-item.replace", item: nextItem }] };
        }
        if (fieldId === "audioStream") {
          assert(audioItem.source === "media", `NLE Audio Item ${id} has no media audio streams.`);
          assert(typeof value === "string", "NLE Inspector audioStream requires a stream index string.");
          const { audioStream: _old, ...rest } = audioItem;
          if (value === "") {
            return { commands: [{ kind: "audio-item.replace", item: rest }] };
          }
          const streamIndex = Number(value);
          assert(Number.isSafeInteger(streamIndex) && streamIndex >= 0,
            "NLE Inspector audioStream must be a non-negative integer index.");
          return { commands: [{ kind: "audio-item.replace", item: { ...rest, audioStream: streamIndex } }] };
        }
        throw new Error(`Unknown NLE Inspector Audio field: ${fieldId}.`);
      }
      if (sectionId === nlePictureInspectorSections.timing) {
        assert(located.medium === "picture" && located.item.kind === "present",
          `NLE Item ${id} has no Picture timing.`);
        const pictureItem = located.item;
        if (fieldId === "posterize") {
          assert(typeof value === "string", "NLE Inspector posterize requires a rate string.");
          let nextPosterize: TemporalRate | undefined;
          if (value !== "") {
            const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(value);
            assert(match !== null, `Invalid NLE Inspector posterize rate: ${value}.`);
            const numerator = Number(match[1]);
            const denominator = Number(match[2]);
            assert(Number.isSafeInteger(numerator) && Number.isSafeInteger(denominator),
              `Invalid NLE Inspector posterize rate: ${value}.`);
            nextPosterize = { numerator, denominator };
          }
          const nextSourceTime: NleTimeMapping = {
            pieces: structuredClone(pictureItem.sourceTime.pieces),
            ...(nextPosterize === undefined ? {} : { posterize: nextPosterize }),
          };
          return {
            commands: [{
              kind: "picture-item.replace",
              item: {
                ...structuredClone(pictureItem),
                sourceTime: nextSourceTime,
              },
            }],
          };
        }
        if (fieldId === "reconstruction") {
          assert(pictureItem.source === "media", `NLE Item ${id} has no Media reconstruction.`);
          assert(typeof value === "string", "NLE Inspector reconstruction requires a symbol string.");
          const { reconstruction: _old, ...rest } = pictureItem;
          if (value === "") {
            return { commands: [{ kind: "picture-item.replace", item: rest }] };
          }
          const registeredRecon = reconstructions.get(value);
          if (registeredRecon !== undefined && registeredRecon.kind !== "nearest") {
            return {
              commands: [{
                kind: "picture-item.replace",
                item: {
                  ...rest,
                  reconstruction: {
                    using: registeredRecon.operator,
                    parameters: {},
                  },
                },
              }],
            };
          }
          throw new Error(`Unsupported NLE Inspector reconstruction: ${value}.`);
        }
        throw new Error(`Unknown NLE Inspector Picture timing field: ${fieldId}.`);
      }
      if (sectionId === nlePictureInspectorSections.adjust) {
        assert(located.medium === "picture" && located.item.kind === "adjust",
          `NLE Item ${id} is not an Adjust Item.`);
        const adjustItem = located.item;
        assert(resolveBuiltinFieldDriver(project, composition, adjustItem.animations, adjustDriverSpecs[fieldId], undefined, itemClock(adjustItem)) === undefined,
          `NLE Inspector field ${sectionId}.${fieldId} is driven by animation; remove its animation before editing.`);
        if (fieldId === "opacity") {
          assert(typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100,
            "NLE Inspector adjust opacity requires a percentage in [0, 100].");
          const nextOpacity = value / 100;
          const { opacity: _old, ...rest } = adjustItem;
          const nextItem: NleAdjustItem = nextOpacity === 1 ? rest : { ...rest, opacity: nextOpacity };
          return { commands: [{ kind: "picture-item.replace", item: nextItem }] };
        }
        if (fieldId === "blendMode") {
          assert(typeof value === "string" && nlePictureBlendModes.includes(value as NlePictureBlendMode),
            "NLE Inspector adjust blendMode is invalid.");
          const { blendMode: _old, ...rest } = adjustItem;
          const nextItem: NleAdjustItem = value === "normal" ? rest : { ...rest, blendMode: value as NlePictureBlendMode };
          return { commands: [{ kind: "picture-item.replace", item: nextItem }] };
        }
        if (fieldId === "mask") {
          assertEffectMaskEdit(value, `NLE Inspector adjust ${id} mask`);
          const nextMask = applyEffectMaskEdit(
            project,
            composition,
            adjustItem.mask,
            value,
            adjustItem.duration,
            `NLE Inspector adjust ${id} mask`,
            located.hostSignalId,
          );
          return { commands: [{ kind: "picture-item.replace", item: withUpdatedMask(adjustItem, nextMask) }] };
        }
        throw new Error(`Unknown NLE Inspector Adjust field: ${fieldId}.`);
      }
      if (sectionId.startsWith(nlePictureProcessMaskSectionPrefix) && fieldId === "mask") {
        assert(located.medium === "picture", `NLE Item ${id} is not a Picture Item.`);
        const processId = sectionId.slice(nlePictureProcessMaskSectionPrefix.length);
        const processes = located.item.kind === "adjust" ? located.item.processes : (located.item.picture.processes ?? []);
        const process = processes.find(candidate => candidate.id === processId);
        assert(process !== undefined, `Unknown NLE Picture Process ${processId} on Item ${id}.`);
        assertEffectMaskEdit(value, `NLE Inspector process ${processId} mask`);
        const nextMask = applyEffectMaskEdit(
          project,
          composition,
          process.mask,
          value,
          processScopeDuration(located.item, process),
          `NLE Inspector process ${processId} mask`,
          located.hostSignalId,
        );
        return {
          commands: [{
            kind: "picture-process.replace",
            item: id,
            process: withUpdatedMask(process, nextMask),
          }],
        };
      }
      if (sectionId === nlePictureInspectorSections.frame) {
        assert(located.medium === "picture" && located.item.kind === "present", `NLE Item ${id} has no Picture frame.`);
        assert(resolveBuiltinFieldDriver(project, composition, located.item.picture.animations, pictureFrameDriverSpecs[fieldId], undefined, itemClock(located.item)) === undefined,
          `NLE Inspector field ${sectionId}.${fieldId} is driven by animation; remove its animation before editing.`);
        if (fieldId === "width" || fieldId === "height" || fieldId === "contentX" || fieldId === "contentY") {
          assert(typeof value === "number" && Number.isFinite(value),
            `NLE Inspector frame ${fieldId} requires a finite number.`);
          return planNleSpatialEdit(project, id, { kind: "frame.update", fields: { [fieldId]: value } });
        }
        if (fieldId === "fit") {
          assert(value === "fill" || value === "contain" || value === "cover", "NLE Inspector fit is invalid.");
          return planNleSpatialEdit(project, id, { kind: "fit.set", fit: value });
        }
        if (fieldId === "cropLeft" || fieldId === "cropTop" || fieldId === "cropRight" || fieldId === "cropBottom") {
          assert(typeof value === "number" && Number.isFinite(value),
            `NLE Inspector frame ${fieldId} requires a percentage.`);
          return planNleSpatialEdit(project, id, { kind: "frame.update", fields: { [fieldId]: value / 100 } });
        }
        throw new Error(`Unknown NLE Inspector Picture frame field: ${fieldId}.`);
      }
      if (sectionId === nlePictureInspectorSections.transform) {
        assert(located.medium === "picture" && located.item.kind === "present",
          `NLE Item ${id} has no Picture transform.`);
        const pictureItem = located.item;
        assert(resolveBuiltinFieldDriver(project, composition, pictureItem.picture.animations, pictureTransformDriverSpecs[fieldId], undefined, itemClock(pictureItem)) === undefined,
          `NLE Inspector field ${sectionId}.${fieldId} is driven by animation; remove its animation before editing.`);
        if (fieldId === "x" || fieldId === "y" || fieldId === "z"
          || fieldId === "rotationX" || fieldId === "rotationY" || fieldId === "rotationZ") {
          assert(typeof value === "number" && Number.isFinite(value),
            `NLE Inspector transform ${fieldId} requires a finite number.`);
          return planNleSpatialEdit(project, id, {
            kind: "transform.update", fields: { [fieldId]: value },
          });
        }
        if (fieldId === "perspective") {
          assert(typeof value === "number" && Number.isFinite(value) && value > 0,
            "NLE Inspector transform perspective requires a positive number.");
          return planNleSpatialEdit(project, id, {
            kind: "transform.update", fields: { perspective: value },
          });
        }
        if (fieldId === "backfaceVisible") {
          assert(typeof value === "boolean", "NLE Inspector backfaceVisible requires a boolean.");
          return planNleSpatialEdit(project, id, {
            kind: "transform.update", fields: { backfaceVisible: value },
          });
        }
        if (fieldId === "scaleX" || fieldId === "scaleY") {
          assert(typeof value === "number" && Number.isFinite(value) && value > 0,
            `NLE Inspector transform ${fieldId} requires a positive percentage.`);
          return planNleSpatialEdit(project, id, {
            kind: "transform.update", fields: { [fieldId]: value / 100 },
          });
        }
        if (fieldId === "anchorX" || fieldId === "anchorY") {
          assert(typeof value === "number" && Number.isFinite(value),
            `NLE Inspector transform ${fieldId} requires a finite percentage.`);
          return planNleSpatialEdit(project, id, {
            kind: "transform.update", fields: { [fieldId]: value / 100 },
          });
        }
        if (fieldId === "mirrored") {
          assert(typeof value === "boolean", "NLE Inspector mirrored requires a boolean.");
          return planNleSpatialEdit(project, id, {
            kind: "transform.update", fields: { mirrored: value },
          });
        }
        if (fieldId === "parent") {
          assert(typeof value === "string", "NLE Inspector transform parent requires a Rig Track ID string.");
          if (value === "") {
            const { parent: _old, ...restTransform } = pictureItem.picture.transform ?? {};
            return planNleSpatialEdit(project, id, {
              kind: "transform.replace",
              transform: Object.keys(restTransform).length === 0 ? null : restTransform,
            });
          }
          assert((composition.picture.rigs ?? []).some(rig => rig.id === value),
            `Unknown NLE Picture Rig Track ${value} in Composition ${composition.id}.`);
          return planNleSpatialEdit(project, id, {
            kind: "transform.update", fields: { parent: value },
          });
        }
        if (fieldId === "opacity") {
          assert(typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 100,
            "NLE Inspector opacity requires a percentage in [0, 100].");
          const nextOpacity = value / 100;
          const { opacity: _old, ...rest } = pictureItem.picture;
          const picture = nextOpacity === 1 ? rest : { ...rest, opacity: nextOpacity };
          return { commands: [{ kind: "picture-item.replace", item: { ...pictureItem, picture } as NlePicturePresentItem }] };
        }
        if (fieldId === "blendMode") {
          assert(typeof value === "string" && nlePictureBlendModes.includes(value as NlePictureBlendMode),
            "NLE Inspector blendMode is invalid.");
          const { blendMode: _old, ...rest } = pictureItem.picture;
          const picture = value === "normal" ? rest : { ...rest, blendMode: value as NlePictureBlendMode };
          return { commands: [{ kind: "picture-item.replace", item: { ...pictureItem, picture } as NlePicturePresentItem }] };
        }
        if (fieldId === "motionBlur") {
          assert(typeof value === "boolean", "NLE Inspector motionBlur requires a boolean.");
          const { motionBlur: _old, ...rest } = pictureItem.picture;
          const picture = value ? { ...rest, motionBlur: pictureItem.picture.motionBlur ?? {} } : rest;
          return { commands: [{ kind: "picture-item.replace", item: { ...pictureItem, picture } as NlePicturePresentItem }] };
        }
        if (fieldId === "shutterAngle") {
          assert(typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 360,
            "NLE Inspector shutterAngle must be in (0, 360].");
          const current = pictureItem.picture.motionBlur ?? {};
          const nextBlur: NlePictureMotionBlur = {
            ...(value === DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE ? {} : { shutterAngle: value }),
            ...(current.anchor === undefined || current.anchor === "centered" ? {} : { anchor: current.anchor }),
          };
          return { commands: [{ kind: "picture-item.replace", item: { ...pictureItem, picture: { ...pictureItem.picture, motionBlur: nextBlur } } as NlePicturePresentItem }] };
        }
        if (fieldId === "shutterAnchor") {
          assert(typeof value === "string" && nlePictureMotionBlurAnchors.includes(value as NlePictureMotionBlurAnchor),
            "NLE Inspector shutterAnchor is invalid.");
          const current = pictureItem.picture.motionBlur ?? {};
          const nextBlur: NlePictureMotionBlur = {
            ...(current.shutterAngle === undefined || current.shutterAngle === DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE
              ? {} : { shutterAngle: current.shutterAngle }),
            ...(value === "centered" ? {} : { anchor: value as NlePictureMotionBlurAnchor }),
          };
          return { commands: [{ kind: "picture-item.replace", item: { ...pictureItem, picture: { ...pictureItem.picture, motionBlur: nextBlur } } as NlePicturePresentItem }] };
        }
        throw new Error(`Unknown NLE Inspector Picture field: ${fieldId}.`);
      }
      const packageSection = packageSections(project, editing, id)
        .find((entry) => entry.section.id === sectionId);
      assert(packageSection !== undefined, `Unknown NLE Inspector section: ${sectionId}.`);
      return planSectionFieldEdit(packageSection, sectionId, fieldId, value);
    },
    planRowAction(project, editing, target, address) {
      const section = resolveEditableHostSection(project, editing, target, address.section);
      assert(section?.editable === true, `NLE Inspector section ${address.section} is not editable in this session.`);
      const collection = section.draft.collections?.find(entry => entry.id === address.collection);
      const actions = address.row === null ? collection?.actions : collection?.rows.find(row => row.id === address.row)?.actions;
      const action = actions?.find(entry => entry.id === address.action);
      assert(action !== undefined, `Unknown NLE Inspector action ${address.action} on row ${address.row}.`);
      return planPackageEdit(section, action.operation());
    },
    planListEdit(project, editing, target, { section: sectionId, collection: collectionId, edit }) {
      const section = resolveEditableHostSection(project, editing, target, sectionId);
      const collection = section?.draft.collections?.find(entry => entry.id === collectionId);
      assert(section?.editable === true && collection?.listEdits !== undefined,
        `NLE Inspector list ${sectionId}.${collectionId} is read-only or unavailable.`);
      assert(edit !== null && typeof edit === "object" && !Array.isArray(edit), "NLE Inspector list edit is invalid.");
      const fields = Object.keys(edit);
      const hasRow = (row: unknown) => typeof row === "string" && collection.rows.some(entry => entry.id === row);
      if (edit.kind === "append") {
        assert(fields.length === 1, "NLE Inspector list append is invalid.");
      } else if (edit.kind === "remove") {
        assert(fields.length === 2 && hasRow(edit.row) && collection.rows.length > 1,
          "NLE Inspector list removal requires a current row and must keep at least one row.");
      } else {
        assert(edit.kind === "move" && fields.length === 3 && hasRow(edit.row)
          && (edit.before === null || (edit.before !== edit.row && hasRow(edit.before))),
        "NLE Inspector list move requires a current row and a distinct destination.");
      }
      return planPackageEdit(section, collection.listEdits.operation(edit));
    },
    planCurveEdit(project, editing, target, { section: sectionId, curve: curveId, edit }) {
      const section = resolveEditableHostSection(project, editing, target, sectionId);
      const plot = section?.draft.curvePlot;
      assert(section?.editable === true && plot?.operation !== undefined, `NLE Inspector curve plot ${sectionId} is read-only.`);
      const curve = plot.curves.find(candidate => candidate.id === curveId);
      assert(curve !== undefined, `Unknown NLE Inspector curve ${curveId}.`);
      assert(edit !== null && typeof edit === "object" && !Array.isArray(edit), "NLE Inspector curve edit is invalid.");
      const fields = Object.keys(edit);
      if (edit.kind === "insert" || edit.kind === "move") {
        assert(fields.length === 4 && typeof edit.point === "string" && edit.point.length > 0
          && unitCoordinate(edit.x) && curveOutput(edit.y, curve.offset),
          "NLE Inspector curve edit requires coordinates within the curve bounds.");
      } else {
        assert((edit.kind === "remove" && fields.length === 2) || (edit.kind === "reset" && fields.length === 1),
          "NLE Inspector curve edit is invalid.");
      }
      if (edit.kind === "move" || edit.kind === "remove") {
        const index = curve.points.findIndex(point => point.id === edit.point);
        assert(index >= 0, `Unknown NLE Inspector curve point ${edit.point}.`);
        const endpoint = index === 0 || index === curve.points.length - 1;
        assert(!endpoint || (edit.kind === "move" && edit.x === curve.points[index]!.x),
          "NLE Inspector curve endpoints stay at their original X positions.");
      }
      if (edit.kind === "insert") {
        assert(curve.points.length < plot.maximumPoints, "NLE Inspector curve is full.");
        assert(!curve.points.some(point => point.id === edit.point), `NLE Inspector curve point ${edit.point} already exists.`);
      }
      return planPackageEdit(section, plot.operation(curveId, edit));
    },
    planWheelEdit(project, editing, target, sectionId, edit) {
      const section = resolveEditableHostSection(project, editing, target, sectionId);
      const wheels = section?.draft.colorWheels;
      assert(section?.editable === true && wheels?.operation !== undefined,
        `NLE Inspector color wheels ${sectionId} are read-only.`);
      assert(edit !== null && typeof edit === "object" && !Array.isArray(edit), "NLE Inspector color wheel edit is invalid.");
      const fields = Object.keys(edit).length;
      if (edit.kind === "amount") {
        assert(fields === 2 && unitCoordinate(edit.value), "NLE Inspector color wheel amount is invalid.");
      } else {
        assert(wheels.wheels.some(wheel => wheel.id === edit.wheel), `Unknown NLE Inspector color wheel ${edit.wheel}.`);
        assert(edit.kind === "offset" && fields === 4
          && signedOffset(edit.a, wheels.offsetMaximum) && signedOffset(edit.b, wheels.offsetMaximum)
          || edit.kind === "lightness" && fields === 3 && signedOffset(edit.value, wheels.lightnessMaximum)
          || edit.kind === "reset" && fields === 2, "NLE Inspector color wheel edit is invalid.");
      }
      return planPackageEdit(section, wheels.operation(edit));
    },
  };
}
