import { htmlVisualDependencyUrl, type HtmlPictureOutset, type HtmlVisual, type HtmlVisualDependency } from "@hypit/picture-program";
import {
  isLocalizedMessageRef,
  normalizeLocaleTag,
  resolveLocalizedLabel,
  resolveLocalizedText,
  type HypitPackageCatalogOffering,
  type HypitPackageLocalization,
  type HypitPackageModule,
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
  adjustment: {
    en: "Adjustment", "zh-CN": "调节", "zh-TW": "調整", ja: "調整", ko: "조정",
    es: "Ajuste", fr: "Réglage", de: "Anpassung", pt: "Ajuste",
  },
  transition: {
    en: "Transition", "zh-CN": "转场", "zh-TW": "轉場", ja: "トランジション", ko: "전환",
    es: "Transición", fr: "Transition", de: "Übergang", pt: "Transição",
  },
} as const satisfies Record<string, Record<SupportedLocale, string>>;
import type { ExactTemporalValue } from "@hypit/temporal/algebra";
import type {
  NleCanvas,
  NleComponentTrackRole,
  NlePictureLayout,
  NlePictureRect,
  NleProcessControlTime,
  NleSourceTimeBounds,
} from "../index.js";
import type {
  NleAudioEffect,
  NleComponentPicture,
  NleComponentPreparation,
  NleComponentScene,
  NleComponentSceneLayer,
  NlePictureCanvasEffect,
  NlePictureMediaInput,
  NlePictureMediaInputTiming,
  NlePictureProcessEffect,
  NlePictureTransitionEffect,
  NleProcessRenderContext,
  NleRenderContribution,
  NleTransitionRenderContext,
} from "../delivery/render-contribution.js";
import { nleRenderContributionKind } from "../delivery/render-contribution.js";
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
  type NleInspectorPresentationContribution,
  type NleInspectorText,
  type NleInspectorTransitionPresentation,
  type NleOperatorParameterAuthoring,
  type NleTransitionAuthoring,
} from "../surface/index.js";
import {
  applySchemaOperation,
  defaultSchemaValues,
  extractSchemaMediaInputs,
  projectSchemaForm,
  readSchemaValues,
  type InferSchema,
  type SdkSchemaShape,
} from "./schema.js";

export type SdkPreview = {
  readonly poster: string;
  readonly motion?: string;
};

export type SdkDuration = number | ExactTemporalValue;

export type SdkPackageAssetHandle = {
  readonly url: string;
  readonly dependency: HtmlVisualDependency;
};

export type SdkComponentRenderContext<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly props: InferSchema<S>;
  readonly sourceSize?: NleCanvas;
  readonly sourceDuration?: ExactTemporalValue;
  readonly resources: NleComponentPreparation["resources"];
  /** Resolve a private file packaged with this Component into a `hypit-dependency://` URL + dependency entry. */
  readonly packageAsset: (
    path: string,
    options?: { readonly id?: string; readonly mediaType?: string },
  ) => SdkPackageAssetHandle;
};

export type SdkComponentHtmlResult = {
  readonly region?: NlePictureRect | "intrinsic";
  readonly html: string;
  readonly css?: string;
  readonly setup?: string;
  readonly data?: unknown;
  readonly dependencies?: readonly HtmlVisualDependency[];
  readonly outset?: HtmlPictureOutset;
  readonly temporal?: HtmlVisual["temporal"];
};

export type SdkComponentSceneResult = {
  readonly region: NlePictureRect;
  readonly kind: "scene";
  readonly layers: readonly NleComponentSceneLayer[];
};

export type SdkComponentRenderResult = string | SdkComponentHtmlResult | SdkComponentSceneResult | NleComponentPicture;
export type {
  NleComponentScene,
  NleComponentSceneLayer,
  NlePictureCanvasEffect,
  NlePictureMediaInput,
  NlePictureMediaInputTiming,
};

export type SdkComponentPreset<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly layout?: NlePictureLayout | ((canvas: NleCanvas) => NlePictureLayout);
  readonly props?: Readonly<Record<string, unknown>> | Partial<InferSchema<S>>;
};

type ComponentRoleFields<S extends SdkSchemaShape> =
  | {
      readonly role: Exclude<NleComponentTrackRole, "text" | "subtitle">;
      readonly readText?: never;
    }
  | {
      readonly role: "text" | "subtitle";
      readonly readText: (props: InferSchema<S>) => string;
    };

export type SdkComponentSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly sourceTime?: (props: InferSchema<S>) => NleSourceTimeBounds;
  readonly layout?: NlePictureLayout | ((canvas: NleCanvas) => NlePictureLayout);
  readonly props?: S;
  readonly presets?: readonly SdkComponentPreset<S>[];
  readonly inspector?: (props: InferSchema<S>, text: NleInspectorText) => NleInspectorFormDraft;
  readonly render: (ctx: SdkComponentRenderContext<S>) => SdkComponentRenderResult;
} & ComponentRoleFields<S>;

export type SdkProcessCategory = "style" | "animation";

export type SdkProcessPreset<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly timing?: Extract<NleProcessControlTime, { readonly edge: "start" | "end" }>;
  readonly props?: Readonly<Record<string, unknown>> | Partial<InferSchema<S>>;
};

export type SdkProcessRenderContext<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly props: InferSchema<S>;
  readonly controlDuration: ExactTemporalValue;
  readonly resources?: NleProcessRenderContext["resources"];
};

export type SdkProcessSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly category: SdkProcessCategory;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly timing?: Extract<NleProcessControlTime, { readonly edge: "start" | "end" }>;
  readonly processTiming?: false;
  readonly props?: S;
  readonly presets?: readonly SdkProcessPreset<S>[];
  readonly inspector?: (props: InferSchema<S>, text: NleInspectorText) => NleInspectorOperatorDraft;
} & (
  | {
      readonly medium?: "picture";
      readonly render: (ctx: SdkProcessRenderContext<S>) => NlePictureProcessEffect;
    }
  | {
      readonly medium: "audio";
      readonly render: (ctx: SdkProcessRenderContext<S>) => NleAudioEffect;
    }
);

export type SdkAdjustRole = import("../index.js").NleAdjustTrackRole;

export type SdkAdjustPreset<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly props?: Readonly<Record<string, unknown>> | Partial<InferSchema<S>>;
};

export type SdkAdjustSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly role: SdkAdjustRole;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly processTiming?: false;
  /** When true (default), dropping onto a clip also attaches this operator directly to the clip's processes[]. */
  readonly onItem?: boolean;
  readonly props?: S;
  readonly presets?: readonly SdkAdjustPreset<S>[];
  readonly inspector?: (props: InferSchema<S>, text: NleInspectorText) => NleInspectorOperatorDraft;
  readonly render: (ctx: SdkProcessRenderContext<S>) => NlePictureProcessEffect;
};

export type SdkTransitionPreset<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly props?: Readonly<Record<string, unknown>> | Partial<InferSchema<S>>;
};

export type SdkTransitionRenderContext<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly props: InferSchema<S>;
  readonly domain: NleTransitionRenderContext["domain"];
};

export type SdkTransitionSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly id: string;
  readonly title: LocalizedLabel;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly props?: S;
  readonly presets?: readonly SdkTransitionPreset<S>[];
  readonly inspector?: (props: InferSchema<S>, text: NleInspectorText) => Omit<NleInspectorFormDraft, "collections" | "curvePlot" | "colorWheels">;
} & (
  | {
      readonly medium?: "picture";
      readonly render: (ctx: SdkTransitionRenderContext<S>) => NlePictureTransitionEffect;
    }
  | {
      readonly medium: "audio";
      readonly render: (ctx: SdkTransitionRenderContext<S>) => NleAudioEffect;
    }
);

export type HypitSdkDescriptor = {
  readonly hypitSdkKind: "component" | "process" | "adjust" | "transition" | "pack";
  readonly toHypitPackage: (packageName: string) => HypitPackageModule;
};

type LocalizationBag = Map<string, Map<string, string>>;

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

function resolveTitleBinding(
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

function finalizeLocalizationBag(bag: LocalizationBag): HypitPackageLocalization | undefined {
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

function mergeLocalizations(
  modules: readonly HypitPackageModule[],
  explicit?: HypitPackageLocalization,
): HypitPackageLocalization | undefined {
  const merged = new Map<string, Map<string, string>>();
  let firstDefault: string | undefined;
  const absorb = (loc: HypitPackageLocalization | undefined) => {
    if (loc === undefined) return;
    firstDefault ??= loc.defaultLocale;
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
  for (const mod of modules) absorb(mod.localization);
  absorb(explicit);
  if (merged.size === 0) return undefined;
  const messages: Record<string, Record<string, string>> = {};
  for (const [locale, table] of merged) {
    if (table.size > 0) messages[locale] = Object.fromEntries(table);
  }
  const locales = Object.keys(messages);
  if (locales.length === 0) return undefined;
  const defaultLocale = explicit?.defaultLocale ?? firstDefault ?? (locales.includes("en") ? "en" : locales[0]!);
  return { defaultLocale, messages };
}

function normalizeDuration(value: SdkDuration | undefined, fallbackSeconds: number): ExactTemporalValue {
  if (value === undefined) return { ticks: String(fallbackSeconds), timeBase: { numerator: 1, denominator: 1 } };
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) throw new Error("SDK duration must be a positive number of seconds.");
    if (Number.isInteger(value)) return { ticks: String(value), timeBase: { numerator: 1, denominator: 1 } };
    return { ticks: String(Math.round(value * 1000)), timeBase: { numerator: 1, denominator: 1000 } };
  }
  return structuredClone(value);
}

function defaultComponentLayout(role: NleComponentTrackRole, canvas: NleCanvas): NlePictureLayout {
  if (role === "component") {
    return { x: 0, y: 0, width: canvas.width, height: canvas.height, fit: "fill" };
  }
  const edge = Math.min(canvas.width, canvas.height) * (role === "sticker" ? 0.24 : 0.42);
  return {
    x: (canvas.width - edge) / 2,
    y: (canvas.height - edge) / 2,
    width: edge,
    height: edge,
    fit: "fill",
  };
}

function sanitizeDependencyId(path: string, fallback: string): string {
  const cleaned = path.replaceAll(/[^A-Za-z0-9_.:-]/gu, "_").replace(/^[^A-Za-z]+/u, "");
  return cleaned.length > 0 ? cleaned.slice(0, 120) : fallback;
}

function normalizeComponentPicture(result: SdkComponentRenderResult): NleComponentPicture {
  if (typeof result === "string") {
    return {
      region: { x: 0, y: 0, width: 100, height: 100 },
      visual: { html: result },
    };
  }
  if ("visual" in result) return result;
  if ("kind" in result) {
    return {
      region: result.region,
      visual: { kind: "scene", layers: result.layers },
    };
  }
  const visual: HtmlVisual = {
    html: result.html,
    ...(result.css === undefined ? {} : { css: result.css }),
    ...(result.setup === undefined ? {} : { setup: result.setup }),
    ...(result.data === undefined ? {} : { data: result.data }),
    ...(result.dependencies === undefined ? {} : { dependencies: result.dependencies }),
    ...(result.outset === undefined ? {} : { outset: result.outset }),
    ...(result.temporal === undefined ? {} : { temporal: result.temporal }),
  };
  return {
    region: result.region ?? { x: 0, y: 0, width: 100, height: 100 },
    visual,
  };
}

export function defineComponent<S extends SdkSchemaShape = Record<string, never>>(
  spec: SdkComponentSpec<S>,
): HypitSdkDescriptor {
  const schema = (spec.props ?? {}) as S;
  const hasSchemaFields = Object.keys(schema).length > 0;
  return {
    hypitSdkKind: "component",
    toHypitPackage(packageName: string): HypitPackageModule {
      const symbol = { package: packageName, symbol: spec.id };
      const defaults = defaultSchemaValues(schema) as Record<string, unknown>;
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding(`sdk.component.${spec.id}.title`, spec.title, locBag);
      const definition: NleComponentDefinition = spec.role === "text" || spec.role === "subtitle"
        ? {
            component: symbol,
            role: spec.role,
            sourceTime: raw => spec.sourceTime?.(readSchemaValues(schema, raw)) ?? { kind: "constant" },
            readText: raw => spec.readText(readSchemaValues(schema, raw)),
          }
        : {
            component: symbol,
            role: spec.role,
            sourceTime: raw => spec.sourceTime?.(readSchemaValues(schema, raw)) ?? { kind: "constant" },
          };

      const componentAuthoring: NleComponentAuthoring = {
        component: symbol,
        ...(hasSchemaFields ? {
          editParameters: (operation, { item }) => applySchemaOperation(schema, item.parameters, operation),
          mediaInputs: ({ item }) => extractSchemaMediaInputs(schema, item.parameters),
        } : {}),
      };

      const componentInspector: NleInspectorComponentPresentation = {
        component: symbol,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(spec.inspector !== undefined
          ? { project: ({ item }, text) => spec.inspector!(readSchemaValues(schema, item.parameters), text) }
          : hasSchemaFields
            ? {
                project: ({ item }, text) => {
                  const resolveLabel = (label: LocalizedLabel) => resolveLocalizedLabel(label, text.locale, text);
                  const form = projectSchemaForm(schema, item.parameters, resolveLabel);
                  return form ?? { fields: [{ id: "_info", label: resolveLocalizedText(sdkFallbackInfoLabels.component, text.locale), control: "readout", value: resolveLabel(spec.title) }] };
                },
              }
            : {}),
      };

      const render: NleRenderContribution = {
        components: [{
          symbol: spec.id,
          prepare(input) {
            const props = readSchemaValues(schema, input.parameters);
            let assetCounter = 0;
            const packageAsset: SdkComponentRenderContext<S>["packageAsset"] = (path, options) => {
              if (input.resources.resolvePackageResource === undefined) {
                throw new Error(`Component ${packageName}#${spec.id} cannot resolve package file ${path} without host resource support.`);
              }
              const resolved = input.resources.resolvePackageResource(path, options?.mediaType);
              assetCounter += 1;
              const id = options?.id ?? sanitizeDependencyId(path, `asset_${assetCounter}`);
              const dependency: HtmlVisualDependency = {
                id,
                kind: "data",
                resource: { address: resolved.address, mediaType: resolved.mediaType },
              };
              return { url: htmlVisualDependencyUrl(id), dependency };
            };
            const output = spec.render({
              id: input.id,
              props,
              ...(input.sourceSize === undefined ? {} : { sourceSize: input.sourceSize }),
              ...(input.sourceDuration === undefined ? {} : { sourceDuration: input.sourceDuration }),
              resources: input.resources,
              packageAsset,
            });
            return normalizeComponentPicture(output);
          },
        }],
      };

      const presets = spec.presets ?? [{ id: spec.id, title: spec.title }];
      const catalog: HypitPackageCatalogOffering[] = presets.map(preset => {
        const mergedParams = readSchemaValues(schema, {
          ...defaults,
          ...(preset.props ?? {}),
        }) as Record<string, unknown>;
        const layout = preset.layout ?? spec.layout ?? ((canvas: NleCanvas) => defaultComponentLayout(spec.role, canvas));
        const presetTitle = resolveTitleBinding(`sdk.catalog.${preset.id}.title`, preset.title, locBag);
        return {
          id: preset.id,
          kind: "hypit.nle-component",
          title: presetTitle.title,
          ...(presetTitle.titleMessage === undefined ? {} : { titleMessage: presetTitle.titleMessage }),
          ...((preset.subcategory ?? spec.subcategory) === undefined ? {} : { subcategory: preset.subcategory ?? spec.subcategory }),
          ...((preset.preview ?? spec.preview) === undefined ? {} : { preview: preset.preview ?? spec.preview }),
          value: {
            component: symbol,
            duration: normalizeDuration(preset.duration ?? spec.duration, 5),
            parameters: mergedParams,
            layout,
          },
        };
      });
      const localization = finalizeLocalizationBag(locBag);

      return {
        package: packageName,
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          {
            kind: nleComponentDefinitionKind,
            value: { kind: nleComponentDefinitionKind, package: packageName, components: [definition] } satisfies NleComponentDefinitionContribution,
          },
          {
            kind: nleAuthoringContributionKind,
            value: { kind: nleAuthoringContributionKind, package: packageName, components: [componentAuthoring], operators: [] } satisfies NleAuthoringContribution,
          },
          {
            kind: nleInspectorPresentationContributionKind,
            value: { kind: nleInspectorPresentationContributionKind, package: packageName, components: [componentInspector], operators: [] } satisfies NleInspectorPresentationContribution,
          },
          { kind: nleRenderContributionKind, value: render },
        ],
        catalog,
      };
    },
  };
}

export function defineProcess<S extends SdkSchemaShape = Record<string, never>>(
  spec: SdkProcessSpec<S>,
): HypitSdkDescriptor {
  const schema = (spec.props ?? {}) as S;
  const hasSchemaFields = Object.keys(schema).length > 0;
  const medium = spec.medium ?? "picture";
  return {
    hypitSdkKind: "process",
    toHypitPackage(packageName: string): HypitPackageModule {
      const operator = { package: packageName, symbol: spec.id };
      const defaults = defaultSchemaValues(schema) as Record<string, unknown>;
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding(`sdk.process.${spec.id}.title`, spec.title, locBag);
      const operatorAuthoring: NleOperatorParameterAuthoring = {
        operator,
        editParameters: (operation, { parameters }) =>
          hasSchemaFields ? applySchemaOperation(schema, parameters, operation) : parameters,
      };
      const operatorInspector: NleInspectorOperatorPresentation = {
        operator,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(spec.processTiming === false ? { processTiming: false as const } : {}),
        ...(spec.inspector !== undefined
          ? { project: ({ parameters }, text) => spec.inspector!(readSchemaValues(schema, parameters), text) }
          : hasSchemaFields
            ? {
                project: ({ parameters }, text) => {
                  const resolveLabel = (label: LocalizedLabel) => resolveLocalizedLabel(label, text.locale, text);
                  const form = projectSchemaForm(schema, parameters, resolveLabel);
                  return form ?? { fields: [{ id: "_info", label: resolveLocalizedText(sdkFallbackInfoLabels.process, text.locale), control: "readout", value: resolveLabel(spec.title) }] };
                },
              }
            : {}),
      };
      const render: NleRenderContribution = medium === "audio"
        ? {
            audioProcesses: [{
              symbol: spec.id,
              render(value, context) {
                const props = readSchemaValues(schema, value.parameters);
                return (spec as Extract<SdkProcessSpec<S>, { readonly medium: "audio" }>).render({
                  id: value.id,
                  props,
                  controlDuration: context.controlDuration,
                  ...(context.resources === undefined ? {} : { resources: context.resources }),
                });
              },
            }],
          }
        : {
            pictureProcesses: [{
              symbol: spec.id,
              render(value, context) {
                const props = readSchemaValues(schema, value.parameters);
                return (spec as Extract<SdkProcessSpec<S>, { readonly medium?: "picture" }>).render({
                  id: value.id,
                  props,
                  controlDuration: context.controlDuration,
                  ...(context.resources === undefined ? {} : { resources: context.resources }),
                });
              },
            }],
          };

      const presets = spec.presets ?? [{ id: spec.id, title: spec.title }];
      const catalog: HypitPackageCatalogOffering[] = presets.map(preset => {
        const presetTitle = resolveTitleBinding(`sdk.catalog.${preset.id}.title`, preset.title, locBag);
        return {
          id: preset.id,
          kind: "hypit.nle-process",
          title: presetTitle.title,
          ...(presetTitle.titleMessage === undefined ? {} : { titleMessage: presetTitle.titleMessage }),
          ...((preset.subcategory ?? spec.subcategory) === undefined ? {} : { subcategory: preset.subcategory ?? spec.subcategory }),
          ...((preset.preview ?? spec.preview) === undefined ? {} : { preview: preset.preview ?? spec.preview }),
          value: {
            category: spec.category,
            medium,
            operator,
            parameters: readSchemaValues(schema, { ...defaults, ...(preset.props ?? {}) }) as Record<string, unknown>,
            ...((preset.timing ?? spec.timing) === undefined ? {} : { timing: preset.timing ?? spec.timing }),
          },
        };
      });
      const localization = finalizeLocalizationBag(locBag);

      return {
        package: packageName,
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          {
            kind: nleAuthoringContributionKind,
            value: { kind: nleAuthoringContributionKind, package: packageName, components: [], operators: [operatorAuthoring] } satisfies NleAuthoringContribution,
          },
          {
            kind: nleInspectorPresentationContributionKind,
            value: { kind: nleInspectorPresentationContributionKind, package: packageName, components: [], operators: [operatorInspector] } satisfies NleInspectorPresentationContribution,
          },
          { kind: nleRenderContributionKind, value: render },
        ],
        catalog,
      };
    },
  };
}

export function defineAdjust<S extends SdkSchemaShape = Record<string, never>>(
  spec: SdkAdjustSpec<S>,
): HypitSdkDescriptor {
  const schema = (spec.props ?? {}) as S;
  const hasSchemaFields = Object.keys(schema).length > 0;
  return {
    hypitSdkKind: "adjust",
    toHypitPackage(packageName: string): HypitPackageModule {
      const operator = { package: packageName, symbol: spec.id };
      const defaults = defaultSchemaValues(schema) as Record<string, unknown>;
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding(`sdk.adjust.${spec.id}.title`, spec.title, locBag);
      const operatorAuthoring: NleOperatorParameterAuthoring = {
        operator,
        editParameters: (operation, { parameters }) =>
          hasSchemaFields ? applySchemaOperation(schema, parameters, operation) : parameters,
      };
      const operatorInspector: NleInspectorOperatorPresentation = {
        operator,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(spec.processTiming === false ? { processTiming: false as const } : {}),
        ...(spec.inspector !== undefined
          ? { project: ({ parameters }, text) => spec.inspector!(readSchemaValues(schema, parameters), text) }
          : hasSchemaFields
            ? {
                project: ({ parameters }, text) => {
                  const resolveLabel = (label: LocalizedLabel) => resolveLocalizedLabel(label, text.locale, text);
                  const form = projectSchemaForm(schema, parameters, resolveLabel);
                  return form ?? { fields: [{ id: "_info", label: resolveLocalizedText(sdkFallbackInfoLabels.adjustment, text.locale), control: "readout", value: resolveLabel(spec.title) }] };
                },
              }
            : {}),
      };
      const render: NleRenderContribution = {
        pictureProcesses: [{
          symbol: spec.id,
          render(value, context) {
            const props = readSchemaValues(schema, value.parameters);
            return spec.render({
              id: value.id,
              props,
              controlDuration: context.controlDuration,
              ...(context.resources === undefined ? {} : { resources: context.resources }),
            });
          },
        }],
      };

      const presets = spec.presets ?? [{ id: spec.id, title: spec.title }];
      const attachOnItem = spec.onItem !== false;
      const catalog: HypitPackageCatalogOffering[] = presets.map(preset => {
        const parameters = readSchemaValues(schema, { ...defaults, ...(preset.props ?? {}) }) as Record<string, unknown>;
        const presetTitle = resolveTitleBinding(`sdk.catalog.${preset.id}.title`, preset.title, locBag);
        return {
          id: preset.id,
          kind: "hypit.nle-adjust",
          title: presetTitle.title,
          ...(presetTitle.titleMessage === undefined ? {} : { titleMessage: presetTitle.titleMessage }),
          ...((preset.subcategory ?? spec.subcategory) === undefined ? {} : { subcategory: preset.subcategory ?? spec.subcategory }),
          ...((preset.preview ?? spec.preview) === undefined ? {} : { preview: preset.preview ?? spec.preview }),
          value: {
            role: spec.role,
            duration: normalizeDuration(preset.duration ?? spec.duration, 5),
            operator,
            parameters,
            ...(attachOnItem ? { onItem: { medium: "picture" as const, operator, parameters } } : {}),
          },
        };
      });
      const localization = finalizeLocalizationBag(locBag);

      return {
        package: packageName,
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          {
            kind: nleAuthoringContributionKind,
            value: { kind: nleAuthoringContributionKind, package: packageName, components: [], operators: [operatorAuthoring] } satisfies NleAuthoringContribution,
          },
          {
            kind: nleInspectorPresentationContributionKind,
            value: { kind: nleInspectorPresentationContributionKind, package: packageName, components: [], operators: [operatorInspector] } satisfies NleInspectorPresentationContribution,
          },
          { kind: nleRenderContributionKind, value: render },
        ],
        catalog,
      };
    },
  };
}

export function defineTransition<S extends SdkSchemaShape = Record<string, never>>(
  spec: SdkTransitionSpec<S>,
): HypitSdkDescriptor {
  const schema = (spec.props ?? {}) as S;
  const hasSchemaFields = Object.keys(schema).length > 0;
  const medium = spec.medium ?? "picture";
  return {
    hypitSdkKind: "transition",
    toHypitPackage(packageName: string): HypitPackageModule {
      const operator = { package: packageName, symbol: spec.id };
      const defaults = defaultSchemaValues(schema) as Record<string, unknown>;
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding(`sdk.transition.${spec.id}.title`, spec.title, locBag);
      const transitionAuthoring: NleTransitionAuthoring = {
        operator,
        editParameters: (operation, { transition }) =>
          hasSchemaFields ? applySchemaOperation(schema, transition.parameters, operation) : transition.parameters,
      };
      const transitionInspector: NleInspectorTransitionPresentation = {
        operator,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(spec.inspector !== undefined
          ? { project: ({ transition }, text) => spec.inspector!(readSchemaValues(schema, transition.parameters), text) }
          : hasSchemaFields
            ? {
                project: ({ transition }, text) => {
                  const resolveLabel = (label: LocalizedLabel) => resolveLocalizedLabel(label, text.locale, text);
                  const form = projectSchemaForm(schema, transition.parameters, resolveLabel);
                  return {
                    fields: form?.fields ?? [{ id: "_info", label: resolveLocalizedText(sdkFallbackInfoLabels.transition, text.locale), control: "readout", value: resolveLabel(spec.title) }],
                    ...(form?.pairs === undefined ? {} : { pairs: form.pairs }),
                    ...(form?.groups === undefined ? {} : { groups: form.groups }),
                  };
                },
              }
            : {}),
      };
      const render: NleRenderContribution = medium === "audio"
        ? {
            audioTransitions: [{
              symbol: spec.id,
              render(value, context) {
                const props = readSchemaValues(schema, value.parameters);
                return (spec as Extract<SdkTransitionSpec<S>, { readonly medium: "audio" }>).render({
                  id: value.id,
                  props,
                  domain: context.domain,
                });
              },
            }],
          }
        : {
            transitions: [{
              symbol: spec.id,
              render(value, context) {
                const props = readSchemaValues(schema, value.parameters);
                return (spec as Extract<SdkTransitionSpec<S>, { readonly medium?: "picture" }>).render({
                  id: value.id,
                  props,
                  domain: context.domain,
                });
              },
            }],
          };

      const presets = spec.presets ?? [{ id: spec.id, title: spec.title }];
      const catalog: HypitPackageCatalogOffering[] = presets.map(preset => {
        const presetTitle = resolveTitleBinding(`sdk.catalog.${preset.id}.title`, preset.title, locBag);
        return {
          id: preset.id,
          kind: "hypit.nle-transition",
          title: presetTitle.title,
          ...(presetTitle.titleMessage === undefined ? {} : { titleMessage: presetTitle.titleMessage }),
          ...((preset.subcategory ?? spec.subcategory) === undefined ? {} : { subcategory: preset.subcategory ?? spec.subcategory }),
          ...((preset.preview ?? spec.preview) === undefined ? {} : { preview: preset.preview ?? spec.preview }),
          value: {
            operator,
            parameters: readSchemaValues(schema, { ...defaults, ...(preset.props ?? {}) }) as Record<string, unknown>,
            duration: normalizeDuration(preset.duration ?? spec.duration, 1),
          },
        };
      });
      const localization = finalizeLocalizationBag(locBag);

      return {
        package: packageName,
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          {
            kind: nleAuthoringContributionKind,
            value: { kind: nleAuthoringContributionKind, package: packageName, components: [], operators: [], transitions: [transitionAuthoring] } satisfies NleAuthoringContribution,
          },
          {
            kind: nleInspectorPresentationContributionKind,
            value: { kind: nleInspectorPresentationContributionKind, package: packageName, components: [], operators: [], transitions: [transitionInspector] } satisfies NleInspectorPresentationContribution,
          },
          { kind: nleRenderContributionKind, value: render },
        ],
        catalog,
      };
    },
  };
}

function mergeHypitPackages(
  packageName: string,
  modules: readonly HypitPackageModule[],
  localization?: HypitPackageLocalization,
): HypitPackageModule {
  const definitions: NleComponentDefinition[] = [];
  const authoringComponents: NleComponentAuthoring[] = [];
  const authoringOperators: NleOperatorParameterAuthoring[] = [];
  const authoringTransitions: NleTransitionAuthoring[] = [];
  const inspectorComponents: NleInspectorComponentPresentation[] = [];
  const inspectorOperators: NleInspectorOperatorPresentation[] = [];
  const inspectorTransitions: NleInspectorTransitionPresentation[] = [];
  const renderComponents: NonNullable<NleRenderContribution["components"]>[number][] = [];
  const renderPictureProcesses: NonNullable<NleRenderContribution["pictureProcesses"]>[number][] = [];
  const renderAudioProcesses: NonNullable<NleRenderContribution["audioProcesses"]>[number][] = [];
  const renderTransitions: NonNullable<NleRenderContribution["transitions"]>[number][] = [];
  const renderAudioTransitions: NonNullable<NleRenderContribution["audioTransitions"]>[number][] = [];
  const renderReconstructions: NonNullable<NleRenderContribution["pictureReconstructions"]>[number][] = [];
  const extraContributions: HypitPackageModule["contributions"][number][] = [];
  const catalog: HypitPackageCatalogOffering[] = [];

  for (const mod of modules) {
    catalog.push(...mod.catalog);
    for (const contribution of mod.contributions) {
      if (contribution.kind === nleComponentDefinitionKind) {
        definitions.push(...(contribution.value as NleComponentDefinitionContribution).components);
      } else if (contribution.kind === nleAuthoringContributionKind) {
        const val = contribution.value as NleAuthoringContribution;
        authoringComponents.push(...val.components);
        authoringOperators.push(...val.operators);
        authoringTransitions.push(...(val.transitions ?? []));
      } else if (contribution.kind === nleInspectorPresentationContributionKind) {
        const val = contribution.value as NleInspectorPresentationContribution;
        inspectorComponents.push(...val.components);
        inspectorOperators.push(...val.operators);
        inspectorTransitions.push(...(val.transitions ?? []));
      } else if (contribution.kind === nleRenderContributionKind) {
        const val = contribution.value as NleRenderContribution;
        renderComponents.push(...(val.components ?? []));
        renderPictureProcesses.push(...(val.pictureProcesses ?? []));
        renderAudioProcesses.push(...(val.audioProcesses ?? []));
        renderTransitions.push(...(val.transitions ?? []));
        renderAudioTransitions.push(...(val.audioTransitions ?? []));
        renderReconstructions.push(...(val.pictureReconstructions ?? []));
      } else {
        extraContributions.push(contribution);
      }
    }
  }

  const contributions: HypitPackageModule["contributions"][number][] = [...extraContributions];
  if (definitions.length > 0) {
    contributions.push({
      kind: nleComponentDefinitionKind,
      value: { kind: nleComponentDefinitionKind, package: packageName, components: definitions } satisfies NleComponentDefinitionContribution,
    });
  }
  if (authoringComponents.length > 0 || authoringOperators.length > 0 || authoringTransitions.length > 0) {
    contributions.push({
      kind: nleAuthoringContributionKind,
      value: {
        kind: nleAuthoringContributionKind,
        package: packageName,
        components: authoringComponents,
        operators: authoringOperators,
        ...(authoringTransitions.length === 0 ? {} : { transitions: authoringTransitions }),
      } satisfies NleAuthoringContribution,
    });
  }
  if (inspectorComponents.length > 0 || inspectorOperators.length > 0 || inspectorTransitions.length > 0) {
    contributions.push({
      kind: nleInspectorPresentationContributionKind,
      value: {
        kind: nleInspectorPresentationContributionKind,
        package: packageName,
        components: inspectorComponents,
        operators: inspectorOperators,
        ...(inspectorTransitions.length === 0 ? {} : { transitions: inspectorTransitions }),
      } satisfies NleInspectorPresentationContribution,
    });
  }
  const render: NleRenderContribution = {
    ...(renderComponents.length === 0 ? {} : { components: renderComponents }),
    ...(renderPictureProcesses.length === 0 ? {} : { pictureProcesses: renderPictureProcesses }),
    ...(renderAudioProcesses.length === 0 ? {} : { audioProcesses: renderAudioProcesses }),
    ...(renderTransitions.length === 0 ? {} : { transitions: renderTransitions }),
    ...(renderAudioTransitions.length === 0 ? {} : { audioTransitions: renderAudioTransitions }),
    ...(renderReconstructions.length === 0 ? {} : { pictureReconstructions: renderReconstructions }),
  };
  if (Object.keys(render).length > 0) {
    contributions.push({ kind: nleRenderContributionKind, value: render });
  }

  const mergedLocalization = mergeLocalizations(modules, localization);

  return {
    package: packageName,
    ...(mergedLocalization === undefined ? {} : { localization: mergedLocalization }),
    contributions,
    catalog,
  };
}

export function definePack(spec: {
  readonly package: string;
  readonly localization?: HypitPackageLocalization;
  readonly entries: readonly HypitSdkDescriptor[];
}): HypitPackageModule;
export function definePack(spec: {
  readonly localization?: HypitPackageLocalization;
  readonly entries: readonly HypitSdkDescriptor[];
}): HypitSdkDescriptor;
export function definePack(spec: {
  readonly package?: string;
  readonly localization?: HypitPackageLocalization;
  readonly entries: readonly HypitSdkDescriptor[];
}): HypitSdkDescriptor | HypitPackageModule {
  const build = (packageName: string): HypitPackageModule =>
    mergeHypitPackages(packageName, spec.entries.map(entry => entry.toHypitPackage(packageName)), spec.localization);
  if (spec.package !== undefined) {
    return build(spec.package);
  }
  return {
    hypitSdkKind: "pack",
    toHypitPackage: build,
  };
}
