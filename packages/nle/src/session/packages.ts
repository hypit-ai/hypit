import { acceptsNleAdjustTrackRole, assertImplementationBinding, assertNleGrade, assertNlePictureLayout, assertPackageSymbol,
  neutralNleGrade, type NleCanvas, type NleGrade, type NlePictureLayout, type NleProcessControlTime, type PackageSymbol } from "../index.js";
import {
  createNleAuthoringHost,
  resolveNleComponentDefinitions,
  nleAuthoringContributionKind,
  nleInspectorPresentationContributionKind,
  type NleAuthoringContribution,
  type NleAuthoringHost,
  type NleInspectorPresentationContribution,
  type NleComponentDefinitions,
} from "../surface/index.js";
import {
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import type { ProjectPackageCatalogResolution, ProjectPackageEnvironment } from "@hypit/project";
import type { NleStudioAdjustCatalogEntry, NleStudioComponentCatalogEntry, NleStudioProcessCatalogEntry } from "./protocol.js";

export const nleStudioComponentOfferingKind = "hypit.nle-component";
export const nleStudioAdjustOfferingKind = "hypit.nle-adjust";
export const nleStudioProcessOfferingKind = "hypit.nle-process";
export const nleStudioTransitionOfferingKind = "hypit.nle-transition";

export type NleStudioComponentOfferingValue = {
  readonly component: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration: ExactTemporalValue;
  readonly layout?: NlePictureLayout | ((canvas: NleCanvas) => NlePictureLayout);
};

export type NleStudioComponentOffering = {
  readonly package: string;
  readonly id: string;
  readonly title: string;
  readonly role: NleStudioComponentCatalogEntry["role"];
  readonly value: NleStudioComponentOfferingValue;
};

type NleStudioOperatorRecipe = {
  readonly medium: "picture" | "audio";
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
};

type NleStudioProcessTiming = Extract<NleProcessControlTime, { edge: "start" | "end" }>;

type NleStudioProcessRecipe = NleStudioOperatorRecipe & {
  readonly timing?: NleStudioProcessTiming;
};

export type NleStudioProcessOfferingValue = NleStudioProcessRecipe & {
  readonly category: NleStudioProcessCatalogEntry["category"];
};

/**
 * Adjust is Picture processing over the Picture accumulated below its Track position: a first-class grade, which can
 * also grade one dropped Item, or a package Operator with an optional recipe for one dropped Item.
 */
export type NleStudioAdjustOfferingValue = {
  readonly role: NleStudioAdjustCatalogEntry["role"];
  readonly duration: ExactTemporalValue;
} & ({ readonly grade: NleGrade } | Omit<NleStudioOperatorRecipe, "medium"> & { readonly onItem?: NleStudioProcessRecipe });

/** NLE owns the grade, so a neutral one is always offered. */
export const nleStudioGradeOffering = { package: "@hypit/nle", id: "grade" } as const;

export type NleStudioProcessOffering = {
  readonly package: string;
  readonly id: string;
  readonly title: string;
  readonly value: NleStudioProcessOfferingValue;
};

export type NleStudioAdjustOffering = {
  readonly package: string;
  readonly id: string;
  readonly title: string;
  readonly value: NleStudioAdjustOfferingValue;
};

export type NleStudioTransitionOfferingValue = {
  readonly operator: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration: ExactTemporalValue;
};

export type NleStudioTransitionOffering = {
  readonly package: string;
  readonly id: string;
  readonly title: string;
  readonly value: NleStudioTransitionOfferingValue;
};

export type NleStudioPackageBridge = {
  readonly authoring: NleAuthoringHost;
  readonly componentDefinitions: NleComponentDefinitions;
  readonly inspectorPresentations: readonly NleInspectorPresentationContribution[];
  readonly components: readonly NleStudioComponentOffering[];
  readonly adjusts: readonly NleStudioAdjustOffering[];
  readonly processes: readonly NleStudioProcessOffering[];
  readonly transitions: readonly NleStudioTransitionOffering[];
  readonly component: (packageName: string, offering: string) => NleStudioComponentOffering | undefined;
  readonly adjust: (packageName: string, offering: string) => NleStudioAdjustOffering | undefined;
  readonly process: (packageName: string, offering: string) => NleStudioProcessRecipe | undefined;
  readonly transition: (packageName: string, offering: string) => NleStudioTransitionOffering | undefined;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertClosedRecord(value: unknown, label: string): asserts value is Readonly<Record<string, unknown>> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
}

function contribution<Value extends { readonly kind: string; readonly package: string }>(
  packages: ProjectPackageEnvironment,
  kind: string,
): readonly Value[] {
  return packages.contributions(kind).map((entry) => {
    assert(entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
      `Project package ${entry.package} contribution ${kind} must be an object.`);
    const value = entry.value as Value;
    assert(value.kind === kind, `Project package ${entry.package} contribution ${kind} declares a different kind.`);
    assert(value.package === entry.package,
      `Project package ${entry.package} contribution ${kind} declares a different package owner.`);
    return value;
  });
}

function componentOffering(entry: ProjectPackageCatalogResolution, definitions: NleComponentDefinitions): NleStudioComponentOffering {
  const label = `NLE Studio Component offering ${entry.package}#${entry.id}`;
  assert(entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
    `${label} value must be an object.`);
  const value = entry.value as Readonly<Record<string, unknown>>;
  assert(Object.keys(value).every((field) => ["component", "parameters", "duration", "layout"].includes(field))
    && ["component", "parameters", "duration"].every((field) => Object.hasOwn(value, field)),
  `${label} fields are invalid.`);
  assertPackageSymbol(value.component as PackageSymbol, `${label} Component`);
  const symbol = value.component as PackageSymbol;
  assert(symbol.package === entry.package, `${label} Component must be owned by its package.`);
  assertClosedRecord(value.parameters, `${label} parameters`);
  assertImplementationBinding({ implementation: symbol, parameters: value.parameters }, label);
  assertExactTemporalValue(value.duration as ExactTemporalValue, `${label} duration`);
  assert(compareExactTemporalValues(value.duration as ExactTemporalValue, exactTemporalZero()) > 0,
    `${label} duration must be positive.`);
  const layout = typeof value.layout === "function"
    ? value.layout as (canvas: NleCanvas) => NlePictureLayout
    : value.layout as NlePictureLayout | undefined;
  if (layout !== undefined && typeof layout !== "function") assertNlePictureLayout(layout, `${label} layout`);
  return {
    package: entry.package,
    id: entry.id,
    title: entry.title,
    role: definitions.definition(symbol).role,
    value: {
      component: structuredClone(symbol),
      parameters: structuredClone(value.parameters),
      duration: structuredClone(value.duration as ExactTemporalValue),
      ...(layout === undefined ? {} : { layout: typeof layout === "function" ? layout : structuredClone(layout) }),
    },
  };
}

function adjustOffering(entry: ProjectPackageCatalogResolution): NleStudioAdjustOffering {
  const label = `NLE Studio Adjust offering ${entry.package}#${entry.id}`;
  assert(entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
    `${label} value must be an object.`);
  const value = entry.value as Readonly<Record<string, unknown>>;
  if (Object.hasOwn(value, "grade")) {
    assert(Object.keys(value).every(field => ["role", "grade", "duration"].includes(field)), `${label} fields are invalid.`);
    assert(acceptsNleAdjustTrackRole(value.role, "picture"), `${label} role is invalid.`);
    assertNleGrade(value.grade, `${label} grade`);
    assertExactTemporalValue(value.duration as ExactTemporalValue, `${label} duration`);
    assert(compareExactTemporalValues(value.duration as ExactTemporalValue, exactTemporalZero()) > 0,
      `${label} duration must be positive.`);
    return { package: entry.package, id: entry.id, title: entry.title, value: {
      role: value.role, grade: structuredClone(value.grade), duration: structuredClone(value.duration as ExactTemporalValue),
    } };
  }
  const fields = ["role", "operator", "parameters", "duration"];
  assert(Object.keys(value).every(field => [...fields, "onItem"].includes(field))
    && fields.every(field => Object.hasOwn(value, field)),
  `${label} fields are invalid.`);
  assert(acceptsNleAdjustTrackRole(value.role, "picture"), `${label} role is invalid.`);
  assertPackageSymbol(value.operator as PackageSymbol, `${label} Operator`);
  const operator = value.operator as PackageSymbol;
  assert(operator.package === entry.package, `${label} Operator must be owned by its package.`);
  assertClosedRecord(value.parameters, `${label} parameters`);
  assertImplementationBinding({ implementation: operator, parameters: value.parameters }, label);
  assertExactTemporalValue(value.duration as ExactTemporalValue, `${label} duration`);
  assert(compareExactTemporalValues(value.duration as ExactTemporalValue, exactTemporalZero()) > 0,
    `${label} duration must be positive.`);
  return {
    package: entry.package,
    id: entry.id,
    title: entry.title,
    value: {
      role: value.role,
      operator: structuredClone(operator),
      parameters: structuredClone(value.parameters),
      duration: structuredClone(value.duration as ExactTemporalValue),
      ...(value.onItem === undefined ? {} : { onItem: processRecipe(value.onItem, entry.package, `${label} onItem`) }),
    },
  };
}

function processRecipe(value: unknown, owner: string, label: string): NleStudioProcessRecipe {
  assertClosedRecord(value, label);
  assert(Object.keys(value).every(key => ["medium", "operator", "parameters", "timing"].includes(key)),
    `${label} fields are invalid.`);
  assert(value.medium === "picture" || value.medium === "audio", `${label} medium is invalid.`);
  const operator = value.operator as PackageSymbol;
  assertPackageSymbol(operator, `${label} Operator`);
  assert(operator.package === owner, `${label} Operator must be owned by its package.`);
  assertClosedRecord(value.parameters, `${label} parameters`);
  assertImplementationBinding({ implementation: operator, parameters: value.parameters }, label);
  let timing: NleStudioProcessTiming | undefined;
  if (value.timing !== undefined) {
    const seed = value.timing;
    assertClosedRecord(seed, `${label} timing`);
    assert(Object.keys(seed).length === 3 && (seed.edge === "start" || seed.edge === "end"), `${label} timing is invalid.`);
    const duration = seed.duration as ExactTemporalValue;
    const controlDuration = seed.controlDuration as ExactTemporalValue;
    assertExactTemporalValue(duration, `${label} timing duration`);
    assertExactTemporalValue(controlDuration, `${label} timing control duration`);
    assert(compareExactTemporalValues(duration, exactTemporalZero()) > 0
      && compareExactTemporalValues(controlDuration, exactTemporalZero()) > 0, `${label} timing durations must be positive.`);
    timing = structuredClone({ edge: seed.edge, duration, controlDuration });
  }
  return {
    medium: value.medium, operator: structuredClone(operator), parameters: structuredClone(value.parameters),
    ...(timing === undefined ? {} : { timing }),
  };
}

function processOffering(entry: ProjectPackageCatalogResolution): NleStudioProcessOffering {
  const label = `NLE Studio Process offering ${entry.package}#${entry.id}`;
  assertClosedRecord(entry.value, label);
  const { category, ...recipe } = entry.value;
  assert(category === "style" || category === "animation" || category === "effect",
    `${label} requires an explicit style, animation or effect category.`);
  return { package: entry.package, id: entry.id, title: entry.title,
    value: { ...processRecipe(recipe, entry.package, label), category } };
}

function transitionOffering(entry: ProjectPackageCatalogResolution): NleStudioTransitionOffering {
  const label = `NLE Studio Transition offering ${entry.package}#${entry.id}`;
  assert(entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
    `${label} value must be an object.`);
  const value = entry.value as Readonly<Record<string, unknown>>;
  assert(Object.keys(value).length === 3
    && ["operator", "parameters", "duration"].every((field) => Object.hasOwn(value, field)),
    `${label} fields are invalid.`);
  assertPackageSymbol(value.operator as PackageSymbol, `${label} Operator`);
  const operator = value.operator as PackageSymbol;
  assert(operator.package === entry.package, `${label} Operator must be owned by its package.`);
  assertClosedRecord(value.parameters, `${label} parameters`);
  assertImplementationBinding({ implementation: operator, parameters: value.parameters }, label);
  assertExactTemporalValue(value.duration as ExactTemporalValue, `${label} duration`);
  assert(compareExactTemporalValues(value.duration as ExactTemporalValue, exactTemporalZero()) > 0,
    `${label} duration must be positive.`);
  return {
    package: entry.package,
    id: entry.id,
    title: entry.title,
    value: {
      operator: structuredClone(operator),
      parameters: structuredClone(value.parameters),
      duration: structuredClone(value.duration as ExactTemporalValue),
    },
  };
}

/** Assemble the NLE-facing capabilities of only the packages selected by this Project Boundary. */
export function createNleStudioPackageBridge(packages: ProjectPackageEnvironment): NleStudioPackageBridge {
  const authoringContributions = contribution<NleAuthoringContribution>(packages, nleAuthoringContributionKind);
  const componentDefinitions = resolveNleComponentDefinitions(packages);
  const inspectorPresentations = contribution<NleInspectorPresentationContribution>(
    packages, nleInspectorPresentationContributionKind,
  );
  const components = packages.catalog(nleStudioComponentOfferingKind).map(entry => componentOffering(entry, componentDefinitions));
  const adjusts: NleStudioAdjustOffering[] = [{
    ...nleStudioGradeOffering, title: "调节",
    value: { role: "adjustment", grade: neutralNleGrade(), duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } } },
  }, ...packages.catalog(nleStudioAdjustOfferingKind).map(adjustOffering)];
  const processes = packages.catalog(nleStudioProcessOfferingKind).map(processOffering);
  const transitions = packages.catalog(nleStudioTransitionOfferingKind).map(transitionOffering);
  const keys = new Set<string>();
  for (const entry of [...components, ...adjusts, ...processes, ...transitions]) {
    const key = `${entry.package}#${entry.id}`;
    assert(!keys.has(key), `NLE Studio catalog repeats ${key}.`);
    keys.add(key);
  }
  return {
    authoring: createNleAuthoringHost(authoringContributions),
    componentDefinitions,
    inspectorPresentations,
    components,
    adjusts,
    processes,
    transitions,
    component(packageName, offering) {
      return components.find((entry) => entry.package === packageName && entry.id === offering);
    },
    adjust(packageName, offering) {
      return adjusts.find((entry) => entry.package === packageName && entry.id === offering);
    },
    process(packageName, offering) {
      return processes.find(entry => entry.package === packageName && entry.id === offering)?.value
        ?? adjusts.flatMap(entry => entry.package === packageName && entry.id === offering && "onItem" in entry.value
          ? [entry.value.onItem] : [])[0];
    },
    transition(packageName, offering) {
      return transitions.find((entry) => entry.package === packageName && entry.id === offering);
    },
  };
}
