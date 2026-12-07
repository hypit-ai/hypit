import { htmlVisualDependencyUrl, type HtmlVisual, type HtmlVisualDependency } from "@hypit/picture-program";
import type { HypitPackageCatalogOffering, HypitPackageLocalization, HypitPackageModule } from "@hypit/project";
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
  readonly temporal?: HtmlVisual["temporal"];
  readonly spatial?: HtmlVisual["spatial"];
};

export type SdkComponentRenderResult = string | SdkComponentHtmlResult | NleComponentPicture;

export type SdkComponentPreset<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly title: string;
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
  readonly title: string;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly sourceTime?: (props: InferSchema<S>) => NleSourceTimeBounds;
  readonly layout?: NlePictureLayout | ((canvas: NleCanvas) => NlePictureLayout);
  readonly props?: S;
  readonly presets?: readonly SdkComponentPreset<S>[];
  readonly inspector?: (props: InferSchema<S>) => NleInspectorFormDraft;
  readonly render: (ctx: SdkComponentRenderContext<S>) => SdkComponentRenderResult;
} & ComponentRoleFields<S>;

export type SdkProcessCategory = "style" | "animation" | "effect";

export type SdkProcessPreset<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly title: string;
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
  readonly title: string;
  readonly category: SdkProcessCategory;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly timing?: Extract<NleProcessControlTime, { readonly edge: "start" | "end" }>;
  readonly processTiming?: false;
  readonly props?: S;
  readonly presets?: readonly SdkProcessPreset<S>[];
  readonly inspector?: (props: InferSchema<S>) => NleInspectorOperatorDraft;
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
  readonly title: string;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly props?: Readonly<Record<string, unknown>> | Partial<InferSchema<S>>;
};

export type SdkAdjustSpec<S extends SdkSchemaShape = SdkSchemaShape> = {
  readonly id: string;
  readonly title: string;
  readonly role: SdkAdjustRole;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly processTiming?: false;
  /** When true (default), dropping onto a clip also attaches this operator directly to the clip's processes[]. */
  readonly onItem?: boolean;
  readonly props?: S;
  readonly presets?: readonly SdkAdjustPreset<S>[];
  readonly inspector?: (props: InferSchema<S>) => NleInspectorOperatorDraft;
  readonly render: (ctx: SdkProcessRenderContext<S>) => NlePictureProcessEffect;
};

export type SdkTransitionPreset<S extends SdkSchemaShape> = {
  readonly id: string;
  readonly title: string;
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
  readonly title: string;
  readonly subcategory?: string;
  readonly preview?: SdkPreview;
  readonly duration?: SdkDuration;
  readonly props?: S;
  readonly presets?: readonly SdkTransitionPreset<S>[];
  readonly inspector?: (props: InferSchema<S>) => Omit<NleInspectorFormDraft, "collections" | "curvePlot" | "colorWheels">;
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
  if (role === "effect" || role === "picture") {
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
  const visual: HtmlVisual = {
    html: result.html,
    ...(result.css === undefined ? {} : { css: result.css }),
    ...(result.setup === undefined ? {} : { setup: result.setup }),
    ...(result.data === undefined ? {} : { data: result.data }),
    ...(result.dependencies === undefined ? {} : { dependencies: result.dependencies }),
    ...(result.temporal === undefined ? {} : { temporal: result.temporal }),
    ...(result.spatial === undefined ? {} : { spatial: result.spatial }),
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
        title: spec.title,
        ...(spec.inspector !== undefined
          ? { project: ({ item }) => spec.inspector!(readSchemaValues(schema, item.parameters)) }
          : hasSchemaFields
            ? {
                project: ({ item }) => {
                  const form = projectSchemaForm(schema, item.parameters);
                  return form ?? { fields: [{ id: "_info", label: "组件", control: "readout", value: spec.title }] };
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
        return {
          id: preset.id,
          kind: "hypit.nle-component",
          title: preset.title,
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

      return {
        package: packageName,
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
      const operatorAuthoring: NleOperatorParameterAuthoring = {
        operator,
        editParameters: (operation, { parameters }) =>
          hasSchemaFields ? applySchemaOperation(schema, parameters, operation) : parameters,
      };
      const operatorInspector: NleInspectorOperatorPresentation = {
        operator,
        title: spec.title,
        ...(spec.processTiming === false ? { processTiming: false as const } : {}),
        ...(spec.inspector !== undefined
          ? { project: ({ parameters }) => spec.inspector!(readSchemaValues(schema, parameters)) }
          : hasSchemaFields
            ? {
                project: ({ parameters }) => {
                  const form = projectSchemaForm(schema, parameters);
                  return form ?? { fields: [{ id: "_info", label: "处理", control: "readout", value: spec.title }] };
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
      const catalog: HypitPackageCatalogOffering[] = presets.map(preset => ({
        id: preset.id,
        kind: "hypit.nle-process",
        title: preset.title,
        ...((preset.subcategory ?? spec.subcategory) === undefined ? {} : { subcategory: preset.subcategory ?? spec.subcategory }),
        ...((preset.preview ?? spec.preview) === undefined ? {} : { preview: preset.preview ?? spec.preview }),
        value: {
          category: spec.category,
          medium,
          operator,
          parameters: readSchemaValues(schema, { ...defaults, ...(preset.props ?? {}) }) as Record<string, unknown>,
          ...((preset.timing ?? spec.timing) === undefined ? {} : { timing: preset.timing ?? spec.timing }),
        },
      }));

      return {
        package: packageName,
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
      const operatorAuthoring: NleOperatorParameterAuthoring = {
        operator,
        editParameters: (operation, { parameters }) =>
          hasSchemaFields ? applySchemaOperation(schema, parameters, operation) : parameters,
      };
      const operatorInspector: NleInspectorOperatorPresentation = {
        operator,
        title: spec.title,
        ...(spec.processTiming === false ? { processTiming: false as const } : {}),
        ...(spec.inspector !== undefined
          ? { project: ({ parameters }) => spec.inspector!(readSchemaValues(schema, parameters)) }
          : hasSchemaFields
            ? {
                project: ({ parameters }) => {
                  const form = projectSchemaForm(schema, parameters);
                  return form ?? { fields: [{ id: "_info", label: "调节", control: "readout", value: spec.title }] };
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
        return {
          id: preset.id,
          kind: "hypit.nle-adjust",
          title: preset.title,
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

      return {
        package: packageName,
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
      const transitionAuthoring: NleTransitionAuthoring = {
        operator,
        editParameters: (operation, { transition }) =>
          hasSchemaFields ? applySchemaOperation(schema, transition.parameters, operation) : transition.parameters,
      };
      const transitionInspector: NleInspectorTransitionPresentation = {
        operator,
        title: spec.title,
        ...(spec.inspector !== undefined
          ? { project: ({ transition }) => spec.inspector!(readSchemaValues(schema, transition.parameters)) }
          : hasSchemaFields
            ? {
                project: ({ transition }) => {
                  const form = projectSchemaForm(schema, transition.parameters);
                  return {
                    fields: form?.fields ?? [{ id: "_info", label: "转场", control: "readout", value: spec.title }],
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
      const catalog: HypitPackageCatalogOffering[] = presets.map(preset => ({
        id: preset.id,
        kind: "hypit.nle-transition",
        title: preset.title,
        ...((preset.subcategory ?? spec.subcategory) === undefined ? {} : { subcategory: preset.subcategory ?? spec.subcategory }),
        ...((preset.preview ?? spec.preview) === undefined ? {} : { preview: preset.preview ?? spec.preview }),
        value: {
          operator,
          parameters: readSchemaValues(schema, { ...defaults, ...(preset.props ?? {}) }) as Record<string, unknown>,
          duration: normalizeDuration(preset.duration ?? spec.duration, 1),
        },
      }));

      return {
        package: packageName,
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

  return {
    package: packageName,
    ...(localization === undefined ? {} : { localization }),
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
