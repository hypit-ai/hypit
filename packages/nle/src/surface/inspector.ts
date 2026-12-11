import { assertProjectRelativePath, negotiateLocale, readProjectFontSource } from "@hypit/project";
import { resolveNleItemTitle } from "./item-title.js";
import { nleTransitionMaximumDuration } from "../transition-cut.js";
import { findNleComposition } from "../project.js";
import type { NleEditingContext } from "./types.js";
import type { PackageSymbol } from "../implementation.js";
import { parameterRecordOptions, parameterRecordUseCounts, planNleParameterSource, resolveNleComponentItem, resolveNleProcess, resolveNleTransition } from "../managed-parameters.js";
import { assertExactTemporalValue, compareExactTemporalValues, exactTemporalRational,
  type ExactTemporalValue, type TemporalRate } from "@hypit/temporal/algebra";
import { nleProcessControlDuration } from "../process-time.js";
import { planNleSpatialEdit } from "../spatial-authoring.js";
import { indexNleProject } from "../indexing.js";
import { DEFAULT_NLE_PERSPECTIVE } from "../picture.js";
import {
  resolveNlePictureLayout,
} from "../project.js";
import { defaultNleAudioBusId, nlePictureBlendModes, type NleAssetReference, type NleAudioBus, type NleAudioBusProcess, type NleAudioItem, type NleAudioItemProcess, type NleAudioTrack, type NleAudioTrackProcess, type NleComponentItem, type NleComposition, type NleItem, type NleOperatorAdjustItem, type NleParameterGroup, type NlePictureBlendMode, type NlePictureItem, type NlePicturePresentItem, type NlePictureProcess, type NlePictureTrack, type NlePictureTransition, type NleProcess, type NleProject } from "../types.js";
import type { NleComponentDefinitions } from "./component-definition.js";
import type { NleTransaction } from "../transaction.js";
import type {
  NleAuthoringHost,
  NleComponentAuthoringContext,
  NleProcessAddress,
  NleProcessAuthoringContext,
  NleTransitionAuthoringContext,
} from "./authoring.js";
import { assertContributionOwner, packageSymbolKey } from "./symbol.js";
import { isNleInspectorButtonIcon, nlePictureInspectorSections } from "./projection-types.js";
import type {
  NleAudioMixInspectorScene,
  NleInspectorAudioBus,
  NleInspectorAudioBusInput,
  NleInspectorColorWheelEdit,
  NleInspectorCurve,
  NleInspectorCurveEdit,
  NleInspectorCurvePlot,
  NleInspectorFieldDraft,
  NleInspectorListEdit,
  NleInspectorProcess,
  NleInspectorScene,
  NleInspectorSection,
  NleInspectorFormDraft,
  NleInspectorOperatorDraft,
  NleInspectorTextEdit,
  NleInspectorEditValue,
  NleInspectorTimeRange,
  NleInspectorValue,
  NleTimelineItemObservation,
  NleTrackInspectorScene,
  NleTransitionInspectorScene,
} from "./projection-types.js";

export const nleInspectorPresentationContributionKind = "hypit.nle-inspector-presentation";

export type NleInspectorText = ((key: string, fallback: string) => string) & { readonly locale?: string };
export type NleInspectorPackageMessage = (packageName: string, locale: string | undefined, key: string, fallback: string) => string;

export type NleInspectorComponentPresentation = {
  readonly component: PackageSymbol;
  readonly title: string;
  readonly titleMessage?: string;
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
  readonly processTitle?: (process: NleProcess, text: NleInspectorText) => string;
  readonly project?: (context: NleProcessAuthoringContext, text: NleInspectorText) => NleInspectorOperatorDraft;
};

export type NleInspectorTransitionPresentation = {
  readonly operator: PackageSymbol;
  readonly title: string;
  readonly titleMessage?: string;
  readonly project?: (context: NleTransitionAuthoringContext, text: NleInspectorText) => Omit<NleInspectorFormDraft, "collections" | "curvePlot" | "colorWheels">;
};

export type NleInspectorPresentationContribution = {
  readonly kind: typeof nleInspectorPresentationContributionKind;
  readonly package: string;
  readonly components: readonly NleInspectorComponentPresentation[];
  readonly operators: readonly NleInspectorOperatorPresentation[];
  readonly transitions?: readonly NleInspectorTransitionPresentation[];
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
    item: string,
    address: { readonly section: string; readonly collection: string; readonly row: string | null; readonly action: string },
  ) => NleTransaction;
  readonly planListEdit: (
    project: NleProject,
    editing: NleEditingContext,
    item: string,
    address: { readonly section: string; readonly collection: string; readonly edit: NleInspectorListEdit },
  ) => NleTransaction;
  readonly planCurveEdit: (
    project: NleProject,
    editing: NleEditingContext,
    item: string,
    address: { readonly section: string; readonly curve: string; readonly edit: NleInspectorCurveEdit },
  ) => NleTransaction;
  readonly planWheelEdit: (
    project: NleProject, editing: NleEditingContext, item: string, section: string, edit: NleInspectorColorWheelEdit,
  ) => NleTransaction;
  readonly itemTitle: (item: NleItem, locale?: string) => string | undefined;
  readonly transitionTitle: (transition: NlePictureTransition, locale?: string) => string;
  readonly transitionScene: (project: NleProject, editing: NleEditingContext, transition: string, locale?: string) => NleTransitionInspectorScene;
  readonly planTransitionEdit: (
    project: NleProject, editing: NleEditingContext, transition: string, section: string, field: string, value: NleInspectorValue,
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

const controls = new Set(["readout", "text", "multiline", "number", "boolean", "select", "color", "font-stack", "managed-parameter", "media-input", "asset-input", "exact-time", "exact-time-range"]);
const assetKinds = new Set(["image", "video", "audio", "lut", "font", "lottie", "model-3d", "data"]);
const curveInputs = new Set(["lightness", "red", "green", "blue", "hue", "saturation"]);
const formKeys = new Set(["fields", "pairs", "toggleRows", "groups", "collections", "curvePlot", "colorWheels"]);
const inspectorMessages = {
  "zh-CN": {
    "frame": "定格", "frame.asset": "素材", "frame.sample": "源取样时间",
    "placement": "画面布局", "width": "宽度", "height": "高度", "scaleX": "缩放 X", "scaleY": "缩放 Y", "rotation": "旋转",
    "rotationX": "X 旋转", "rotationY": "Y 旋转", "perspective": "透视距离", "backfaceVisible": "显示背面", "anchorX": "锚点 X", "anchorY": "锚点 Y",
    "mirrored": "镜像", "fit": "适配方式", "fit.fill": "拉伸填满", "fit.contain": "等比适应",
    "fit.cover": "等比铺满", "contentX": "内容水平对齐", "contentY": "内容垂直对齐", "opacity": "不透明度", "blend": "混合模式",
    "blend.normal": "正常", "blend.multiply": "正片叠底", "blend.screen": "滤色", "blend.overlay": "叠加", "blend.darken": "变暗",
    "blend.lighten": "变亮", "blend.add": "线性减淡 (相加)", "blend.difference": "差值", "blend.soft-light": "柔光",
    "blend.hard-light": "强光", "blend.hue": "色相", "blend.saturation": "饱和度", "blend.color": "颜色", "blend.luminosity": "明度",
    "blend.source-atop": "剪贴蒙版 (保留底层透明)", "blend.stencil-alpha": "模板 Alpha", "blend.silhouette-alpha": "轮廓镂空 Alpha",
    "blend.stencil-luma": "模板亮度", "blend.silhouette-luma": "轮廓镂空亮度",
    "crop": "裁剪", "crop.left": "左侧", "crop.top": "上侧", "crop.right": "右侧", "crop.bottom": "下侧", "audioBus.master": "主输出",
  },
  "zh-TW": {
    "frame": "定格", "frame.asset": "素材", "frame.sample": "來源取樣時間",
    "placement": "畫面版面", "width": "寬度", "height": "高度", "scaleX": "縮放 X", "scaleY": "縮放 Y", "rotation": "旋轉",
    "rotationX": "X 旋轉", "rotationY": "Y 旋轉", "perspective": "透視距離", "backfaceVisible": "顯示背面", "anchorX": "錨點 X", "anchorY": "錨點 Y",
    "mirrored": "鏡像", "fit": "適配方式", "fit.fill": "拉伸填滿", "fit.contain": "等比適應",
    "fit.cover": "等比鋪滿", "contentX": "內容水平對齊", "contentY": "內容垂直對齊", "opacity": "不透明度", "blend": "混合模式",
    "blend.normal": "正常", "blend.multiply": "色彩增值", "blend.screen": "濾色", "blend.overlay": "覆蓋", "blend.darken": "變暗",
    "blend.lighten": "變亮", "blend.add": "線性加亮 (相加)", "blend.difference": "差異化", "blend.soft-light": "柔光",
    "blend.hard-light": "強光", "blend.hue": "色相", "blend.saturation": "飽和度", "blend.color": "顏色", "blend.luminosity": "明度",
    "blend.source-atop": "剪裁遮色片 (保留底層透明)", "blend.stencil-alpha": "模板 Alpha", "blend.silhouette-alpha": "輪廓鏤空 Alpha",
    "blend.stencil-luma": "模板亮度", "blend.silhouette-luma": "輪廓鏤空亮度",
    "crop": "裁切", "crop.left": "左側", "crop.top": "上側", "crop.right": "右側", "crop.bottom": "下側", "audioBus.master": "主輸出",
  },
  en: {
    "frame": "Freeze frame", "frame.asset": "Media", "frame.sample": "Source sample time",
    "placement": "Placement", "width": "Width", "height": "Height", "scaleX": "Scale X", "scaleY": "Scale Y", "rotation": "Rotation",
    "rotationX": "Rotate X", "rotationY": "Rotate Y", "perspective": "Perspective", "backfaceVisible": "Backface visible", "anchorX": "Anchor X", "anchorY": "Anchor Y",
    "mirrored": "Mirror", "fit": "Fit", "fit.fill": "Stretch to fill", "fit.contain": "Fit inside",
    "fit.cover": "Fill and crop", "contentX": "Horizontal content alignment", "contentY": "Vertical content alignment",
    "opacity": "Opacity", "blend": "Blend mode", "blend.normal": "Normal", "blend.multiply": "Multiply", "blend.screen": "Screen",
    "blend.overlay": "Overlay", "blend.darken": "Darken", "blend.lighten": "Lighten", "blend.add": "Linear dodge (add)",
    "blend.difference": "Difference", "blend.soft-light": "Soft light", "blend.hard-light": "Hard light",
    "blend.hue": "Hue", "blend.saturation": "Saturation", "blend.color": "Color", "blend.luminosity": "Luminosity",
    "blend.source-atop": "Source atop (clipping)", "blend.stencil-alpha": "Stencil alpha", "blend.silhouette-alpha": "Silhouette alpha",
    "blend.stencil-luma": "Stencil luma", "blend.silhouette-luma": "Silhouette luma", "crop": "Crop",
    "crop.left": "Left", "crop.top": "Top", "crop.right": "Right", "crop.bottom": "Bottom", "audioBus.master": "Master",
  },
  ja: {
    "frame": "フリーズフレーム", "frame.asset": "メディア", "frame.sample": "ソースサンプル時間",
    "placement": "配置", "width": "幅", "height": "高さ", "scaleX": "スケール X", "scaleY": "スケール Y", "rotation": "回転",
    "rotationX": "X 回転", "rotationY": "Y 回転", "perspective": "遠近感", "backfaceVisible": "背面を表示", "anchorX": "アンカー X", "anchorY": "アンカー Y",
    "mirrored": "反転", "fit": "フィット", "fit.fill": "引き伸ばして埋める", "fit.contain": "比率を維持して収める",
    "fit.cover": "比率を維持して埋める", "contentX": "コンテンツ水平位置", "contentY": "コンテンツ垂直位置",
    "opacity": "不透明度", "blend": "描画モード", "blend.normal": "通常", "blend.multiply": "乗算", "blend.screen": "スクリーン",
    "blend.overlay": "オーバーレイ", "blend.darken": "比較 (暗)", "blend.lighten": "比較 (明)", "blend.add": "覆い焼きリニア (加算)",
    "blend.difference": "差の絶対値", "blend.soft-light": "ソフトライト", "blend.hard-light": "ハードライト",
    "blend.hue": "色相", "blend.saturation": "彩度", "blend.color": "カラー", "blend.luminosity": "輝度",
    "blend.source-atop": "クリッピング (下層透過保持)", "blend.stencil-alpha": "ステンシルアルファ", "blend.silhouette-alpha": "シルエットアルファ",
    "blend.stencil-luma": "ステンシルルミナンス", "blend.silhouette-luma": "シルエットルミナンス", "crop": "クロップ",
    "crop.left": "左", "crop.top": "上", "crop.right": "右", "crop.bottom": "下", "audioBus.master": "マスター",
  },
  ko: {
    "frame": "정지 프레임", "frame.asset": "미디어", "frame.sample": "소스 샘플 시간",
    "placement": "배치", "width": "너비", "height": "높이", "scaleX": "크기 X", "scaleY": "크기 Y", "rotation": "회전",
    "rotationX": "X 회전", "rotationY": "Y 회전", "perspective": "원근감", "backfaceVisible": "뒷면 표시", "anchorX": "앵커 X", "anchorY": "앵커 Y",
    "mirrored": "좌우 반전", "fit": "맞춤", "fit.fill": "늘려서 채우기", "fit.contain": "비율에 맞게 맞추기",
    "fit.cover": "채우고 자르기", "contentX": "콘텐츠 수평 정렬", "contentY": "콘텐츠 수직 정렬",
    "opacity": "불투명도", "blend": "블렌드 모드", "blend.normal": "표준", "blend.multiply": "곱하기", "blend.screen": "스크린",
    "blend.overlay": "오버레이", "blend.darken": "어둡게", "blend.lighten": "밝게", "blend.add": "선형 닷지 (더하기)",
    "blend.difference": "차이", "blend.soft-light": "소프트 라이트", "blend.hard-light": "하드 라이트",
    "blend.hue": "색조", "blend.saturation": "채도", "blend.color": "색상", "blend.luminosity": "광도",
    "blend.source-atop": "클리핑 (하단 투명도 유지)", "blend.stencil-alpha": "스텐실 알파", "blend.silhouette-alpha": "실루엣 알파",
    "blend.stencil-luma": "스텐실 루마", "blend.silhouette-luma": "실루엣 루마", "crop": "자르기",
    "crop.left": "왼쪽", "crop.top": "위쪽", "crop.right": "오른쪽", "crop.bottom": "아래쪽", "audioBus.master": "마스터",
  },
  es: {
    "frame": "Congelar fotograma", "frame.asset": "Medios", "frame.sample": "Tiempo de muestra",
    "placement": "Posición", "width": "Ancho", "height": "Alto", "scaleX": "Escala X", "scaleY": "Escala Y", "rotation": "Rotación",
    "rotationX": "Rotar X", "rotationY": "Rotar Y", "perspective": "Perspectiva", "backfaceVisible": "Cara posterior visible", "anchorX": "Ancla X", "anchorY": "Ancla Y",
    "mirrored": "Reflejar", "fit": "Ajuste", "fit.fill": "Estirar para rellenar", "fit.contain": "Ajustar dentro",
    "fit.cover": "Rellenar y recortar", "contentX": "Alineación horizontal", "contentY": "Alineación vertical",
    "opacity": "Opacidad", "blend": "Modo de fusión", "blend.normal": "Normal", "blend.multiply": "Multiplicar", "blend.screen": "Trama",
    "blend.overlay": "Superponer", "blend.darken": "Oscurecer", "blend.lighten": "Aclarar", "blend.add": "Sobreexponer lineal (añadir)",
    "blend.difference": "Diferencia", "blend.soft-light": "Luz suave", "blend.hard-light": "Luz fuerte",
    "blend.hue": "Tono", "blend.saturation": "Saturación", "blend.color": "Color", "blend.luminosity": "Luminosidad",
    "blend.source-atop": "Recorte (conservar transparencia)", "blend.stencil-alpha": "Esténcil alfa", "blend.silhouette-alpha": "Silueta alfa",
    "blend.stencil-luma": "Esténcil luma", "blend.silhouette-luma": "Silueta luma", "crop": "Recorte",
    "crop.left": "Izquierda", "crop.top": "Arriba", "crop.right": "Derecha", "crop.bottom": "Abajo", "audioBus.master": "Master",
  },
  fr: {
    "frame": "Arrêt sur image", "frame.asset": "Média", "frame.sample": "Temps d’échantillonnage",
    "placement": "Placement", "width": "Largeur", "height": "Hauteur", "scaleX": "Échelle X", "scaleY": "Échelle Y", "rotation": "Rotation",
    "rotationX": "Rotation X", "rotationY": "Rotation Y", "perspective": "Perspective", "backfaceVisible": "Face arrière visible", "anchorX": "Ancrage X", "anchorY": "Ancrage Y",
    "mirrored": "Miroir", "fit": "Ajustement", "fit.fill": "Étirer pour remplir", "fit.contain": "Adapter à l’intérieur",
    "fit.cover": "Remplir et recadrer", "contentX": "Alignement horizontal", "contentY": "Alignement vertical",
    "opacity": "Opacité", "blend": "Mode de fusion", "blend.normal": "Normal", "blend.multiply": "Produit", "blend.screen": "Superposition",
    "blend.overlay": "Incrustation", "blend.darken": "Obscurcir", "blend.lighten": "Éclaircir", "blend.add": "Densité linéaire (ajout)",
    "blend.difference": "Différence", "blend.soft-light": "Lumière tamisée", "blend.hard-light": "Lumière crue",
    "blend.hue": "Teinte", "blend.saturation": "Saturation", "blend.color": "Couleur", "blend.luminosity": "Luminosité",
    "blend.source-atop": "Masque d’écrêtage", "blend.stencil-alpha": "Pochoir alpha", "blend.silhouette-alpha": "Silhouette alpha",
    "blend.stencil-luma": "Pochoir luma", "blend.silhouette-luma": "Silhouette luma", "crop": "Recadrage",
    "crop.left": "Gauche", "crop.top": "Haut", "crop.right": "Droite", "crop.bottom": "Bas", "audioBus.master": "Master",
  },
  de: {
    "frame": "Standbild", "frame.asset": "Medien", "frame.sample": "Quell-Abtastzeit",
    "placement": "Platzierung", "width": "Breite", "height": "Höhe", "scaleX": "Skalierung X", "scaleY": "Skalierung Y", "rotation": "Drehung",
    "rotationX": "X-Drehung", "rotationY": "Y-Drehung", "perspective": "Perspektive", "backfaceVisible": "Rückseite sichtbar", "anchorX": "Anker X", "anchorY": "Anker Y",
    "mirrored": "Spiegeln", "fit": "Anpassung", "fit.fill": "Strecken", "fit.contain": "Einpassen",
    "fit.cover": "Ausfüllen & beschneiden", "contentX": "Horizontale Ausrichtung", "contentY": "Vertikale Ausrichtung",
    "opacity": "Deckkraft", "blend": "Mischmodus", "blend.normal": "Normal", "blend.multiply": "Multiplizieren", "blend.screen": "Negativ multiplizieren",
    "blend.overlay": "Ineinanderkopieren", "blend.darken": "Abdunkeln", "blend.lighten": "Aufhellen", "blend.add": "Linear abwedeln (Addieren)",
    "blend.difference": "Differenz", "blend.soft-light": "Weiches Licht", "blend.hard-light": "Hartes Licht",
    "blend.hue": "Farbton", "blend.saturation": "Sättigung", "blend.color": "Farbe", "blend.luminosity": "Luminanz",
    "blend.source-atop": "Schnittmaske", "blend.stencil-alpha": "Schablone Alpha", "blend.silhouette-alpha": "Silhouette Alpha",
    "blend.stencil-luma": "Schablone Luminanz", "blend.silhouette-luma": "Silhouette Luminanz", "crop": "Zuschnitt",
    "crop.left": "Links", "crop.top": "Oben", "crop.right": "Rechts", "crop.bottom": "Unten", "audioBus.master": "Master",
  },
  pt: {
    "frame": "Congelar quadro", "frame.asset": "Mídia", "frame.sample": "Tempo de amostra",
    "placement": "Posicionamento", "width": "Largura", "height": "Altura", "scaleX": "Escala X", "scaleY": "Escala Y", "rotation": "Rotação",
    "rotationX": "Rotação X", "rotationY": "Rotação Y", "perspective": "Perspectiva", "backfaceVisible": "Verso visível", "anchorX": "Âncora X", "anchorY": "Âncora Y",
    "mirrored": "Espelhar", "fit": "Ajuste", "fit.fill": "Esticar para preencher", "fit.contain": "Ajustar dentro",
    "fit.cover": "Preencher e cortar", "contentX": "Alinhamento horizontal", "contentY": "Alinhamento vertical",
    "opacity": "Opacidade", "blend": "Modo de mesclagem", "blend.normal": "Normal", "blend.multiply": "Multiplicar", "blend.screen": "Divisão",
    "blend.overlay": "Sobrepor", "blend.darken": "Escurecer", "blend.lighten": "Clarear", "blend.add": "Subexposição linear (adicionar)",
    "blend.difference": "Diferença", "blend.soft-light": "Luz indireta", "blend.hard-light": "Luz direta",
    "blend.hue": "Matiz", "blend.saturation": "Saturação", "blend.color": "Cor", "blend.luminosity": "Luminosidade",
    "blend.source-atop": "Máscara de corte", "blend.stencil-alpha": "Estêncil alfa", "blend.silhouette-alpha": "Silhueta alfa",
    "blend.stencil-luma": "Estêncil luma", "blend.silhouette-luma": "Silhueta luma", "crop": "Corte",
    "crop.left": "Esquerda", "crop.top": "Superior", "crop.right": "Direita", "crop.bottom": "Inferior", "audioBus.master": "Master",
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

function assertFontStack(value: unknown): asserts value is readonly string[] {
  assert(Array.isArray(value), "NLE Inspector font stack requires an ordered list of font sources.");
  for (const source of value) readProjectFontSource(source);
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
    assert(group !== undefined && group !== null && typeof group.id === "string" && Array.isArray(group.keys)
      && value.value === "" && value.operation === undefined && value.fontOperation === undefined && value.textOperation === undefined,
    `${label} requires a component parameter group.`);
  } else assert(value.parameterGroup === undefined, `${label}.parameterGroup requires a managed-parameter control.`);
  if (value.control === "media-input") {
    assert(typeof value.mediaSlot === "string" && value.mediaSlot.length > 0 && value.value === ""
      && value.operation === undefined && value.fontOperation === undefined && value.textOperation === undefined,
    `${label} requires a declared media slot.`);
  } else assert(value.mediaSlot === undefined, `${label}.mediaSlot requires a media-input control.`);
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
  if (value.control === "font-stack") assertFontStack(value.value);
  else if (value.control === "exact-time") assertTime(value.value, label, value.positiveTime);
  else if (value.control === "exact-time-range") assertTimeRange(value.value, label);
  else assert(typeof value.value === "string" || typeof value.value === "boolean"
    || typeof value.value === "number" && Number.isFinite(value.value), `${label}.value is invalid.`);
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

function assertContribution(value: NleInspectorPresentationContribution): void {
  assert(value !== null && typeof value === "object", "NLE Inspector contribution must be an object.");
  for (const key of Object.keys(value)) {
    assert(["kind", "package", "components", "operators", "transitions"].includes(key),
      `Unknown NLE Inspector contribution field: ${key}.`);
  }
  assert(Array.isArray(value.components)
    && Array.isArray(value.operators) && (value.transitions === undefined || Array.isArray(value.transitions)),
    "NLE Inspector contribution declarations must be arrays.");
  assertContributionOwner(value.package, [
    ...value.components.map((entry) => entry.component),
    ...value.operators.map((entry) => entry.operator),
    ...(value.transitions ?? []).map(entry => entry.operator),
  ], "NLE Inspector contribution");
  const keys = new Set<string>();
  for (const entry of value.components) {
    const key = `component:${packageSymbolKey(entry.component)}`;
    assert(!keys.has(key), `NLE Inspector contribution repeats ${key}.`);
    keys.add(key);
    assert(typeof entry.title === "string" && entry.title.trim().length > 0,
      `NLE Inspector ${key} title must be nonempty text.`);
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
    assert(entry.processTitle === undefined || typeof entry.processTitle === "function", `NLE Inspector ${key} Process title is not callable.`);
    assert(entry.project === undefined || typeof entry.project === "function", `NLE Inspector ${key} projector is not callable.`);
  }
  for (const entry of value.transitions ?? []) {
    const key = `transition:${packageSymbolKey(entry.operator)}`;
    assert(!keys.has(key), `NLE Inspector contribution repeats ${key}.`);
    keys.add(key);
    assert(typeof entry.title === "string" && entry.title.trim().length > 0,
      `NLE Inspector ${key} title must be nonempty text.`);
    assert(entry.project === undefined || typeof entry.project === "function", `NLE Inspector ${key} projector is not callable.`);
  }

}

export function createNleInspectorPresentationContribution(value: {
  readonly package: string;
  readonly components?: readonly NleInspectorComponentPresentation[];
  readonly operators?: readonly NleInspectorOperatorPresentation[];
  readonly transitions?: readonly NleInspectorTransitionPresentation[];
}): NleInspectorPresentationContribution {
  const contribution: NleInspectorPresentationContribution = {
    kind: nleInspectorPresentationContributionKind,
    package: value.package,
    components: [...(value.components ?? [])],
    operators: [...(value.operators ?? [])],
    ...(value.transitions === undefined ? {} : { transitions: [...value.transitions] }),
  };
  assertContribution(contribution);
  return contribution;
}

function frames(value: NleItem["start"], project: NleProject): number {
  const exact = exactTemporalRational(value);
  return Number(exact.numerator) / Number(exact.denominator)
    * project.editRate.numerator / project.editRate.denominator;
}

type LocatedInspectorItem =
  | { readonly medium: "picture"; readonly composition: NleComposition; readonly track: NlePictureTrack; readonly item: NlePictureItem }
  | { readonly medium: "audio"; readonly composition: NleComposition; readonly track: NleAudioTrack; readonly item: NleAudioItem };

function locatedItem(project: NleProject, editing: NleEditingContext, id: string): LocatedInspectorItem {
  const composition = findNleComposition(project, editing.activeComposition);
  for (const track of composition.picture.tracks) {
    const item = track.items.find((candidate) => candidate.id === id);
    if (item !== undefined) return { medium: "picture", composition, track, item };
  }
  for (const track of composition.audio.tracks) {
    const item = track.items.find((candidate) => candidate.id === id);
    if (item !== undefined) return { medium: "audio", composition, track, item };
  }
  throw new Error(`NLE Inspector Item ${id} is not in active Composition ${composition.id}.`);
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
  /** NLE-owned forms plan their own edits; package forms go through package authoring. */
  readonly plan?: (operation: unknown) => NleTransaction;
};

function updateAssetSlotMap(
  current: Readonly<Record<string, NleAssetReference>> | undefined,
  slot: string,
  value: unknown,
): { readonly changed: boolean; readonly assets: Readonly<Record<string, NleAssetReference>> | undefined } {
  assert(typeof value === "string", `NLE Inspector asset-input ${slot} requires a project asset path string.`);
  const trimmed = value.trim();
  if (trimmed === "") {
    if (current?.[slot] === undefined) return { changed: false, assets: current };
    const next: Record<string, NleAssetReference> = { ...current };
    delete next[slot];
    return { changed: true, assets: Object.keys(next).length > 0 ? next : undefined };
  }
  assertProjectRelativePath(trimmed, `NLE Inspector asset-input ${slot}`);
  if (current?.[slot]?.path === trimmed) return { changed: false, assets: current };
  return { changed: true, assets: { ...(current ?? {}), [slot]: { path: trimmed } } };
}

function withUpdatedAssets<T extends { readonly assets?: Readonly<Record<string, NleAssetReference>> }>(
  host: T,
  assets: Readonly<Record<string, NleAssetReference>> | undefined,
): T {
  const { assets: _previous, ...rest } = structuredClone(host);
  return (assets === undefined ? rest : { ...rest, assets: structuredClone(assets) }) as T;
}

function processContexts(
  project: NleProject,
  located: LocatedInspectorItem,
): readonly { context: NleProcessAuthoringContext; address: NleProcessAddress }[] {
  if (located.medium === "picture") {
    const { composition, track, item } = located;
    if (item.kind === "adjust") {
      const resolved = resolveNleProcess(project, item);
      return [{
        context: {
          project, composition, track, item, process: resolved,
          parameters: resolved.parameters,
          scope: { kind: "adjust" },
        },
        address: { kind: "adjust", item: item.id },
      }];
    }
    return (item.picture.processes ?? []).map((process) => {
      const resolved = resolveNleProcess(project, process);
      return {
        context: {
          project, composition, track, item, process: resolved,
          parameters: resolved.parameters,
          scope: { kind: "occurrence" as const, medium: "picture" as const },
        },
        address: {
          kind: "occurrence" as const, item: item.id, medium: "picture" as const, process: process.id,
        },
      };
    });
  }
  const { composition, track, item } = located;
  return (item.processes ?? []).map((process) => {
    const resolved = resolveNleProcess(project, process);
    return {
      context: {
        project, composition, track, item, process: resolved,
        parameters: resolved.parameters,
        scope: { kind: "occurrence" as const, medium: "audio" as const },
      },
      address: {
        kind: "occurrence" as const, item: item.id, medium: "audio" as const, process: process.id,
      },
    };
  });
}

type InspectorFormChrome = { readonly subId?: string; readonly label?: string; readonly collapsed?: true };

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
    assert(typeof entry.label === "string" && entry.label.trim().length > 0,
      `NLE Inspector sub-section ${entry.id} requires a non-empty label.`);
    assert(entry.collapsed === undefined || entry.collapsed === true,
      `NLE Inspector sub-section ${entry.id}.collapsed must be true when present.`);
    seen.add(entry.id);
    const { id: subId, label, collapsed, ...form } = entry;
    return {
      form: form as NleInspectorFormDraft,
      chrome: { subId, label, ...(collapsed === true ? { collapsed: true as const } : {}) },
    };
  });
}

function sceneSection(
  id: string,
  draft: NleInspectorFormDraft,
  owner: NleInspectorSection["owner"],
  editable: boolean,
  editRate: TemporalRate,
  chrome: InspectorFormChrome = {},
  managed?: { readonly project: NleProject; readonly item: NleComponentItem;
    readonly groups: readonly NleParameterGroup[]; readonly writable: boolean;
    readonly mediaSlots: () => ReadonlySet<string> },
  assetEdit?: { readonly writable: boolean; readonly assets?: Readonly<Record<string, NleAssetReference>> | undefined },
): NleInspectorSection {
  assertForm(draft, `NLE Inspector section ${id}`);
  const selectedGroups = new Set<string>();
  const projectActions = (actions: NonNullable<NonNullable<NleInspectorFormDraft["collections"]>[number]["actions"]>) =>
    actions.map(({ id, label, icon }) => ({ id, label, enabled: editable, ...(icon === undefined ? {} : { icon }) }));
  let mediaSlots: ReadonlySet<string> | undefined;
  const projectField = ({ operation, textOperation, fontOperation, timeOperation, timeRangeOperation, parameterGroup, ...field }: NleInspectorFieldDraft) => {
    if (field.mediaSlot !== undefined) {
      mediaSlots ??= managed?.mediaSlots();
      assert(mediaSlots?.has(field.mediaSlot), `NLE Inspector field ${field.id} references undeclared Media slot ${field.mediaSlot}.`);
    }
    if (field.control === "asset-input" && field.assetSlot !== undefined) {
      const boundPath = assetEdit?.assets?.[field.assetSlot]?.path ?? field.value;
      return {
        ...structuredClone(field),
        value: boundPath,
        ...(assetEdit?.writable === true ? { editable: true as const } : {}),
      };
    }
    if (parameterGroup === undefined) return {
      ...structuredClone(field),
      ...(field.timeUnit === "frames" ? { timeEditRate: editRate } : {}),
      ...(editable && (operation !== undefined || textOperation !== undefined || fontOperation !== undefined
        || timeOperation !== undefined || timeRangeOperation !== undefined) ? { editable: true as const } : {}),
    };
    const group = managed?.groups.find(group => group.id === parameterGroup.id);
    assert(managed !== undefined && group !== undefined && !selectedGroups.has(group.id)
      && group.keys.length === parameterGroup.keys.length && group.keys.every(key => parameterGroup.keys.includes(key)),
    `NLE Inspector field ${field.id} requires a matching component parameter group.`);
    selectedGroups.add(group.id);
    const records = parameterRecordOptions(managed.project, managed.item.component, group.id);
    const record = records.find(record => managed.item.parameterRefs?.includes(record.id))?.id ?? null;
    const uses = parameterRecordUseCounts(managed.project);
    return {
      ...structuredClone(field), value: record ?? "",
      parameterSource: { record, options: records.map(({ id, name }) => ({ id, name, uses: uses.get(id) ?? 0 })) },
      ...(managed.writable ? { editable: true as const } : {}),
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
  for (const contribution of contributions) {
    assertContribution(contribution);
    for (const entry of contribution.transitions ?? []) {
      const key = packageSymbolKey(entry.operator);
      assert(!transitions.has(key), `NLE Inspector has multiple Transition presentations for ${key}.`);
      transitions.set(key, entry);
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
    const writable = !editing.lockedTracks.has(located.track.id);
    const sections: ProjectedPackageSection[] = [];
    if (located.medium === "picture" && located.item.kind === "present" && located.item.source === "component") {
      const { composition, track, item } = located;
      const presentation = components.get(packageSymbolKey(item.component));
      const context: NleComponentAuthoringContext = { project, composition, track, item };
      const draft = presentation?.project?.({ ...context, item: resolveNleComponentItem(project, item) }, textFor(item.component, locale));
      const editable = writable && authoring?.hasComponentParameterAuthoring(item.component) === true;
      if (draft !== undefined) {
        sections.push({
          section: sceneSection("component:parameters", draft, { kind: "package", symbol: item.component }, editable, project.editRate, {}, {
            project, item, writable, groups: componentDefinitions?.definition(item.component).parameterGroups ?? [],
            mediaSlots: () => new Set(authoring?.componentMediaInputs(context).map(input => input.slot)),
          }, { writable, assets: item.assets }),
          draft, context, editable, writable,
        });
      }
    }
    for (const { context, address } of processContexts(project, located)) {
      const presentation = operators.get(packageSymbolKey(context.process.operator));
      if (presentation?.project === undefined) continue;
      const symbol = context.process.operator;
      for (const { form: draft, chrome } of formEntries(presentation.project(context, textFor(symbol, locale)))) {
        const scope = address.kind === "adjust"
          ? "adjust"
          : address.kind === "occurrence"
            ? `${address.medium}:${address.process}`
            : address.kind === "track"
              ? `track:${address.process}`
              : `bus:${address.bus}:${address.process}`;
        const id = `operator:${scope}:${chrome.subId ?? "parameters"}`;
        sections.push({
          section: sceneSection(id, draft, { kind: "package", symbol },
            writable && authoring?.hasOperatorParameterAuthoring(symbol) === true, project.editRate, chrome, undefined,
            { writable, assets: context.process.assets }),
          draft,
          context,
          address,
          editable: writable && authoring?.hasOperatorParameterAuthoring(symbol) === true,
          writable,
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

  const planSectionAssetSlotEdit = (
    packageSection: ProjectedPackageSection,
    slot: string,
    value: unknown,
  ): NleTransaction => {
    assert(packageSection.writable === true && packageSection.context !== undefined,
      `NLE Inspector asset-input ${slot} is not editable in this session.`);
    if (packageSection.address === undefined) {
      const componentContext = packageSection.context as NleComponentAuthoringContext;
      const update = updateAssetSlotMap(componentContext.item.assets, slot, value);
      if (!update.changed) return { commands: [] };
      return { commands: [{ kind: "picture-item.replace", item: withUpdatedAssets(componentContext.item, update.assets) }] };
    }
    const processContext = packageSection.context as NleProcessAuthoringContext;
    const address = packageSection.address;
    if (address.kind === "adjust") {
      const adjustItem = processContext.item as NleOperatorAdjustItem;
      const update = updateAssetSlotMap(adjustItem.assets, slot, value);
      if (!update.changed) return { commands: [] };
      return { commands: [{ kind: "picture-item.replace", item: withUpdatedAssets(adjustItem, update.assets) }] };
    }
    if (address.kind === "track") {
      const audioTrack = processContext.track as NleAudioTrack | undefined;
      const authoredProcess = (audioTrack?.processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NleAudioTrackProcess;
      const update = updateAssetSlotMap(authoredProcess.assets, slot, value);
      if (!update.changed) return { commands: [] };
      return {
        commands: [{
          kind: "audio-track-process.replace",
          track: address.track,
          process: withUpdatedAssets(authoredProcess, update.assets),
        }],
      };
    }
    if (address.kind === "bus") {
      const bus = processContext.bus ?? processContext.composition.audio.buses.find(candidate => candidate.id === address.bus);
      assert(bus !== undefined, `Unknown NLE Audio Bus ${address.bus}.`);
      const authoredProcess: NleAudioBusProcess = bus.processes?.find(candidate => candidate.id === address.process) ?? processContext.process;
      const update = updateAssetSlotMap(authoredProcess.assets, slot, value);
      if (!update.changed) return { commands: [] };
      return {
        commands: [{
          kind: "audio-bus.replace",
          composition: address.composition,
          bus: {
            ...structuredClone(bus),
            processes: (bus.processes ?? []).map(candidate =>
              candidate.id === address.process ? withUpdatedAssets(authoredProcess, update.assets) : structuredClone(candidate)),
          },
        }],
      };
    }
    if (address.medium === "picture") {
      const pictureItem = processContext.item as NlePicturePresentItem | undefined;
      const authoredProcess = (pictureItem?.picture.processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NlePictureProcess;
      const update = updateAssetSlotMap(authoredProcess.assets, slot, value);
      if (!update.changed) return { commands: [] };
      return {
        commands: [{
          kind: "picture-process.replace",
          item: address.item,
          process: withUpdatedAssets(authoredProcess, update.assets),
        }],
      };
    }
    const audioItem = processContext.item as NleAudioItem | undefined;
    const authoredProcess = (audioItem?.processes?.find(candidate => candidate.id === address.process) ?? processContext.process) as NleAudioItemProcess;
    const update = updateAssetSlotMap(authoredProcess.assets, slot, value);
    if (!update.changed) return { commands: [] };
    return {
      commands: [{
        kind: "audio-item-process.replace",
        item: address.item,
        process: withUpdatedAssets(authoredProcess, update.assets),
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
    if (field.control === "asset-input" && field.assetSlot !== undefined) {
      return planSectionAssetSlotEdit(packageSection, field.assetSlot, value);
    }
    assert(packageSection.editable, `NLE Inspector section ${sectionId} is not editable in this session.`);
    if (field.control === "exact-time" || field.control === "exact-time-range") {
      return planPackageEdit(packageSection, timeFieldOperation(field, value));
    }
    if (field.control === "font-stack") {
      assert(field.fontOperation !== undefined, `NLE Inspector field ${sectionId}.${fieldId} requires an editable font stack.`);
      assertFontStack(value);
      return planPackageEdit(packageSection, field.fontOperation(value));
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
    return formEntries(presentation.project(context, textFor(symbol, locale))).map(({ form: draft, chrome }) => ({
      section: sceneSection(`operator:${scope}:${chrome.subId ?? "parameters"}`, draft, { kind: "package", symbol }, editable, project.editRate, chrome,
        undefined, { writable, assets: context.process.assets }),
      draft, context, address, editable, writable,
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
    const editable = !editing.lockedTracks.has(track.id);
    const resolved = resolveNleTransition(project, transition);
    const context: NleTransitionAuthoringContext = { project, composition, track, transition: resolved };
    const draft = transitions.get(packageSymbolKey(transition.operator))?.project?.(context, textFor(transition.operator, locale));
    const writeParameters = editable && authoring?.hasTransitionParameterAuthoring(transition.operator) === true;
    const sections = draft === undefined ? []
      : [sceneSection("parameters", draft, { kind: "package", symbol: transition.operator }, writeParameters, project.editRate,
        {}, undefined, { writable: editable, assets: transition.assets })];
    const durationFrames = frames(transition.duration, project);
    const maximumDurationFrames = frames(nleTransitionMaximumDuration(composition, outgoing, incoming), project);
    return { context, authoredTransition: transition, editable, sections, draft, writeParameters, durationFrames, maximumDurationFrames };
  };

  const transitionTitle = (transition: NlePictureTransition, locale?: string): string =>
    titleFor(transition.operator, transitions.get(packageSymbolKey(transition.operator)), locale) ?? transition.operator.symbol;

  return {
    itemTitle(item, locale) {
      if (item.kind === "adjust") {
        return titleFor(item.operator, operators.get(packageSymbolKey(item.operator)), locale);
      }
      if (item.kind === "present" && item.source === "component") {
        return titleFor(item.component, components.get(packageSymbolKey(item.component)), locale);
      }
    },
    transitionTitle,
    transitionScene(project, editing, id, locale) {
      const { context: { track, transition }, editable, sections, durationFrames, maximumDurationFrames } = transitionSections(project, editing, id, locale);
      const title = transitionTitle(transition, locale);
      return {
        id, enabled: transition.enabled !== false,
        title, track: track.id, editable, sections, durationFrames, maximumDurationFrames, operator: transition.operator,
        outgoing: transition.outgoing, incoming: transition.incoming,
      };
    },
    planTransitionEdit(project, editing, id, section, field, value) {
      const { context, authoredTransition, editable, draft, writeParameters } = transitionSections(project, editing, id);
      const selected = section === "parameters" ? draft?.fields.find(candidate => candidate.id === field) : undefined;
      if (selected?.control === "asset-input" && selected.assetSlot !== undefined) {
        assert(editable, `NLE Transition ${id} is not editable in this session.`);
        const update = updateAssetSlotMap(authoredTransition.assets, selected.assetSlot, value);
        if (!update.changed) return { commands: [] };
        return { commands: [{ kind: "picture-transition.replace", transition: withUpdatedAssets(authoredTransition, update.assets) }] };
      }
      assert(writeParameters && authoring !== undefined, `NLE Transition ${id} parameters are not editable in this session.`);
      if (selected?.control === "exact-time" || selected?.control === "exact-time-range") {
        return authoring.planTransitionParameterEdit(context, timeFieldOperation(selected, value));
      }
      assert(selected?.operation !== undefined, `NLE Transition field ${section}.${field} is read-only.`);
      assert(typeof value !== "object", `NLE Transition field ${section}.${field} requires a scalar value.`);
      validateEdit(selected, value);
      return authoring.planTransitionParameterEdit(context, selected.operation(value));
    },
    trackScene(project, editing, trackId, locale) {
      const composition = findNleComposition(project, editing.activeComposition);
      const track = composition.audio.tracks.find(candidate => candidate.id === trackId);
      assert(track !== undefined, `NLE Audio Track ${trackId} is not in active Composition ${composition.id}.`);
      const writable = !editing.lockedTracks.has(track.id);
      const processes = (track.processes ?? []).map((process): NleInspectorProcess => {
        const resolved = resolveNleProcess(project, process);
        const context: NleProcessAuthoringContext = {
          project, composition, track, process: resolved, parameters: resolved.parameters, scope: { kind: "track" },
        };
        const address: NleProcessAddress = { kind: "track", track: track.id, process: process.id };
        const presentation = operators.get(packageSymbolKey(process.operator));
        const sections = projectAudioProcessSections(project, context, address, writable, locale).map(entry => entry.section);
        return {
          medium: "audio",
          id: process.id,
          label: presentation?.processTitle?.(process, textFor(process.operator, locale))
            ?? titleFor(process.operator, presentation, locale) ?? process.operator.symbol,
          enabled: process.enabled,
          editable: writable,
          sections,
        };
      });
      return {
        id: track.id,
        ...(track.name === undefined ? {} : { name: track.name }),
        kind: "audio",
        enabled: track.enabled,
        editable: writable,
        gain: track.gain ?? 1,
        pan: track.pan ?? 0,
        ...(track.audioBus === undefined ? {} : { audioBus: track.audioBus }),
        sends: (track.sends ?? []).map(send => ({
          to: send.to,
          gain: send.gain ?? 1,
          ...(send.animations === undefined ? {} : { animations: send.animations }),
        })),
        processes,
      };
    },
    planTrackProcessEdit(project, editing, trackId, processId, sectionId, fieldId, value) {
      const composition = findNleComposition(project, editing.activeComposition);
      const track = composition.audio.tracks.find(candidate => candidate.id === trackId);
      assert(track !== undefined, `NLE Audio Track ${trackId} is not in active Composition ${composition.id}.`);
      assert(!editing.lockedTracks.has(track.id), `NLE Track ${track.id} in Composition ${composition.id} is locked.`);
      const process = track.processes?.find(candidate => candidate.id === processId);
      assert(process !== undefined, `Unknown NLE Track Process ${processId} on Track ${track.id}.`);
      const resolved = resolveNleProcess(project, process);
      const context: NleProcessAuthoringContext = {
        project, composition, track, process: resolved, parameters: resolved.parameters, scope: { kind: "track" },
      };
      const address: NleProcessAddress = { kind: "track", track: track.id, process: process.id };
      const section = projectAudioProcessSections(project, context, address, true).find(entry => entry.section.id === sectionId);
      assert(section !== undefined, `Unknown NLE Track Inspector section: ${sectionId}.`);
      return planSectionFieldEdit(section, sectionId, fieldId, value);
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
          const sections = projectAudioProcessSections(project, context, address, true, locale).map(entry => entry.section);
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
            ...(busInputs === undefined ? {} : { busInputs }),
            sections,
          };
        });
        const validOutputs = master ? [] : allBusIds.filter(candidate =>
          isAudioBusEdgeAcyclic(declared, { consumer: candidate, producer: id }, { kind: "output", bus: id }));
        const validSendTargets = allBusIds.filter(candidate =>
          isAudioBusEdgeAcyclic(declared, { consumer: candidate, producer: id }, { kind: "send", bus: id, to: candidate }));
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
      const section = projectAudioProcessSections(project, context, address, true).find(entry => entry.section.id === sectionId);
      assert(section !== undefined, `Unknown NLE Audio Mix Inspector section: ${sectionId}.`);
      return planSectionFieldEdit(section, sectionId, fieldId, value);
    },
    scene(project, editing, id, observations = [], locale) {
      const located = locatedItem(project, editing, id);
      const { track, item } = located;
      const writable = !editing.lockedTracks.has(track.id);
      const observedTitle = observations.find((observation) => observation.item === id)?.title;
      const displayedTitle = resolveNleItemTitle(project, item, observedTitle);
      const sections: NleInspectorSection[] = [];
      const t = inspectorText(locale);
      if (located.medium === "picture" && located.item.kind === "present" && located.item.source === "media-frame") {
        const { numerator, denominator } = exactTemporalRational(located.item.sourceTime.pieces[0]!.sourceAtStart);
        const time = denominator === 1n ? String(numerator) : `${numerator}/${denominator}`;
        sections.push({
          id: "nle-source-frame", label: t("frame"), domain: "when", owner: { kind: "nle" },
          fields: [
            { id: "asset", label: t("frame.asset"), control: "readout", value: located.item.asset.path },
            { id: "sample", label: t("frame.sample"), control: "readout", value: `${time} s` },
          ],
        });
      }
      if (located.medium === "picture" && located.item.kind === "present") {
        const layout = resolveNlePictureLayout(located.item.picture.layout);
        sections.push({
          id: nlePictureInspectorSections.placement,
          label: t("placement"),
          domain: "where",
          owner: { kind: "nle" },
          fields: [
            { id: "x", label: "X", control: "number", value: layout.x, step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "y", label: "Y", control: "number", value: layout.y, step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "width", label: t("width"), control: "number", value: layout.width, minimum: 1, step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "height", label: t("height"), control: "number", value: layout.height, minimum: 1, step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "scaleX", label: t("scaleX"), control: "number", value: (layout.scaleX ?? 1) * 100, minimum: 1, unit: "%", step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "scaleY", label: t("scaleY"), control: "number", value: (layout.scaleY ?? 1) * 100, minimum: 1, unit: "%", step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "rotationZ", label: t("rotation"), control: "number", value: layout.rotationZ ?? 0, unit: "°", step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "rotationX", label: t("rotationX"), control: "number", value: layout.rotationX ?? 0, unit: "°", step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "rotationY", label: t("rotationY"), control: "number", value: layout.rotationY ?? 0, unit: "°", step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "perspective", label: t("perspective"), control: "number", value: layout.perspective ?? DEFAULT_NLE_PERSPECTIVE,
              minimum: 100, maximum: 10000, unit: "px", step: 10,
              ...(writable ? { editable: true as const } : {}) },
            { id: "backfaceVisible", label: t("backfaceVisible"), control: "boolean", value: layout.backfaceVisible !== false,
              ...(writable ? { editable: true as const } : {}) },
            { id: "anchorX", label: t("anchorX"), control: "number", value: (layout.anchorX ?? 0.5) * 100, unit: "%", step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "anchorY", label: t("anchorY"), control: "number", value: (layout.anchorY ?? 0.5) * 100, unit: "%", step: 1,
              ...(writable ? { editable: true as const } : {}) },
            { id: "mirrored", label: t("mirrored"), control: "boolean", value: layout.mirrored === true,
              ...(writable ? { editable: true as const } : {}) },
            { id: "fit", label: t("fit"), control: "select", value: layout.fit, options: [
              { value: "fill", label: t("fit.fill") }, { value: "contain", label: t("fit.contain") },
              { value: "cover", label: t("fit.cover") },
            ], ...(writable ? { editable: true as const } : {}) },
            ...(layout.fit === "fill" ? [] : [
              { id: "contentX", label: t("contentX"), control: "number" as const, value: layout.contentX ?? 0.5,
                minimum: 0, maximum: 1, step: 0.01, ...(writable ? { editable: true as const } : {}) },
              { id: "contentY", label: t("contentY"), control: "number" as const, value: layout.contentY ?? 0.5,
                minimum: 0, maximum: 1, step: 0.01, ...(writable ? { editable: true as const } : {}) },
            ]),
            { id: "opacity", label: t("opacity"), control: "number", value: (located.item.picture.opacity ?? 1) * 100,
              minimum: 0, maximum: 100, step: 1, unit: "%", slider: {},
              ...(writable ? { editable: true as const } : {}) },
            { id: "blendMode", label: t("blend"), control: "select", value: located.item.picture.blendMode ?? "normal", options: nlePictureBlendModes
              .map(mode => ({ value: mode, label: t(`blend.${mode}`) })), ...(writable ? { editable: true as const } : {}) },
          ],
        });
        const crop = located.item.picture.crop;
        sections.push({
          id: nlePictureInspectorSections.crop, label: t("crop"), domain: "where", owner: { kind: "nle" },
          fields: (["left", "top", "right", "bottom"] as const).map(edge => ({
            id: edge, label: t(`crop.${edge}`), control: "number",
            value: (crop?.[edge] ?? 0) * 100, unit: "%", minimum: 0, maximum: 100, step: 0.1,
            ...(writable ? { editable: true as const } : {}),
          })),
        });
      }
      const contributed = packageSections(project, editing, id, locale);
      for (const { address, section } of contributed) {
        if (address?.kind === "occurrence") continue;
        sections.push(section);
      }
      const itemProcesses = located.medium === "picture"
        ? (located.item.kind === "present" ? (located.item.picture.processes ?? []) : [])
        : (located.item.processes ?? []);
      const processes = itemProcesses.map((process): NleInspectorScene["processes"][number] => {
        const presentation = operators.get(packageSymbolKey(process.operator));
        return {
          medium: located.medium, id: process.id, label: presentation?.processTitle?.(process, textFor(process.operator, locale))
            ?? titleFor(process.operator, presentation, locale) ?? process.operator.symbol,
          enabled: process.enabled, editable: writable,
          sections: contributed.filter(({ address }) =>
            address?.kind === "occurrence" && address.medium === located.medium && address.process === process.id,
          ).map(entry => entry.section),
          ...(presentation?.processTiming === false || process.controlTime === undefined ? {} : { timing: "edge" in process.controlTime
            ? { edge: process.controlTime.edge, durationFrames: frames(process.controlTime.duration, project) }
            : { edge: "mapping", canAlign: exactTemporalRational(nleProcessControlDuration(process.controlTime)).numerator > 0n } }),
        };
      });
      return { item: id, title: displayedTitle, sections, processes };
    },
    planEdit(project, editing, id, sectionId, fieldId, value) {
      const located = locatedItem(project, editing, id);
      const { composition, track } = located;
      assert(!editing.lockedTracks.has(track.id),
        `NLE Track ${track.id} in Composition ${composition.id} is locked.`);
      if (sectionId === nlePictureInspectorSections.crop) {
        assert(located.medium === "picture" && located.item.kind === "present", `NLE Item ${id} has no Picture to crop.`);
        assert(fieldId === "left" || fieldId === "top" || fieldId === "right" || fieldId === "bottom",
          `Unknown NLE Inspector Crop edge: ${fieldId}.`);
        assert(typeof value === "number", `NLE Inspector Crop ${fieldId} requires a percentage.`);
        const crop = { ...located.item.picture.crop, [fieldId]: value / 100 };
        return planNleSpatialEdit(project, id, { kind: "crop.set", crop: Object.values(crop).every(inset => inset === 0) ? null : crop });
      }
      if (sectionId === nlePictureInspectorSections.placement) {
        assert(located.medium === "picture" && located.item.kind === "present",
          `NLE Item ${id} has no Picture layout.`);
        const pictureItem = located.item;
        const scope = editing.layoutLinkedTracks?.has(track.id) ? "track" : "item";
        if (fieldId === "x" || fieldId === "y" || fieldId === "width" || fieldId === "height"
          || fieldId === "rotationX" || fieldId === "rotationY" || fieldId === "rotationZ"
          || fieldId === "contentX" || fieldId === "contentY") {
          assert(typeof value === "number" && Number.isFinite(value),
            `NLE Inspector layout ${fieldId} requires a finite number.`);
          return planNleSpatialEdit(project, id, {
            kind: "layout.update", fields: { [fieldId]: value },
          }, scope);
        }
        if (fieldId === "perspective") {
          assert(typeof value === "number" && Number.isFinite(value) && value > 0,
            "NLE Inspector layout perspective requires a positive number.");
          return planNleSpatialEdit(project, id, {
            kind: "layout.update", fields: { perspective: value },
          }, scope);
        }
        if (fieldId === "backfaceVisible") {
          assert(typeof value === "boolean", "NLE Inspector backfaceVisible requires a boolean.");
          return planNleSpatialEdit(project, id, {
            kind: "layout.update", fields: { backfaceVisible: value },
          }, scope);
        }
        if (fieldId === "scaleX" || fieldId === "scaleY") {
          assert(typeof value === "number" && Number.isFinite(value) && value > 0,
            `NLE Inspector layout ${fieldId} requires a positive percentage.`);
          return planNleSpatialEdit(project, id, {
            kind: "layout.update", fields: { [fieldId]: value / 100 },
          }, scope);
        }
        if (fieldId === "anchorX" || fieldId === "anchorY") {
          assert(typeof value === "number" && Number.isFinite(value),
            `NLE Inspector layout ${fieldId} requires a finite percentage.`);
          return planNleSpatialEdit(project, id, {
            kind: "layout.update", fields: { [fieldId]: value / 100 },
          }, scope);
        }
        if (fieldId === "mirrored") {
          assert(typeof value === "boolean", "NLE Inspector mirrored requires a boolean.");
          return planNleSpatialEdit(project, id, {
            kind: "layout.update", fields: { mirrored: value },
          }, scope);
        }
        if (fieldId === "fit") {
          assert(value === "fill" || value === "contain" || value === "cover",
            "NLE Inspector fit is invalid.");
          return planNleSpatialEdit(project, id, { kind: "fit.set", fit: value }, scope);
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
        throw new Error(`Unknown NLE Inspector Picture field: ${fieldId}.`);
      }
      const packageSection = packageSections(project, editing, id)
        .find((entry) => entry.section.id === sectionId);
      assert(packageSection !== undefined, `Unknown NLE Inspector section: ${sectionId}.`);
      const sample = packageSection.draft.collections?.find((collection) => collection.sample?.id === fieldId)?.sample;
      const field = sample ?? packageSection.draft.fields.find((candidate) => candidate.id === fieldId)
        ?? packageSection.draft.collections?.flatMap((collection) => collection.rows)
          .flatMap((row) => row.fields).find((candidate) => candidate.id === fieldId);
      assert(field !== undefined, `NLE Inspector field ${sectionId}.${fieldId} is unknown.`);
      if (field.control === "managed-parameter") {
        assert(located.medium === "picture" && located.item.kind === "present" && located.item.source === "component" && field.parameterGroup !== undefined,
          `NLE Item ${id} has no parameter selector for ${fieldId}.`);
        assert(value !== null && typeof value === "object" && "kind" in value
          && Object.keys(value).length === (value.kind === "rename" ? 3 : 2)
          && (value.kind === "select" && (value.record === null || typeof value.record === "string")
            || value.kind === "create" && typeof value.name === "string"
            || value.kind === "rename" && typeof value.record === "string" && typeof value.name === "string"
            || value.kind === "remove" && typeof value.record === "string"), "NLE parameter source edit is invalid.");
        return planNleParameterSource(project, located.item, field.parameterGroup, value);
      }
      if (field.control === "asset-input" && field.assetSlot !== undefined) {
        return planSectionAssetSlotEdit(packageSection, field.assetSlot, value);
      }
      assert(packageSection.editable, `NLE Inspector section ${sectionId} is not editable in this session.`);
      if (field.control === "exact-time" || field.control === "exact-time-range") {
        return planPackageEdit(packageSection, timeFieldOperation(field, value));
      }
      if (field.control === "font-stack") {
        assert(field.fontOperation !== undefined, `NLE Inspector field ${sectionId}.${fieldId} requires an editable font stack.`);
        assertFontStack(value);
        return planPackageEdit(packageSection, field.fontOperation(value));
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
    },
    planRowAction(project, editing, id, address) {
      const { composition, track } = locatedItem(project, editing, id);
      assert(!editing.lockedTracks.has(track.id),
        `NLE Track ${track.id} in Composition ${composition.id} is locked.`);
      const section = packageSections(project, editing, id).find(entry => entry.section.id === address.section);
      assert(section?.editable === true, `NLE Inspector section ${address.section} is not editable in this session.`);
      const collection = section.draft.collections?.find(entry => entry.id === address.collection);
      const actions = address.row === null ? collection?.actions : collection?.rows.find(row => row.id === address.row)?.actions;
      const action = actions?.find(entry => entry.id === address.action);
      assert(action !== undefined, `Unknown NLE Inspector action ${address.action} on row ${address.row}.`);
      return planPackageEdit(section, action.operation());
    },
    planListEdit(project, editing, id, { section: sectionId, collection: collectionId, edit }) {
      const section = packageSections(project, editing, id).find(entry => entry.section.id === sectionId);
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
    planCurveEdit(project, editing, id, { section: sectionId, curve: curveId, edit }) {
      const { composition, track } = locatedItem(project, editing, id);
      assert(!editing.lockedTracks.has(track.id),
        `NLE Track ${track.id} in Composition ${composition.id} is locked.`);
      const section = packageSections(project, editing, id).find(entry => entry.section.id === sectionId);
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
    planWheelEdit(project, editing, id, sectionId, edit) {
      const { composition, track } = locatedItem(project, editing, id);
      assert(!editing.lockedTracks.has(track.id),
        `NLE Track ${track.id} in Composition ${composition.id} is locked.`);
      const section = packageSections(project, editing, id).find(entry => entry.section.id === sectionId);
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
