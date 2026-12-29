import type { NleAuthoringContribution, NleInspectorPresentationContribution } from "@hypit/nle/surface";
import type { NleRenderContribution } from "@hypit/nle/delivery";
import { definePackage } from "@hypit/nle/sdk";
import type { HypitPackageModule } from "@hypit/project";
import {
  assertColorFineAnimations,
  colorFineAnimatablePaths,
  colorFineDeclaredAssetSlots,
  describeColorFineParameters,
  neutralColorFineParameters,
} from "./parameters.js";
import { renderColorFine } from "./render.js";
import { colorFineParameterGroup, editColorFine, projectColorFine } from "./inspector.js";
import { colorFineLocalization } from "./localization.js";
import { anamorphicFlareEffect, bloomEffect, halationEffect } from "./optics.js";
import { depthFogEffect, depthGradeEffect } from "./depth.js";

const packageName = "@hypit.color/color-fine";
const duration = { ticks: "5", timeBase: { numerator: 1, denominator: 1 } };
const gradeSymbol = { package: packageName, symbol: "grade" };

const opticsPack = definePackage({
  package: packageName,
  entries: [bloomEffect, halationEffect, anamorphicFlareEffect, depthFogEffect, depthGradeEffect],
});
const opticsAuthoring = opticsPack.contributions.find(
  (c): c is { readonly kind: "hypit.nle-authoring"; readonly value: NleAuthoringContribution } => c.kind === "hypit.nle-authoring",
)?.value;
const opticsInspector = opticsPack.contributions.find(
  (c): c is { readonly kind: "hypit.nle-inspector-presentation"; readonly value: NleInspectorPresentationContribution } => c.kind === "hypit.nle-inspector-presentation",
)?.value;
const opticsRender = opticsPack.contributions.find(
  (c): c is { readonly kind: "hypit.nle-render"; readonly value: NleRenderContribution } => c.kind === "hypit.nle-render",
)?.value;

const authoring: NleAuthoringContribution = {
  kind: "hypit.nle-authoring",
  package: packageName,
  components: [],
  operators: [
    {
      operator: gradeSymbol,
      parameterGroups: [colorFineParameterGroup],
      declaredAssetSlots: colorFineDeclaredAssetSlots,
      describeParameters: describeColorFineParameters,
      animation: {
        properties: () => colorFineAnimatablePaths,
        validate: (_parameters, animations, assets) => assertColorFineAnimations(animations, assets?.["grade.lut"] !== undefined),
      },
      editParameters: (operation, { parameters }) => editColorFine(operation, parameters),
    },
    ...(opticsAuthoring?.operators ?? []),
  ],
};

const inspector: NleInspectorPresentationContribution = {
  kind: "hypit.nle-inspector-presentation",
  package: packageName,
  components: [],
  operators: [
    {
      operator: gradeSymbol,
      title: "Color Grading",
      titleMessage: "grade.title",
      processTiming: false,
      animatablePaths: colorFineAnimatablePaths,
      project: ({ parameters, process }, text) => projectColorFine(parameters, process.assets, text),
    },
    ...(opticsInspector?.operators ?? []),
  ],
};

const render: NleRenderContribution = {
  pictureProcesses: [
    {
      symbol: "grade",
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
      render: (_value, { parameters, scopeDuration, controlDuration, animations, compiledAnimations, resources }) => renderColorFine(parameters, scopeDuration ?? controlDuration, animations, resources, compiledAnimations),
    },
    ...(opticsRender?.pictureProcesses ?? []),
  ],
};

export const hypitPackage = {
  package: packageName,
  localization: colorFineLocalization,
  contributions: [
    { kind: authoring.kind, value: authoring },
    { kind: inspector.kind, value: inspector },
    { kind: "hypit.nle-render", value: render },
  ],
  catalog: [
    {
      id: "grade",
      title: "Color Grading",
      titleMessage: "grade.title",
      kind: "hypit.nle-process",
      value: {
        medium: "picture",
        scopes: ["item", "adjust"],
        temporal: false,
        operator: gradeSymbol,
        parameters: neutralColorFineParameters(),
        duration,
      },
    },
    ...(opticsPack.catalog ?? []),
  ],
} satisfies HypitPackageModule;
