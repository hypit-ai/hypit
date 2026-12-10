import type { NleAuthoringContribution, NleInspectorPresentationContribution } from "@hypit/nle/surface";
import type { NleRenderContribution } from "@hypit/nle/delivery";
import type { HypitPackageModule } from "@hypit/project";
import { neutralColorFineParameters } from "./parameters.js";
import { renderColorFine } from "./render.js";
import { editColorFine, projectColorFine } from "./inspector.js";
import { colorFineLocalization } from "./localization.js";

const packageName = "@hypit/color-fine";
const duration = { ticks: "5", timeBase: { numerator: 1, denominator: 1 } };
const gradeSymbol = { package: packageName, symbol: "grade" };

const authoring: NleAuthoringContribution = {
  kind: "hypit.nle-authoring",
  package: packageName,
  components: [],
  operators: [
    { operator: gradeSymbol, editParameters: (operation, { parameters }) => editColorFine(operation, parameters) },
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
      project: ({ parameters, process }, text) => projectColorFine(parameters, process.assets, text),
    },
  ],
};

const render: NleRenderContribution = {
  pictureProcesses: [
    { symbol: "grade", render: (_value, { parameters, scopeDuration, controlDuration, animations, resources }) => renderColorFine(parameters, scopeDuration ?? controlDuration, animations, resources) },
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
      kind: "hypit.nle-adjust",
      value: {
        role: "filter",
        operator: gradeSymbol,
        parameters: neutralColorFineParameters(),
        duration,
        onItem: { medium: "picture", operator: gradeSymbol, parameters: neutralColorFineParameters() },
      },
    },
  ],
} satisfies HypitPackageModule;
