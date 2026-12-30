import type { HypitComponentLocalization, HypitComponentModule, LocalizedLabel } from "@hypit/project";
import type { NlePictureProcessScope } from "../../index.js";
import { nleRenderContributionKind, type NleRenderContribution } from "../../delivery/index.js";
import {
  nleAuthoringContributionKind,
  nleInspectorPresentationContributionKind,
  type NleAuthoringContribution,
  type NleInspectorPresentationContribution,
} from "../../surface/index.js";
import {
  deepMergeParameters,
  finalizeLocalizationBag,
  mergeComponentLocalizations,
  nleComponentSpecKind,
  normalizeDuration,
  resolveTitleBinding,
  type HypitSdkDescriptor,
  type LocalizationBag,
  type NleComponentSpecContribution,
  type SdkDuration,
} from "../define.js";
import { colorFineParameterGroup, editColorFine, projectColorFine } from "./inspector.js";
import {
  assertColorFineAnimations,
  assertColorFineParameters,
  colorFineAnimatablePaths,
  colorFineDeclaredAssetSlots,
  describeColorFineParameters,
  neutralColorFineParameters,
} from "./parameters.js";
import { renderColorFine } from "./render.js";

export type CreateColorGradeProcessOptions = {
  readonly title?: LocalizedLabel;
  readonly scopes?: readonly NlePictureProcessScope[];
  readonly duration?: SdkDuration;
  readonly defaultParameters?: Readonly<Record<string, unknown>>;
  readonly localization?: HypitComponentLocalization;
};

/** Narrow SDK primitive building a full color-grading Process (wheels, curves, LUT, detail). */
export function createColorGradeProcess(options: CreateColorGradeProcessOptions = {}): HypitSdkDescriptor {
  const scopes: readonly NlePictureProcessScope[] = options.scopes === undefined ? ["item", "adjust"] : [...options.scopes];
  const duration = normalizeDuration(options.duration, 5);
  const defaults = options.defaultParameters === undefined
    ? neutralColorFineParameters()
    : deepMergeParameters(neutralColorFineParameters(), options.defaultParameters);
  assertColorFineParameters(defaults);
  const titleLabel = options.title ?? "Color Grading";

  return {
    hypitSdkKind: "process",
    toHypitComponent(componentName: string): HypitComponentModule {
      const locBag: LocalizationBag = new Map();
      const specTitle = resolveTitleBinding("sdk.title", titleLabel, locBag);

      const authoring: NleAuthoringContribution = {
        kind: nleAuthoringContributionKind,
        component: componentName,
        components: [],
        operators: [{
          operator: componentName,
          parameterGroups: [colorFineParameterGroup],
          declaredAssetSlots: colorFineDeclaredAssetSlots,
          describeParameters: describeColorFineParameters,
          animation: {
            properties: () => colorFineAnimatablePaths,
            validate: (_parameters, animations, assets) =>
              assertColorFineAnimations(animations, assets?.["grade.lut"] !== undefined),
          },
          editParameters: (operation, { parameters }) => editColorFine(operation, parameters),
        }],
      };

      const inspector: NleInspectorPresentationContribution = {
        kind: nleInspectorPresentationContributionKind,
        component: componentName,
        components: [],
        operators: [{
          operator: componentName,
          title: specTitle.title,
          ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
          processTiming: false,
          animatablePaths: colorFineAnimatablePaths,
          project: ({ parameters, process }, text) => projectColorFine(parameters, process.assets, text),
        }],
      };

      const render: NleRenderContribution = {
        pictureProcess: {
          capabilities: {
            color: {
              amplifiesSuperWhite: ({ numericValues }) =>
                (numericValues("grade.exposure")?.some(v => v > 0.05) ?? false),
              appliesDisplayRolloff: ({ numericValues, assets }) => {
                if (assets?.["grade.lut"] !== undefined) {
                  const lutAmount = numericValues("grade.lut.amount");
                  if (lutAmount === undefined || lutAmount.length === 0 || lutAmount.every(v => v > 1e-4)) {
                    return true;
                  }
                }
                const rolloff = numericValues("grade.rolloff");
                return rolloff !== undefined && rolloff.length > 0 && rolloff.every(v => v > 1e-4);
              },
            },
          },
          render: (_value, { parameters, scopeDuration, controlDuration, animations, compiledAnimations, resources }) =>
            renderColorFine(parameters, scopeDuration ?? controlDuration, animations, resources, compiledAnimations),
        },
      };

      const componentSpec: NleComponentSpecContribution = {
        kind: nleComponentSpecKind,
        component: componentName,
        role: "process",
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        medium: "picture",
        scopes,
        temporal: false,
        ...(scopes.includes("adjust") ? { duration } : {}),
        defaultParameters: defaults,
        normalizeParameters: raw => {
          const merged = deepMergeParameters(defaults, raw);
          assertColorFineParameters(merged);
          return merged;
        },
      };

      const localization = mergeComponentLocalizations(finalizeLocalizationBag(locBag), options.localization);

      return {
        component: componentName,
        title: specTitle.title,
        ...(specTitle.titleMessage === undefined ? {} : { titleMessage: specTitle.titleMessage }),
        ...(localization === undefined ? {} : { localization }),
        contributions: [
          { kind: nleComponentSpecKind, value: componentSpec },
          { kind: authoring.kind, value: authoring },
          { kind: inspector.kind, value: inspector },
          { kind: nleRenderContributionKind, value: render },
        ],
      };
    },
  };
}
