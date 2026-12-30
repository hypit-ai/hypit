import type { ResolvedMedia } from "@hypit/media";
import type { ProjectAssetKind, ResolvedProjectAsset } from "@hypit/media/asset/service";
import {
  pictureVisualDependencyUrl,
  type PictureAnimatedTrack,
  type PictureRgbTransfer,
  type PictureVisualDependency,
} from "@hypit/picture-program";
import type { AudioAutomationTrack } from "@hypit/picture-program/audio";
import {
  isLocalizedMessageRef,
  normalizeLocaleTag,
  resolveLocalizedLabel,
  resolveLocalizedText,
  type HypitComponentLocalization,
  type HypitComponentModule,
  type LocalizedLabel,
  type SupportedLocale,
} from "@hypit/project";

const sdkFallbackInfoLabels = {
  component: {
    en: "Component", "zh-CN": "组件", "zh-TW": "元件", ja: "コンポーネント", ko: "컴포넌트",
    es: "Componente", fr: "Composant", de: "Komponente", pt: "Componente",
  },
  process: {
    en: "Process", "zh-CN": "处理", "zh-TW": "處理", ja: "処理", ko: "처리",
    es: "Proceso", fr: "Traitement", de: "Verarbeitung", pt: "Processamento",
  },
  transition: {
    en: "Transition", "zh-CN": "转场", "zh-TW": "轉場", ja: "トランジション", ko: "전환",
    es: "Transición", fr: "Transition", de: "Übergang", pt: "Transição",
  },
} as const satisfies Record<string, Record<SupportedLocale, string>>;
import {
  addRational,
  parseExactRationalWire,
  rational,
  rationalToNumber,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  bakeCompiledNleNumberTrack,
  compileNleAnimatedTrack,
  computeCompiledNleNumberBounds,
  computeCompiledNleSpatialBounds,
  evaluateCompiledNleAnimatedTrack,
  evaluateNleEasing,
  type CompiledNleAnimatedTrack,
  type NleAnimatedVec2,
  type NleAnimationMap,
  type NleAssetReference,
  type NleAudioProcessScope,
  type NleCanvas,
  type NleComponentTimelineAppearance,
  type NlePictureFrame,
  type NlePictureMotionBlur,
  type NlePicturePlacement,
  type NlePictureProcessScope,
  type NlePictureRect,
  type NleProcessControlTime,
  type NleProcessScope,
  type ComponentId,
  type NleSourceTimeBounds,
} from "../index.js";
import type {
  NleAudioEffect,
  NleComponentPicture,
  NleComponentScene,
  NleComponentSceneLayer,
  NlePictureCanvasEffect,
  NlePictureInputPortSpec,
  NlePictureMediaInput,
  NlePictureMediaInputTiming,
  NlePictureProcessCapabilities,
  NlePictureProcessEffect,
  NlePictureTransitionEffect,
  NleRenderContribution,
  NleRenderResources,
  NleResolvedPictureInputInfo,
  NleTransitionRenderContext,
} from "../delivery/render-contribution.js";
import { nleRenderContributionKind } from "../delivery/render-contribution.js";
import { resolveFontStack } from "../delivery/text.js";
import {
  nleAuthoringContributionKind,
  nleComponentDefinitionKind,
  nleInspectorPresentationContributionKind,
  type NleAuthoringContribution,
  type NleComponentAuthoring,
  type NleComponentDefinition,
  type NleComponentDefinitionContribution,
  type NleInspectorComponentPresentation,
  type NleInspectorFormDraft,
  type NleInspectorOperatorDraft,
  type NleInspectorOperatorPresentation,
  type NleInspectorPictureInputDeclaration,
  type NleInspectorPresentationContribution,
  type NleInspectorText,
  type NleInspectorTransitionPresentation,
  type NleOperatorParameterAuthoring,
  type NleTransitionAuthoring,
} from "../surface/index.js";
import {
  applySchemaOperation,
  defaultSchemaValues,
  extractSchemaAnimatablePaths,
  extractSchemaDeclaredAssetSlots,
  extractSchemaPictureInputs,
  schemaAnimationAuthoring,
  schemaParameterDescription,
  extractSchemaAssetSlots,
  projectSchemaForm,
  readSchemaValues,
  resolveSchemaParameterGroups,
  validateSchemaAnimations,
  type InferPicturePorts,
  type InferSchema,
  type SdkAssetField,
  type SdkDeclaredPictureInput,
  type SdkGroupField,
  type SdkPicturePortInfo,
  type SdkSchemaShape,
} from "./schema.js";

export type SdkAnimatedContext = {
  /** Pre-compiled SVML `<animate>` tracks attached to this host. */
  readonly tracks: Readonly<Record<string, CompiledNleAnimatedTrack>>;
  /** True when at least one `<animate>` track is present. */
  readonly any: boolean;
  /** True when `path` has an explicit `<animate>` track. */
  readonly has: (path: string) => boolean;
  /** Return selected (or all) compiled `<animate>` tracks for `@hypit/picture-program`. */
  readonly compilePictureParams: (paths?: readonly string[]) => Readonly<Record<string, PictureAnimatedTrack>>;
  /** Conservative `[min, max]` bounds of a numeric property (including cubic-bezier overshoot), falling back to `base`. */
  readonly numberBounds: (path: string, base: number) => { readonly min: number; readonly max: number };
  /** Conservative `[min, max]` bounds for both components of a `vec2` property (supporting whole `vec2` or `.0`/`.1` tracks). */
  readonly vec2Bounds: (path: string, base: readonly [number, number]) => readonly [
    { readonly min: number; readonly max: number },
    { readonly min: number; readonly max: number },
  ];
  /** Convert one numeric property track into an `AudioAutomationTrack`. */
  readonly compileAudioTrack: (path: string) => AudioAutomationTrack | undefined;
  /**
   * Build an FFmpeg filter expression (referencing `{{control:time}}` for `volume` or `{{sendcmd:time}}`
   * for `asendcmd [expr]`) for a numeric animated property.
   */
  readonly audioExpression: (
    path: string,
    base: number,
    options?: { readonly control?: string; readonly target?: "volume" | "sendcmd" },
  ) => string;
};

function formatFfmpegNum(value: number): string {
  if (!Number.isFinite(value) || Object.is(value, -0)) return "0";
  const rounded = Number(value.toPrecision(10));
  return String(rounded);
}

function compileNumberTrackToAudioExpression(
  compiled: CompiledNleAnimatedTrack<number>,
  controlName: string,
  target: "volume" | "sendcmd" = "volume",
): string {
  const wrapClamp = (expr: string): string => {
    let out = expr;
    if (compiled.min !== undefined) out = `max(${formatFfmpegNum(compiled.min)}${comma}${out})`;
    if (compiled.max !== undefined) out = `min(${formatFfmpegNum(compiled.max)}${comma}${out})`;
    return out;
  };
  const kfs = compiled.keyframes;
  if (kfs.length === 1) return formatFfmpegNum(Math.max(compiled.min ?? -Infinity, Math.min(compiled.max ?? Infinity, kfs[0]!.v)));
  const times = kfs.map(kf => rationalToNumber(parseExactRationalWire(kf.t)));
  const first = kfs[0]!;
  const last = kfs[kfs.length - 1]!;
  const firstT = times[0]!;
  const lastT = times[times.length - 1]!;
  const tVar = compiled.loop === undefined || compiled.loop === "continue" ? "ld(7)" : "ld(8)";
  const comma = target === "sendcmd" ? "\\\\," : "\\,";
  const controlRef = target === "sendcmd" ? `{{sendcmd:${controlName}}}` : `{{control:${controlName}}}`;

  const buildPiecewise = (): string => {
    let expr = formatFfmpegNum(last.v);
    for (let i = kfs.length - 2; i >= 0; i -= 1) {
      const left = kfs[i]!;
      const right = kfs[i + 1]!;
      const leftT = times[i]!;
      const rightT = times[i + 1]!;
      const span = rightT - leftT;
      if (span <= 0) continue;
      let segExpr: string;
      if (left.e === "hold") {
        segExpr = formatFfmpegNum(left.v);
      } else if (left.e === undefined || left.e === "linear") {
        const dv = right.v - left.v;
        segExpr = dv === 0
          ? formatFfmpegNum(left.v)
          : `(${formatFfmpegNum(left.v)}+(${formatFfmpegNum(dv)})*((${tVar}-${formatFfmpegNum(leftT)})/${formatFfmpegNum(span)}))`;
      } else {
        // Approximate cubic-bezier segment with 12 piecewise-linear subsegments (max error < 0.001).
        const steps = 12;
        let sub = formatFfmpegNum(right.v);
        for (let s = steps - 1; s >= 0; s -= 1) {
          const u0 = s / steps;
          const u1 = (s + 1) / steps;
          const t0 = leftT + span * u0;
          const t1 = leftT + span * u1;
          const v0 = left.v + (right.v - left.v) * evaluateNleEasing(left.e, u0);
          const v1 = left.v + (right.v - left.v) * evaluateNleEasing(left.e, u1);
          const dv = v1 - v0;
          const dt = t1 - t0;
          const piece = dv === 0 || dt <= 0
            ? formatFfmpegNum(v0)
            : `(${formatFfmpegNum(v0)}+(${formatFfmpegNum(dv)})*((${tVar}-${formatFfmpegNum(t0)})/${formatFfmpegNum(dt)}))`;
          sub = s === steps - 1 ? piece : `if(lt(${tVar}${comma}${formatFfmpegNum(t1)})${comma}${piece}${comma}${sub})`;
        }
        segExpr = sub;
      }
      expr = `if(lt(${tVar}${comma}${formatFfmpegNum(rightT)})${comma}${segExpr}${comma}${expr})`;
    }
    return `if(lte(${tVar}${comma}${formatFfmpegNum(firstT)})${comma}${formatFfmpegNum(first.v)}${comma}${expr})`;
  };

  const span = lastT - firstT;
  const piecewise = buildPiecewise();
  const storeRaw = `st(7${comma}${controlRef})`;
  if (compiled.loop === undefined || span <= 0) {
    return wrapClamp(`(${storeRaw}*0+(${piecewise}))`);
  }
  if (compiled.loop === "cycle") {
    const wrapped = `st(8${comma}if(lte(ld(7)${comma}${formatFfmpegNum(lastT)})${comma}ld(7)${comma}${formatFfmpegNum(firstT)}+mod(ld(7)-${formatFfmpegNum(firstT)}${comma}${formatFfmpegNum(span)})))`;
    return wrapClamp(`(${storeRaw}*0+${wrapped}*0+(${piecewise}))`);
  }
  if (compiled.loop === "pingpong") {
    const phase = `st(9${comma}mod(ld(7)-${formatFfmpegNum(firstT)}${comma}${formatFfmpegNum(2 * span)}))`;
    const wrapped = `st(8${comma}if(lte(ld(7)${comma}${formatFfmpegNum(lastT)})${comma}ld(7)${comma}if(lte(ld(9)${comma}${formatFfmpegNum(span)})${comma}${formatFfmpegNum(firstT)}+ld(9)${comma}${formatFfmpegNum(lastT)}-(ld(9)-${formatFfmpegNum(span)}))))`;
    return wrapClamp(`(${storeRaw}*0+${phase}*0+${wrapped}*0+(${piecewise}))`);
  }
  if (compiled.loop === "offset") {
    const wrapped = `st(8${comma}if(lte(ld(7)${comma}${formatFfmpegNum(lastT)})${comma}ld(7)${comma}${formatFfmpegNum(firstT)}+mod(ld(7)-${formatFfmpegNum(firstT)}${comma}${formatFfmpegNum(span)})))`;
    const delta = last.v - first.v;
    const offsetTerm = delta === 0
      ? "0"
      : `if(gt(ld(7)${comma}${formatFfmpegNum(lastT)})${comma}floor((ld(7)-${formatFfmpegNum(firstT)})/${formatFfmpegNum(span)})*(${formatFfmpegNum(delta)})${comma}0)`;
    return wrapClamp(`(${storeRaw}*0+${wrapped}*0+(${piecewise})+(${offsetTerm}))`);
  }
  // continue
  const lastRat = parseExactRationalWire(last.t);
  const { min: _min, max: _max, ...unclamped } = compiled;
  const slope = evaluateCompiledNleAnimatedTrack(unclamped, addRational(lastRat, rational(1n))) - last.v;
  const contExpr = slope === 0
    ? formatFfmpegNum(last.v)
    : `(${formatFfmpegNum(last.v)}+(${formatFfmpegNum(slope)})*(ld(7)-${formatFfmpegNum(lastT)}))`;
  return wrapClamp(`(${storeRaw}*0+if(gt(ld(7)${comma}${formatFfmpegNum(lastT)})${comma}${contExpr}${comma}${piecewise}))`);
}

function createSdkAnimatedContextFromCompiled(
  compiledMap: Readonly<Record<string, CompiledNleAnimatedTrack>> | undefined,
  durationSeconds?: number,
): SdkAnimatedContext {
  const tracks: Readonly<Record<string, CompiledNleAnimatedTrack>> = compiledMap ?? {};
  const keys = Object.keys(tracks).filter(key => tracks[key] !== undefined);
  const any = keys.length > 0;
  const has = (path: string): boolean => tracks[path] !== undefined;
  const compilePictureParams = (paths?: readonly string[]): Readonly<Record<string, PictureAnimatedTrack>> => {
    const selected = paths ?? keys;
    const result: Record<string, PictureAnimatedTrack> = {};
    for (const path of selected) {
      const track = tracks[path];
      if (track === undefined) continue;
      result[path] = track;
    }
    return result;
  };
  const numberBounds = (path: string, base: number): { readonly min: number; readonly max: number } => {
    const track = tracks[path];
    if (track === undefined || track.type !== "number") return { min: base, max: base };
    return computeCompiledNleNumberBounds(track as CompiledNleAnimatedTrack<number>, durationSeconds);
  };
  const vec2Bounds = (path: string, base: readonly [number, number]) => {
    const whole = tracks[path];
    if (whole !== undefined && whole.type === "vec2") {
      const [xBounds, yBounds] = computeCompiledNleSpatialBounds(whole as CompiledNleAnimatedTrack<NleAnimatedVec2>, durationSeconds);
      return [xBounds!, yBounds!] as const;
    }
    return [
      numberBounds(`${path}.0`, base[0]),
      numberBounds(`${path}.1`, base[1]),
    ] as const;
  };
  const compileAudioTrack = (path: string): AudioAutomationTrack | undefined => {
    const compiled = tracks[path];
    if (compiled === undefined) return undefined;
    if (compiled.type !== "number") {
      throw new Error(`Audio animation "${path}" requires a numeric track.`);
    }
    const baked = bakeCompiledNleNumberTrack(compiled as CompiledNleAnimatedTrack<number>);
    return {
      ...(baked.loop === undefined ? {} : { loop: baked.loop }),
      ...(baked.min === undefined ? {} : { min: baked.min }),
      ...(baked.max === undefined ? {} : { max: baked.max }),
      keyframes: baked.keyframes.map(kf => ({
        time: kf.t,
        value: kf.v,
        ...(kf.e === undefined ? {} : {
          easing: typeof kf.e === "string" ? kf.e : kf.e.cubicBezier,
        }),
      })),
    };
  };
  const audioExpression = (
    path: string,
    base: number,
    options?: { readonly control?: string; readonly target?: "volume" | "sendcmd" },
  ): string => {
    const compiled = tracks[path];
    if (compiled === undefined) return formatFfmpegNum(base);
    if (compiled.type !== "number") {
      throw new Error(`Audio animation "${path}" requires a numeric track.`);
    }
    const baked = bakeCompiledNleNumberTrack(compiled as CompiledNleAnimatedTrack<number>);
    return compileNumberTrackToAudioExpression(
      baked,
      options?.control ?? "time",
      options?.target ?? "volume",
    );
  };
  return { tracks, any, has, compilePictureParams, numberBounds, vec2Bounds, compileAudioTrack, audioExpression };
}

function createSdkAnimatedContext(
  animations: NleAnimationMap | undefined,
  duration: ExactTemporalValue,
): SdkAnimatedContext {
  const compiledMap: Record<string, CompiledNleAnimatedTrack> = {};
  for (const [path, track] of Object.entries(animations ?? {})) {
    if (track === undefined) continue;
    compiledMap[path] = compileNleAnimatedTrack(track, duration);
  }
  const durationSeconds = (Number(duration.ticks) * duration.timeBase.numerator) / duration.timeBase.denominator;
  return createSdkAnimatedContextFromCompiled(compiledMap, durationSeconds);
}

export type SdkDuration = number | ExactTemporalValue;

export type SdkBoundAsset = {
  readonly slot: string;
  readonly kind: ProjectAssetKind;
  readonly path: string;
  readonly mediaType: string;
  readonly size: number;
  readonly media?: ResolvedMedia;
  readonly asMediaInput: (options?: {
    readonly fit?: "fill" | "contain" | "cover";
    readonly timing?: NlePictureMediaInputTiming;
  }) => NlePictureMediaInput;
  readonly asDependency: (id?: string) => {
    readonly url: string;
    readonly dependency: PictureVisualDependency;
  };
  readonly readBytes: () => Uint8Array;
  readonly readText: () => string;
  readonly readJson: <T = unknown>() => T;
  readonly asLut: (amount?: number) => NonNullable<PictureRgbTransfer["lut"]>;
  readonly asFont: (options?: {
    readonly weight?: number;
    readonly style?: "normal" | "italic" | "oblique";
  }) => {
    readonly family: string;
    readonly dependencies: readonly Extract<PictureVisualDependency, { readonly kind: "font" }>[];
  };
};

export type SdkAssetsHelpers = {
  readonly get: (slot: string) => SdkBoundAsset | undefined;
  readonly slots: () => readonly string[];
  readonly resolveFontStack: (
    slot: string,
    fallbackFamilies?: readonly string[],
    options?: { readonly weight?: number; readonly style?: "normal" | "italic" | "oblique" },
  ) => {
    readonly fontFamily: string;
    readonly dependencies: readonly Extract<PictureVisualDependency, { readonly kind: "font" }>[];
    readonly usesFontFiles: boolean;
  };
};

type HasAssetField<Shape extends SdkSchemaShape> = {
  [K in keyof Shape]: Shape[K] extends SdkAssetField ? true : never;
}[keyof Shape] extends never ? false : true;

type InferAssetLeaf<F> =
  F extends SdkAssetField
    ? (F extends { readonly required: true } ? SdkBoundAsset : SdkBoundAsset | undefined)
    : never;

type InferGroupAssets<Fields extends SdkSchemaShape> = {
  readonly [K in keyof Fields as Fields[K] extends SdkAssetField ? K : never]: InferAssetLeaf<Fields[K]>;
};

export type InferAssetContext<S extends SdkSchemaShape> = {
  readonly [K in keyof S as S[K] extends SdkAssetField
    ? K
    : S[K] extends SdkGroupField<infer Fields>
      ? (HasAssetField<Fields> extends true ? K : never)
      : never]: S[K] extends SdkAssetField
        ? InferAssetLeaf<S[K]>
        : S[K] extends SdkGroupField<infer Fields>
          ? InferGroupAssets<Fields>
          : never;
};

export type SdkAssetsContext<S extends SdkSchemaShape = SdkSchemaShape> = InferAssetContext<S> & SdkAssetsHelpers;

export type SdkClientModuleHandle = {
  readonly url: string;
  readonly dependency: PictureVisualDependency;
  /** Ready-to-use `PictureCanvasVisual.prepare` body importing this offering's bundled ESM `client.mjs` (and running optional `export async function prepare(data, context)`). */
  readonly prepare: string;
  /** Ready-to-use `PictureCanvasVisual.setup` body calling the module's exported setup function (default `"default"`). */
  readonly setup: string;
};

export type SdkComponentRenderContext<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly props: InferSchema<S>;
  readonly assets: SdkAssetsContext<S>;
  readonly pictures: InferPicturePorts<S>;
  readonly animated: SdkAnimatedContext;
  readonly frame?: NlePictureFrame;
  readonly sourceSize?: NleCanvas;
  readonly sourceDuration?: ExactTemporalValue;
  /** Resolve this Component's bundled browser ESM entry (`client.mjs`) with ready-to-use `prepare` and `setup` hooks. */
  readonly clientModule: (
    options?: { readonly id?: string; readonly exportName?: string },
  ) => SdkClientModuleHandle;
};

export type SdkComponentSceneResult = {
  readonly region: NlePictureRect;
  readonly kind: "scene";
  readonly layers: readonly NleComponentSceneLayer[];
  readonly motionBlur?: NlePictureMotionBlur;
};

export type SdkComponentRenderResult = SdkComponentSceneResult | NleComponentPicture;
export type {
  NleComponentScene,
  NleComponentSceneLayer,
  NlePictureCanvasEffect,
  NlePictureMediaInput,
  NlePictureMediaInputTiming,
  NlePictureMotionBlur,
};

type ComponentTimelineFields<S extends SdkSchemaShape> =
  | {
      readonly timeline?: Exclude<NleComponentTimelineAppearance, "text">;
      readonly readText?: never;
    }
  | {
      readonly timeline: "text";
      readonly readText: (props: InferSchema<S>) => string;
    };

export type SdkComponentSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly title: LocalizedLabel;
  readonly localization?: HypitComponentLocalization;
  readonly duration?: SdkDuration;
  readonly sourceTime?: (props: InferSchema<S>) => NleSourceTimeBounds;
  readonly placement?: NlePicturePlacement | ((canvas: NleCanvas) => NlePicturePlacement);
  readonly props?: S;
  readonly inspector?: (
    props: InferSchema<S>,
    text: NleInspectorText,
    assets?: Readonly<Record<string, NleAssetReference>>,
  ) => NleInspectorFormDraft;
  readonly render: (ctx: SdkComponentRenderContext<S>) => SdkComponentRenderResult;
} & ComponentTimelineFields<S>;

export type SdkProcessRenderContext<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly props: InferSchema<S>;
  readonly assets: SdkAssetsContext<S>;
  readonly pictures: InferPicturePorts<S>;
  readonly animated: SdkAnimatedContext;
  readonly controlDuration: ExactTemporalValue;
  /** Resolve this Process's bundled browser ESM entry (`client.mjs`) with ready-to-use `prepare` and `setup` hooks. */
  readonly clientModule: (
    options?: { readonly id?: string; readonly exportName?: string },
  ) => SdkClientModuleHandle;
};

export type SdkProcessSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly title: LocalizedLabel;
  readonly localization?: HypitComponentLocalization;
  readonly timing?: Extract<NleProcessControlTime, { readonly edge: "start" | "end" }>;
  readonly processTiming?: false;
  readonly props?: S;
  readonly inspector?: (
    props: InferSchema<S>,
    text: NleInspectorText,
    assets?: Readonly<Record<string, NleAssetReference>>,
  ) => NleInspectorOperatorDraft;
} & (
  | {
      readonly medium?: "picture";
      readonly scopes?: readonly NlePictureProcessScope[];
      /** Default Adjust Item duration when `scopes` includes `"adjust"`. Defaults to 5 seconds. */
      readonly duration?: SdkDuration;
      /** Declarative semantic capabilities (e.g. HDR highlight amplification/rolloff or in-frame motion blur). */
      readonly capabilities?: NlePictureProcessCapabilities;
      readonly render: (ctx: SdkProcessRenderContext<S>) => NlePictureProcessEffect;
    }
  | {
      readonly medium: "audio";
      readonly scopes?: readonly NleAudioProcessScope[];
      /** Optional auxiliary Audio Bus input ports consumed by this Bus Operator (e.g. `{ sidechain: { label } }`). */
      readonly busInputs?: Readonly<Record<string, { readonly label: LocalizedLabel }>>;
      readonly render: (ctx: SdkProcessRenderContext<S>) => NleAudioEffect;
    }
);

export type SdkTransitionRenderContext<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly props: InferSchema<S>;
  readonly assets: SdkAssetsContext<S>;
  readonly pictures: InferPicturePorts<S>;
  readonly animated: SdkAnimatedContext;
  readonly domain: NleTransitionRenderContext["domain"];
  /** Resolve this Transition's bundled browser ESM entry (`client.mjs`) with ready-to-use `prepare` and `setup` hooks. */
  readonly clientModule: (
    options?: { readonly id?: string; readonly exportName?: string },
  ) => SdkClientModuleHandle;
};

export type SdkTransitionSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly title: LocalizedLabel;
  readonly localization?: HypitComponentLocalization;
  readonly duration?: SdkDuration;
  readonly props?: S;
  readonly inspector?: (
    props: InferSchema<S>,
    text: NleInspectorText,
    assets?: Readonly<Record<string, NleAssetReference>>,
  ) => Omit<NleInspectorFormDraft, "collections" | "curvePlot" | "colorWheels">;
  readonly render: (ctx: SdkTransitionRenderContext<S>) => NlePictureTransitionEffect;
};

export const nleComponentSpecKind = "hypit.nle-component-spec";

export type NleComponentSpecContribution =
  | {
      readonly kind: typeof nleComponentSpecKind;
      readonly component: ComponentId;
      readonly role: "present";
      readonly title: string;
      readonly titleMessage?: string;
      readonly timeline: NleComponentTimelineAppearance;
      readonly duration: ExactTemporalValue;
      readonly defaultParameters: Readonly<Record<string, unknown>>;
      readonly placement: NlePicturePlacement | ((canvas: NleCanvas) => NlePicturePlacement);
      readonly normalizeParameters?: (raw: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: typeof nleComponentSpecKind;
      readonly component: ComponentId;
      readonly role: "process";
      readonly title: string;
      readonly titleMessage?: string;
      readonly medium: "picture" | "audio";
      readonly scopes: readonly NleProcessScope[];
      readonly temporal: boolean;
      readonly timing?: Extract<NleProcessControlTime, { readonly edge: "start" | "end" }>;
      readonly duration?: ExactTemporalValue;
      readonly defaultParameters: Readonly<Record<string, unknown>>;
      readonly normalizeParameters?: (raw: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: typeof nleComponentSpecKind;
      readonly component: ComponentId;
      readonly role: "transition";
      readonly title: string;
      readonly titleMessage?: string;
      readonly duration: ExactTemporalValue;
      readonly defaultParameters: Readonly<Record<string, unknown>>;
      readonly normalizeParameters?: (raw: Readonly<Record<string, unknown>>) => Readonly<Record<string, unknown>>;
    };

export type HypitSdkDescriptor = {
  readonly hypitSdkKind: "component" | "process" | "transition";
  readonly toHypitComponent: (componentName: string) => HypitComponentModule;
};

export type LocalizationBag = Map<string, Map<string, string>>;

function recordInlineMessages(bag: LocalizationBag, key: string, map: Readonly<Record<string, string>>): void {
  for (const [rawLocale, rawText] of Object.entries(map)) {
    const locale = normalizeLocaleTag(rawLocale);
    if (locale === undefined || typeof rawText !== "string" || rawText.trim().length === 0) continue;
    let table = bag.get(locale);
    if (table === undefined) {
      table = new Map<string, string>();
      bag.set(locale, table);
    }
    table.set(key, rawText);
  }
}

export function resolveTitleBinding(
  key: string,
  label: LocalizedLabel,
  bag: LocalizationBag,
): { readonly title: string; readonly titleMessage?: string } {
  if (typeof label === "string") return { title: label };
  if (isLocalizedMessageRef(label)) {
    const fallback = resolveLocalizedText(label.fallback, "en") || resolveLocalizedText(label.fallback);
    if (typeof label.fallback !== "string") {
      recordInlineMessages(bag, label.key, label.fallback);
    }
    return { title: fallback, titleMessage: label.key };
  }
  recordInlineMessages(bag, key, label);
  const title = resolveLocalizedText(label, "en") || resolveLocalizedText(label);
  return { title, titleMessage: key };
}

export function finalizeLocalizationBag(bag: LocalizationBag): HypitComponentLocalization | undefined {
  if (bag.size === 0) return undefined;
  const messages: Record<string, Record<string, string>> = {};
  for (const [locale, table] of bag) {
    if (table.size > 0) messages[locale] = Object.fromEntries(table);
  }
  const locales = Object.keys(messages);
  if (locales.length === 0) return undefined;
  const defaultLocale = locales.includes("en") ? "en" : locales.includes("zh-CN") ? "zh-CN" : locales[0]!;
  return { defaultLocale, messages };
}

export function mergeComponentLocalizations(
  base?: HypitComponentLocalization,
  explicit?: HypitComponentLocalization,
): HypitComponentLocalization | undefined {
  if (base === undefined) return explicit;
  if (explicit === undefined) return base;
  const merged = new Map<string, Map<string, string>>();
  const absorb = (loc: HypitComponentLocalization) => {
    for (const [locale, table] of Object.entries(loc.messages)) {
      let bucket = merged.get(locale);
      if (bucket === undefined) {
        bucket = new Map<string, string>();
        merged.set(locale, bucket);
      }
      for (const [key, value] of Object.entries(table)) {
        bucket.set(key, value);
      }
    }
  };
  absorb(base);
  absorb(explicit);
  if (merged.size === 0) return undefined;
  const messages: Record<string, Record<string, string>> = {};
  for (const [locale, table] of merged) {
    if (table.size > 0) messages[locale] = Object.fromEntries(table);
  }
  const locales = Object.keys(messages);
  if (locales.length === 0) return undefined;
  const defaultLocale = explicit.defaultLocale ?? base.defaultLocale;
  return { defaultLocale, messages };
}

export function normalizeDuration(value: SdkDuration | undefined, fallbackSeconds: number): ExactTemporalValue {
  if (value === undefined) return { ticks: String(fallbackSeconds), timeBase: { numerator: 1, denominator: 1 } };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) throw new Error("SDK duration must be a positive number of seconds.");
    if (Number.isInteger(value)) return { ticks: String(value), timeBase: { numerator: 1, denominator: 1 } };
    return { ticks: String(Math.round(value * 1000)), timeBase: { numerator: 1, denominator: 1000 } };
  }
  return structuredClone(value);
}

function isPlainRecord(value: unknown): value is Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isExactTemporalLike(value: Readonly<Record<string, unknown>>): boolean {
  return Object.hasOwn(value, "ticks") && Object.hasOwn(value, "timeBase");
}

/** Deep-merge plain parameter objects (replacing arrays, ExactTemporalValues, and mismatched `kind` variants). */
export function deepMergeParameters(
  base: Readonly<Record<string, unknown>>,
  override: Readonly<Record<string, unknown>> | undefined,
): Record<string, unknown> {
  if (override === undefined) return structuredClone(base) as Record<string, unknown>;
  const result: Record<string, unknown> = structuredClone(base) as Record<string, unknown>;
  for (const [key, value] of Object.entries(override)) {
    const existing = result[key];
    if (isPlainRecord(existing) && isPlainRecord(value)
      && !isExactTemporalLike(existing) && !isExactTemporalLike(value)
      && (existing.kind === undefined || value.kind === undefined || existing.kind === value.kind)) {
      result[key] = deepMergeParameters(existing, value);
    } else {
      result[key] = structuredClone(value);
    }
  }
  return result;
}

function defaultComponentPlacement(canvas: NleCanvas): NlePicturePlacement {
  return { frame: { width: canvas.width, height: canvas.height, fit: "fill" } };
}

function sanitizeDependencyId(path: string, fallback: string): string {
  const cleaned = path.replaceAll(/[^A-Za-z0-9_.:-]/gu, "_").replace(/^[^A-Za-z]+/u, "");
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback;
}

function createSdkBoundAsset(
  slot: string,
  asset: ResolvedProjectAsset,
  resources: NleRenderResources,
  label: string,
): SdkBoundAsset {
  return {
    slot,
    kind: asset.kind,
    path: asset.reference.path,
    mediaType: asset.mediaType,
    size: asset.size,
    ...(asset.media === undefined ? {} : { media: asset.media }),
    asMediaInput(options) {
      if ((asset.kind !== "image" && asset.kind !== "video") || asset.media === undefined) {
        throw new Error(`${label} asset slot "${slot}" (${asset.reference.path}) cannot be used as media input (kind: ${asset.kind}).`);
      }
      return {
        media: asset.media,
        assetPath: asset.reference.path,
        ...(options?.fit === undefined ? {} : { fit: options.fit }),
        ...(options?.timing === undefined ? {} : { timing: options.timing }),
      };
    },
    asDependency(id) {
      const depId = id ?? sanitizeDependencyId(slot, "asset");
      const dependency: PictureVisualDependency = {
        id: depId,
        kind: "data",
        resource: { address: asset.address, mediaType: asset.mediaType },
      };
      return { url: pictureVisualDependencyUrl(depId), dependency };
    },
    readBytes() {
      return resources.readAssetBytes(asset.reference.path);
    },
    readText() {
      return new TextDecoder().decode(resources.readAssetBytes(asset.reference.path));
    },
    readJson<T = unknown>() {
      return JSON.parse(new TextDecoder().decode(resources.readAssetBytes(asset.reference.path))) as T;
    },
    asLut(amount = 1) {
      if (asset.kind !== "lut") {
        throw new Error(`${label} asset slot "${slot}" (${asset.reference.path}) requires a LUT asset, got ${asset.kind}.`);
      }
      return { table: resources.resolveLutAsset(asset.reference.path), amount };
    },
    asFont(options) {
      if (asset.kind !== "font") {
        throw new Error(`${label} asset slot "${slot}" (${asset.reference.path}) requires a font asset, got ${asset.kind}.`);
      }
      return resources.resolveFontAsset(asset, options?.weight ?? 400, options?.style ?? "normal");
    },
  };
}

function createSdkAssetsContext<S extends SdkSchemaShape>(
  schema: S,
  resources: NleRenderResources,
  label: string,
): SdkAssetsContext<S> {
  const cache = new Map<string, SdkBoundAsset>();
  const get = (slot: string): SdkBoundAsset | undefined => {
    const cached = cache.get(slot);
    if (cached !== undefined) return cached;
    const resolved = resources.assets[slot];
    if (resolved === undefined) return undefined;
    const bound = createSdkBoundAsset(slot, resolved, resources, label);
    cache.set(slot, bound);
    return bound;
  };
  const checkSlotField = (slot: string, field: SdkAssetField): SdkBoundAsset | undefined => {
    const bound = get(slot);
    if (bound === undefined) {
      if (field.required === true) {
        throw new Error(`${label} requires a bound asset in slot "${slot}".`);
      }
      return undefined;
    }
    if (field.kinds !== undefined && !field.kinds.includes(bound.kind)) {
      throw new Error(`${label} asset slot "${slot}" (${bound.path}) requires kind ${field.kinds.join("|")}, got ${bound.kind}.`);
    }
    return bound;
  };
  const target: Record<string, unknown> = {
    get,
    slots: () => Object.keys(resources.assets),
    resolveFontStack: (
      slot: string,
      fallbackFamilies?: readonly string[],
      options?: { readonly weight?: number; readonly style?: "normal" | "italic" | "oblique" },
    ) => resolveFontStack({
      baseSlot: slot,
      assets: resources.assets,
      ...(fallbackFamilies === undefined ? {} : { fallbackFamilies }),
      ...(options?.weight === undefined ? {} : { weight: options.weight }),
      ...(options?.style === undefined ? {} : { style: options.style }),
      resolveFontAsset: resources.resolveFontAsset,
    }),
  };
  for (const [key, field] of Object.entries(schema)) {
    if (field.kind === "asset") {
      target[key] = checkSlotField(key, field);
    } else if (field.kind === "group") {
      const groupEntries: Record<string, SdkBoundAsset | undefined> = {};
      let hasAnyAsset = false;
      for (const [subKey, subField] of Object.entries(field.fields)) {
        if (subField.kind !== "asset") continue;
        hasAnyAsset = true;
        groupEntries[subKey] = checkSlotField(`${key}.${subKey}`, subField);
      }
      if (hasAnyAsset) target[key] = groupEntries;
    }
  }
  return target as SdkAssetsContext<S>;
}

function createSdkClientModule(
  resources: NleRenderResources,
  label: string,
): (options?: { readonly id?: string; readonly exportName?: string }) => SdkClientModuleHandle {
  return (options) => {
    if (resources.resolveClientModule === undefined) {
      throw new Error(`${label} cannot resolve client.mjs without host client-module support.`);
    }
    const resolved = resources.resolveClientModule();
    const depId = options?.id ?? "client";
    const dependency: PictureVisualDependency = {
      id: depId,
      kind: "data",
      resource: { address: resolved.address, mediaType: resolved.mediaType },
    };
    const exportName = options?.exportName ?? "default";
    return {
      url: pictureVisualDependencyUrl(depId),
      dependency,
      prepare: `const mod = await import(context.resource(${JSON.stringify(depId)})); const prepared = typeof mod.prepare === "function" ? await mod.prepare(data, context) : undefined; return { mod, prepared };`,
      setup: `const bundle = context.prepared ?? {}; const entry = bundle.mod?.[${JSON.stringify(exportName)}]; if (typeof entry !== "function") throw new Error(${JSON.stringify(`Client module must export function "${exportName}".`)}); return entry(canvas, data, Object.freeze({ ...context, prepared: bundle.prepared }));`,
    };
  };
}

function normalizeComponentPicture(result: SdkComponentRenderResult): NleComponentPicture {
  if ("visual" in result) return result;
  return {
    region: result.region,
    visual: { kind: "scene", layers: result.layers },
    ...(result.motionBlur === undefined ? {} : { motionBlur: result.motionBlur }),
  };
}

function buildSdkPicturePorts<S extends SdkSchemaShape>(
  schema: S,
  resolved: Readonly<Record<string, NleResolvedPictureInputInfo>> | undefined,
): InferPicturePorts<S> {
  const result: Record<string, SdkPicturePortInfo> = {};
  for (const [key, field] of Object.entries(schema)) {
    if (field.kind !== "picture") continue;
    const info = resolved?.[key];
    result[key] = {
      bound: info?.bound ?? false,
      defaultFit: field.defaultFit ?? "fill",
      space: field.space ?? "frame",
      encoding: field.encoding ?? "color",
      ...(info?.sourceSize === undefined ? {} : { sourceSize: info.sourceSize }),
    };
  }
  return result as InferPicturePorts<S>;
}

function toPictureInputPortSpecs(ports: readonly SdkDeclaredPictureInput[]): readonly NlePictureInputPortSpec[] {
  return ports.map(port => ({
    name: port.name,
    ...(port.required === undefined ? {} : { required: port.required }),
    ...(port.defaultFit === undefined ? {} : { defaultFit: port.defaultFit }),
    ...(port.space === undefined ? {} : { space: port.space }),
    ...(port.encoding === undefined ? {} : { encoding: port.encoding }),
  }));
}

function toInspectorPictureInputs(
  keyPrefix: string,
  ports: readonly SdkDeclaredPictureInput[],
  locBag: LocalizationBag,
): readonly NleInspectorPictureInputDeclaration[] | undefined {
  if (ports.length === 0) return undefined;
  return ports.map(port => {
    const binding = resolveTitleBinding(`${keyPrefix}.${port.name}`, port.label, locBag);
    return {
      name: port.name,
      label: binding.title,
      ...(binding.titleMessage === undefined ? {} : { labelMessage: binding.titleMessage }),
      ...(port.required === undefined ? {} : { required: port.required }),
      ...(port.defaultFit === undefined ? {} : { defaultFit: port.defaultFit }),
      ...(port.space === undefined ? {} : { space: port.space }),
    };
  });
}

export function defineComponent<S extends SdkSchemaShape = Record<string, never>>(
  spec: SdkComponentSpec<S>,
): HypitSdkDescriptor {
  const schema = (spec.props ?? {}) as S;
  const hasSchemaFields = Object.keys(schema).length > 0;
  const declaredPictureInputs = extractSchemaPictureInputs(schema, "SDK Component");
  const pictureInputSpecs = toPictureInputPortSpecs(declaredPictureInputs);
  const declaredAssetSlots = extractSchemaDeclaredAssetSlots(schema);
  const sharedGroups = resolveSchemaParameterGroups(schema, "SDK Component");
  return {
    hypitSdkKind: "component",
    toHypitComponent(componentName: string): HypitComponentModule {
      const defaults = defaultSchemaValues(schema) as Record<string, unknown>;
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding("sdk.title", spec.title, locBag);
      const pictureInputs = toInspectorPictureInputs("sdk.pictureInput", declaredPictureInputs, locBag);
      const parameterGroupsProp = sharedGroups.parameterGroups.length === 0 ? {} : { parameterGroups: sharedGroups.parameterGroups };
      const timeline = spec.timeline ?? "card";
      const definition: NleComponentDefinition = spec.timeline === "text"
        ? {
            component: componentName,
            timeline: "text",
            ...parameterGroupsProp,
            sourceTime: raw => spec.sourceTime?.(readSchemaValues(schema, raw)) ?? { kind: "constant" },
            readText: raw => spec.readText(readSchemaValues(schema, raw)),
          }
        : {
            component: componentName,
            timeline: spec.timeline ?? "card",
            ...parameterGroupsProp,
            sourceTime: raw => spec.sourceTime?.(readSchemaValues(schema, raw)) ?? { kind: "constant" },
          };

      const componentAuthoring: NleComponentAuthoring = {
        component: componentName,
        describeParameters: schemaParameterDescription(schema),
        animation: schemaAnimationAuthoring(schema, `Component ${componentName}`),
        ...(declaredAssetSlots.length === 0 ? {} : { declaredAssetSlots }),
        ...(hasSchemaFields ? {
          editParameters: (operation, { item }) => applySchemaOperation(schema, item.parameters, operation),
          assetSlots: ({ item }) => extractSchemaAssetSlots(schema, item.parameters),
        } : {}),
      };

      const animatablePaths = extractSchemaAnimatablePaths(schema);
      const componentInspector: NleInspectorComponentPresentation = {
        component: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(pictureInputs === undefined ? {} : { pictureInputs }),
        ...(animatablePaths.length === 0 ? {} : { animatablePaths }),
        ...(spec.inspector !== undefined
          ? { project: ({ item }, text) => spec.inspector!(readSchemaValues(schema, item.parameters), text, item.assets) }
          : hasSchemaFields
            ? {
                project: ({ item }, text) => {
                  const resolveLabel = (label: LocalizedLabel) => resolveLocalizedLabel(label, text.locale, text);
                  const form = projectSchemaForm(schema, item.parameters, resolveLabel, sharedGroups);
                  return form ?? { fields: [{ id: "_info", label: resolveLocalizedText(sdkFallbackInfoLabels.component, text.locale), control: "readout", value: resolveLabel(spec.title) }] };
                },
              }
            : {}),
      };

      const render: NleRenderContribution = {
        component: {
          pictureInputs: pictureInputSpecs,
          prepare(input) {
            const label = `Component ${componentName}`;
            const props = readSchemaValues(schema, input.parameters);
            const assets = createSdkAssetsContext(schema, input.resources, label);
            const pictures = buildSdkPicturePorts(schema, input.pictureInputs);
            validateSchemaAnimations(schema, props as Readonly<Record<string, unknown>>, input.compiledAnimations, label);
            const animated = createSdkAnimatedContextFromCompiled(input.compiledAnimations);
            const clientModule = createSdkClientModule(input.resources, label);
            const output = spec.render({
              id: input.id,
              props,
              assets,
              pictures,
              animated,
              ...(input.frame === undefined ? {} : { frame: input.frame }),
              ...(input.sourceSize === undefined ? {} : { sourceSize: input.sourceSize }),
              ...(input.sourceDuration === undefined ? {} : { sourceDuration: input.sourceDuration }),
              clientModule,
            });
            const normalized = normalizeComponentPicture(output);
            if (animated.any && normalized.animatedParams === undefined) {
              return { ...normalized, animatedParams: animated.compilePictureParams() };
            }
            return normalized;
          },
        },
      };

      const componentSpec: NleComponentSpecContribution = {
        kind: nleComponentSpecKind,
        component: componentName,
        role: "present",
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        timeline,
        duration: normalizeDuration(spec.duration, 5),
        defaultParameters: defaults,
        placement: spec.placement ?? ((canvas: NleCanvas) => defaultComponentPlacement(canvas)),
        normalizeParameters: raw => readSchemaValues(schema, deepMergeParameters(defaults, raw)) as Record<string, unknown>,
      };

      const localization = mergeComponentLocalizations(finalizeLocalizationBag(locBag), spec.localization);

      return {
        component: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          { kind: nleComponentSpecKind, value: componentSpec },
          {
            kind: nleComponentDefinitionKind,
            value: { kind: nleComponentDefinitionKind, component: componentName, components: [definition] } satisfies NleComponentDefinitionContribution,
          },
          {
            kind: nleAuthoringContributionKind,
            value: { kind: nleAuthoringContributionKind, component: componentName, components: [componentAuthoring], operators: [] } satisfies NleAuthoringContribution,
          },
          {
            kind: nleInspectorPresentationContributionKind,
            value: { kind: nleInspectorPresentationContributionKind, component: componentName, components: [componentInspector], operators: [] } satisfies NleInspectorPresentationContribution,
          },
          { kind: nleRenderContributionKind, value: render },
        ],
      };
    },
  };
}

export function defineProcess<S extends SdkSchemaShape = Record<string, never>>(
  spec: SdkProcessSpec<S>,
): HypitSdkDescriptor {
  const schema = (spec.props ?? {}) as S;
  const hasSchemaFields = Object.keys(schema).length > 0;
  const declaredPictureInputs = extractSchemaPictureInputs(schema, "SDK Process");
  const declaredAssetSlots = extractSchemaDeclaredAssetSlots(schema);
  const sharedGroups = resolveSchemaParameterGroups(schema, "SDK Process");
  const medium = spec.medium ?? "picture";
  if (medium === "audio" && declaredPictureInputs.length > 0) {
    throw new Error("SDK Audio Process cannot declare p.picture() props.");
  }
  const pictureInputSpecs = toPictureInputPortSpecs(declaredPictureInputs);
  const scopes: readonly NleProcessScope[] = spec.scopes === undefined ? ["item"] : [...spec.scopes];
  const validScope = (scope: NleProcessScope) => medium === "audio"
    ? (scope === "item" || scope === "track" || scope === "bus")
    : (scope === "item" || scope === "adjust");
  if (scopes.length === 0 || new Set(scopes).size !== scopes.length || !scopes.every(validScope)) {
    throw new Error(
      `SDK Process scopes must be non-empty distinct values (${medium === "audio" ? '"item", "track", or "bus"' : '"item" or "adjust"'}).`,
    );
  }
  const allowsAdjust = medium === "picture" && scopes.includes("adjust");
  const specDuration = spec.medium !== "audio" ? spec.duration : undefined;
  const busInputSpecs = spec.medium === "audio" ? spec.busInputs : undefined;
  if (busInputSpecs !== undefined && !scopes.includes("bus")) {
    throw new Error('SDK Process busInputs requires "bus" in scopes.');
  }
  return {
    hypitSdkKind: "process",
    toHypitComponent(componentName: string): HypitComponentModule {
      const defaults = defaultSchemaValues(schema) as Record<string, unknown>;
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding("sdk.title", spec.title, locBag);
      const busInputs = busInputSpecs === undefined ? undefined : Object.entries(busInputSpecs).map(([name, input]) => {
        const binding = resolveTitleBinding(`sdk.busInput.${name}`, input.label, locBag);
        return {
          name,
          label: binding.title,
          ...(binding.titleMessage === undefined ? {} : { labelMessage: binding.titleMessage }),
        };
      });
      const pictureInputs = toInspectorPictureInputs("sdk.pictureInput", declaredPictureInputs, locBag);
      const operatorAuthoring: NleOperatorParameterAuthoring = {
        operator: componentName,
        describeParameters: schemaParameterDescription(schema),
        animation: schemaAnimationAuthoring(schema, `Operator ${componentName}`),
        ...(sharedGroups.parameterGroups.length === 0 ? {} : { parameterGroups: sharedGroups.parameterGroups }),
        ...(declaredAssetSlots.length === 0 ? {} : { declaredAssetSlots }),
        editParameters: (operation, { parameters }) =>
          hasSchemaFields ? applySchemaOperation(schema, parameters, operation) : parameters,
        ...(hasSchemaFields ? { assetSlots: ({ parameters }) => extractSchemaAssetSlots(schema, parameters) } : {}),
      };
      const animatablePaths = extractSchemaAnimatablePaths(schema);
      const operatorInspector: NleInspectorOperatorPresentation = {
        operator: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(spec.processTiming === false ? { processTiming: false as const } : {}),
        ...(busInputs === undefined || busInputs.length === 0 ? {} : { busInputs }),
        ...(pictureInputs === undefined ? {} : { pictureInputs }),
        ...(animatablePaths.length === 0 ? {} : { animatablePaths }),
        ...(spec.inspector !== undefined
          ? { project: ({ parameters, process }, text) => spec.inspector!(readSchemaValues(schema, parameters), text, process.assets) }
          : hasSchemaFields
            ? {
                project: ({ parameters }, text) => {
                  const resolveLabel = (label: LocalizedLabel) => resolveLocalizedLabel(label, text.locale, text);
                  const form = projectSchemaForm(schema, parameters, resolveLabel, sharedGroups);
                  return form ?? { fields: [{ id: "_info", label: resolveLocalizedText(sdkFallbackInfoLabels.process, text.locale), control: "readout", value: resolveLabel(spec.title) }] };
                },
              }
            : {}),
      };
      const render: NleRenderContribution = medium === "audio"
        ? {
            audioProcess: {
              render(value, context) {
                const label = `Process ${componentName}`;
                const props = readSchemaValues(schema, value.parameters);
                const assets = createSdkAssetsContext(schema, context.resources, label);
                const pictures = buildSdkPicturePorts(schema, undefined);
                validateSchemaAnimations(schema, props as Readonly<Record<string, unknown>>, context.compiledAnimations ?? context.animations, label);
                const dur = context.scopeDuration ?? context.controlDuration;
                const durSec = (Number(dur.ticks) * dur.timeBase.numerator) / dur.timeBase.denominator;
                const animated = context.compiledAnimations !== undefined
                  ? createSdkAnimatedContextFromCompiled(context.compiledAnimations, durSec)
                  : createSdkAnimatedContext(context.animations, dur);
                const clientModule = createSdkClientModule(context.resources, label);
                return (spec as Extract<SdkProcessSpec<S>, { readonly medium: "audio" }>).render({
                  id: value.id,
                  props,
                  assets,
                  pictures,
                  animated,
                  controlDuration: context.controlDuration,
                  clientModule,
                });
              },
            },
          }
        : {
            pictureProcess: {
              pictureInputs: pictureInputSpecs,
              ...((spec as Extract<SdkProcessSpec<S>, { readonly medium?: "picture" }>).capabilities === undefined
                ? {}
                : { capabilities: (spec as Extract<SdkProcessSpec<S>, { readonly medium?: "picture" }>).capabilities }),
              render(value, context) {
                const label = `Process ${componentName}`;
                const props = readSchemaValues(schema, value.parameters);
                const assets = createSdkAssetsContext(schema, context.resources, label);
                const pictures = buildSdkPicturePorts(schema, context.pictureInputs);
                validateSchemaAnimations(schema, props as Readonly<Record<string, unknown>>, context.compiledAnimations ?? context.animations, label);
                const dur = context.scopeDuration ?? context.controlDuration;
                const durSec = (Number(dur.ticks) * dur.timeBase.numerator) / dur.timeBase.denominator;
                const animated = context.compiledAnimations !== undefined
                  ? createSdkAnimatedContextFromCompiled(context.compiledAnimations, durSec)
                  : createSdkAnimatedContext(context.animations, dur);
                const clientModule = createSdkClientModule(context.resources, label);
                return (spec as Extract<SdkProcessSpec<S>, { readonly medium?: "picture" }>).render({
                  id: value.id,
                  props,
                  assets,
                  pictures,
                  animated,
                  controlDuration: context.controlDuration,
                  clientModule,
                });
              },
            },
          };

      const temporal = spec.timing !== undefined || spec.processTiming !== false;
      const componentSpec: NleComponentSpecContribution = {
        kind: nleComponentSpecKind,
        component: componentName,
        role: "process",
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        medium,
        scopes,
        temporal,
        ...(spec.timing === undefined ? {} : { timing: structuredClone(spec.timing) }),
        ...(allowsAdjust ? { duration: normalizeDuration(specDuration, 5) } : {}),
        defaultParameters: defaults,
        normalizeParameters: raw => readSchemaValues(schema, deepMergeParameters(defaults, raw)) as Record<string, unknown>,
      };

      const localization = mergeComponentLocalizations(finalizeLocalizationBag(locBag), spec.localization);

      return {
        component: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          { kind: nleComponentSpecKind, value: componentSpec },
          {
            kind: nleAuthoringContributionKind,
            value: { kind: nleAuthoringContributionKind, component: componentName, components: [], operators: [operatorAuthoring] } satisfies NleAuthoringContribution,
          },
          {
            kind: nleInspectorPresentationContributionKind,
            value: { kind: nleInspectorPresentationContributionKind, component: componentName, components: [], operators: [operatorInspector] } satisfies NleInspectorPresentationContribution,
          },
          { kind: nleRenderContributionKind, value: render },
        ],
      };
    },
  };
}

export function defineTransition<S extends SdkSchemaShape = Record<string, never>>(
  spec: SdkTransitionSpec<S>,
): HypitSdkDescriptor {
  const schema = (spec.props ?? {}) as S;
  const hasSchemaFields = Object.keys(schema).length > 0;
  const declaredPictureInputs = extractSchemaPictureInputs(schema, "SDK Transition", {
    forbiddenPorts: ["outgoing", "incoming"],
  });
  const pictureInputSpecs = toPictureInputPortSpecs(declaredPictureInputs);
  const declaredAssetSlots = extractSchemaDeclaredAssetSlots(schema);
  const sharedGroups = resolveSchemaParameterGroups(schema, "SDK Transition");
  return {
    hypitSdkKind: "transition",
    toHypitComponent(componentName: string): HypitComponentModule {
      const defaults = defaultSchemaValues(schema) as Record<string, unknown>;
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding("sdk.title", spec.title, locBag);
      const pictureInputs = toInspectorPictureInputs("sdk.pictureInput", declaredPictureInputs, locBag);
      const transitionAuthoring: NleTransitionAuthoring = {
        operator: componentName,
        describeParameters: schemaParameterDescription(schema),
        animation: schemaAnimationAuthoring(schema, `Transition ${componentName}`),
        ...(sharedGroups.parameterGroups.length === 0 ? {} : { parameterGroups: sharedGroups.parameterGroups }),
        ...(declaredAssetSlots.length === 0 ? {} : { declaredAssetSlots }),
        editParameters: (operation, { transition }) =>
          hasSchemaFields ? applySchemaOperation(schema, transition.parameters, operation) : transition.parameters,
        ...(hasSchemaFields ? { assetSlots: ({ transition }) => extractSchemaAssetSlots(schema, transition.parameters) } : {}),
      };
      const animatablePaths = extractSchemaAnimatablePaths(schema);
      const transitionInspector: NleInspectorTransitionPresentation = {
        operator: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(pictureInputs === undefined ? {} : { pictureInputs }),
        ...(animatablePaths.length === 0 ? {} : { animatablePaths }),
        ...(spec.inspector !== undefined
          ? { project: ({ transition }, text) => spec.inspector!(readSchemaValues(schema, transition.parameters), text, transition.assets) }
          : hasSchemaFields
            ? {
                project: ({ transition }, text) => {
                  const resolveLabel = (label: LocalizedLabel) => resolveLocalizedLabel(label, text.locale, text);
                  const form = projectSchemaForm(schema, transition.parameters, resolveLabel, sharedGroups);
                  return {
                    fields: form?.fields ?? [{ id: "_info", label: resolveLocalizedText(sdkFallbackInfoLabels.transition, text.locale), control: "readout", value: resolveLabel(spec.title) }],
                    ...(form?.pairs === undefined ? {} : { pairs: form.pairs }),
                    ...(form?.groups === undefined ? {} : { groups: form.groups }),
                  };
                },
              }
            : {}),
      };
      const render: NleRenderContribution = {
        transition: {
          pictureInputs: pictureInputSpecs,
          render(value, context) {
            const label = `Transition ${componentName}`;
            const props = readSchemaValues(schema, value.parameters);
            const assets = createSdkAssetsContext(schema, context.resources, label);
            const pictures = buildSdkPicturePorts(schema, context.pictureInputs);
            validateSchemaAnimations(schema, props as Readonly<Record<string, unknown>>, context.compiledAnimations ?? context.animations, label);
            const durSec = (Number(context.domain.duration.ticks) * context.domain.duration.timeBase.numerator) / context.domain.duration.timeBase.denominator;
            const animated = context.compiledAnimations !== undefined
              ? createSdkAnimatedContextFromCompiled(context.compiledAnimations, durSec)
              : createSdkAnimatedContext(context.animations, context.domain.duration);
            const clientModule = createSdkClientModule(context.resources, label);
            return spec.render({
              id: value.id,
              props,
              assets,
              pictures,
              animated,
              domain: context.domain,
              clientModule,
            });
          },
        },
      };

      const componentSpec: NleComponentSpecContribution = {
        kind: nleComponentSpecKind,
        component: componentName,
        role: "transition",
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        duration: normalizeDuration(spec.duration, 1),
        defaultParameters: defaults,
        normalizeParameters: raw => readSchemaValues(schema, deepMergeParameters(defaults, raw)) as Record<string, unknown>,
      };

      const localization = mergeComponentLocalizations(finalizeLocalizationBag(locBag), spec.localization);

      return {
        component: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          { kind: nleComponentSpecKind, value: componentSpec },
          {
            kind: nleAuthoringContributionKind,
            value: { kind: nleAuthoringContributionKind, component: componentName, components: [], operators: [], transitions: [transitionAuthoring] } satisfies NleAuthoringContribution,
          },
          {
            kind: nleInspectorPresentationContributionKind,
            value: { kind: nleInspectorPresentationContributionKind, component: componentName, components: [], operators: [], transitions: [transitionInspector] } satisfies NleInspectorPresentationContribution,
          },
          { kind: nleRenderContributionKind, value: render },
        ],
      };
    },
  };
}
