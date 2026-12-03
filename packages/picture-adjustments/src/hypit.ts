import type { NleRenderContribution } from "@hypit/nle-delivery";
import {
  createNleAuthoringContribution, createNleInspectorPresentationContribution,
} from "@hypit/nle/surface";
import { closeGradeEffect } from "./close-grade.js";
import { editGrade, projectGrade } from "./grade-inspector.js";
import { gradeOperator, neutralGradeParameters, readGradeParameters } from "./grade.js";

const packageName = gradeOperator.package;
const duration = { ticks: "5", timeBase: { numerator: 1, denominator: 1 } };

const authoring = createNleAuthoringContribution({
  package: packageName, operators: [{ operator: gradeOperator, editParameters: (operation, { parameters }) => editGrade(operation, parameters) }],
});
const inspector = createNleInspectorPresentationContribution({
  package: packageName, operators: [{ operator: gradeOperator, title: "调节", project: ({ parameters }) => projectGrade(parameters) }],
});
const render = { pictureProcesses: [{
  symbol: gradeOperator.symbol,
  render(_process, { parameters, controlDuration }) {
    return closeGradeEffect(readGradeParameters(parameters), controlDuration);
  },
}] } satisfies NleRenderContribution;

export const hypitPackage = {
  package: packageName,
  contributions: [
    { kind: authoring.kind, value: authoring },
    { kind: inspector.kind, value: inspector },
    { kind: "hypit.nle-render", value: render },
  ],
  catalog: [
    { id: "grade", kind: "hypit.nle-adjust", title: "新建调节", value: {
      medium: "picture", role: "adjustment", operator: gradeOperator, parameters: neutralGradeParameters(), duration,
    } },
    { id: "lift-shadows", kind: "hypit.nle-adjust", title: "柔和明暗", value: {
      medium: "picture", role: "adjustment", operator: gradeOperator,
      parameters: { ...neutralGradeParameters(), light: { exposure: 0.15, contrast: -0.2, shadows: 0.08, whites: -0.08 } }, duration,
    } },
  ],
};
