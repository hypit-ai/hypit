import { assertImplementationBinding, assertNlePicturePlacement, assertPackageSymbol,
  type NleCanvas, type NleComponentTimelineAppearance, type NlePicturePlacement, type NleProcessControlTime, type NleProcessScope, type PackageSymbol } from "../index.js";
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

export const nleStudioComponentOfferingKind = "hypit.nle-component";
export const nleStudioProcessOfferingKind = "hypit.nle-process";
export const nleStudioTransitionOfferingKind = "hypit.nle-transition";

export type NleStudioComponentOfferingValue = {
  readonly component: PackageSymbol;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration: ExactTemporalValue;
  readonly placement?: NlePicturePlacement | ((canvas: NleCanvas) => NlePicturePlacement);
};

export type NleStudioComponentOffering = {
  readonly package: string;
  readonly id: string;
  readonly title: string;
  readonly timeline: NleComponentTimelineAppearance;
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
  readonly scopes: readonly NleProcessScope[];
  readonly temporal: boolean;
  /** Default Adjust Item duration when `medium === "picture"` and `scopes` includes `"adjust"`. */
  readonly duration?: ExactTemporalValue;
};

export type NleStudioProcessOffering = {
  readonly package: string;
  readonly id: string;
  readonly title: string;
  readonly value: NleStudioProcessOfferingValue;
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
  readonly processes: readonly NleStudioProcessOffering[];
  readonly transitions: readonly NleStudioTransitionOffering[];
  readonly component: (packageName: string, offering: string) => NleStudioComponentOffering | undefined;
  readonly process: (packageName: string, offering: string) => NleStudioProcessOfferingValue | undefined;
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
  assert(Object.keys(value).every((field) => ["component", "parameters", "duration", "placement"].includes(field))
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
  const timeline = definitions.definition(symbol).timeline;
  const placement = typeof value.placement === "function"
    ? value.placement as (canvas: NleCanvas) => NlePicturePlacement
    : value.placement as NlePicturePlacement | undefined;
  if (placement !== undefined && typeof placement !== "function") assertNlePicturePlacement(placement, `${label} placement`);
  return {
    package: entry.package,
    id: entry.id,
    title: entry.title,
    timeline,
    value: {
      component: structuredClone(symbol),
      parameters: structuredClone(value.parameters),
      duration: structuredClone(value.duration as ExactTemporalValue),
      ...(placement === undefined ? {} : { placement: typeof placement === "function" ? placement : structuredClone(placement) }),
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
  const { scopes, temporal, duration, ...recipe } = entry.value;
  const parsed = processRecipe(recipe, entry.package, label);
  const validScope = (scope: unknown) => parsed.medium === "audio"
    ? (scope === "item" || scope === "track" || scope === "bus")
    : (scope === "item" || scope === "adjust");
  assert(Array.isArray(scopes) && scopes.length > 0 && new Set(scopes).size === scopes.length
    && scopes.every(validScope),
  `${label} scopes must be non-empty distinct values (${parsed.medium === "audio" ? '"item", "track", or "bus"' : '"item" or "adjust"'}).`);
  assert(typeof temporal === "boolean", `${label} temporal must be a boolean.`);
  const allowsAdjust = parsed.medium === "picture" && scopes.includes("adjust");
  let resolvedDuration: ExactTemporalValue | undefined;
  if (duration !== undefined) {
    assert(allowsAdjust, `${label} duration is only valid for picture processes with "adjust" scope.`);
    assertExactTemporalValue(duration as ExactTemporalValue, `${label} duration`);
    assert(compareExactTemporalValues(duration as ExactTemporalValue, exactTemporalZero()) > 0,
      `${label} duration must be positive.`);
    resolvedDuration = structuredClone(duration as ExactTemporalValue);
  } else if (allowsAdjust) {
    resolvedDuration = { ticks: "5", timeBase: { numerator: 1, denominator: 1 } };
  }
  return {
    package: entry.package,
    id: entry.id,
    title: entry.title,
    value: {
      ...parsed,
      scopes: [...scopes] as NleProcessScope[],
      temporal,
      ...(resolvedDuration === undefined ? {} : { duration: resolvedDuration }),
    },
  };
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
  const processes = packages.catalog(nleStudioProcessOfferingKind).map(processOffering);
  const transitions = packages.catalog(nleStudioTransitionOfferingKind).map(transitionOffering);
  const keys = new Set<string>();
  for (const entry of [...components, ...processes, ...transitions]) {
    const key = `${entry.package}#${entry.id}`;
    assert(!keys.has(key), `NLE Studio catalog repeats ${key}.`);
    keys.add(key);
  }
  return {
    authoring: createNleAuthoringHost(authoringContributions, componentDefinitions),
    componentDefinitions,
    inspectorPresentations,
    components,
    processes,
    transitions,
    component(packageName, offering) {
      return components.find((entry) => entry.package === packageName && entry.id === offering);
    },
    process(packageName, offering) {
      return processes.find(entry => entry.package === packageName && entry.id === offering)?.value;
    },
    transition(packageName, offering) {
      return transitions.find((entry) => entry.package === packageName && entry.id === offering);
    },
  };
}
/** Describe the same recipes used for placement without opening an editing session. */
export function nleOfferingDetails(packages: ProjectPackageEnvironment) {
  const bridge = createNleStudioPackageBridge(packages);
  const symbolKey = (sym: PackageSymbol) => `${sym.package}#${sym.symbol}`;
  const componentPorts = new Map<string, readonly string[]>();
  const operatorPorts = new Map<string, readonly string[]>();
  const operatorBusInputs = new Map<string, readonly string[]>();
  const transitionPorts = new Map<string, readonly string[]>();
  for (const presentation of bridge.inspectorPresentations) {
    for (const entry of presentation.components ?? []) {
      const names = (entry.pictureInputs ?? []).map(port => port.name);
      if (names.length > 0) componentPorts.set(symbolKey(entry.component), names);
    }
    for (const entry of presentation.operators ?? []) {
      const picNames = (entry.pictureInputs ?? []).map(port => port.name);
      if (picNames.length > 0) operatorPorts.set(symbolKey(entry.operator), picNames);
      const busNames = (entry.busInputs ?? []).map(port => port.name);
      if (busNames.length > 0) operatorBusInputs.set(symbolKey(entry.operator), busNames);
    }
    for (const entry of presentation.transitions ?? []) {
      const names = (entry.pictureInputs ?? []).map(port => port.name);
      if (names.length > 0) transitionPorts.set(symbolKey(entry.operator), names);
    }
  }
  return (name: string, id: string, detailed: boolean) => {
    const uses: { kind: string; timeline?: string; medium?: string; scopes?: readonly string[] }[] = [];
    const component = bridge.component(name, id);
    if (component) uses.push({ kind: "component.materialize", timeline: component.timeline });
    const process = bridge.process(name, id);
    if (process) {
      if (process.medium === "picture" && process.scopes.includes("adjust")) {
        uses.push({ kind: "adjust.materialize" });
      }
      uses.push({ kind: "process.materialize", medium: process.medium, scopes: [...process.scopes] });
    }
    const transition = bridge.transition(name, id);
    if (transition) uses.push({ kind: "transition.materialize" });
    const picturePorts = component
      ? componentPorts.get(symbolKey(component.value.component))
      : process
        ? operatorPorts.get(symbolKey(process.operator))
        : transition
          ? transitionPorts.get(symbolKey(transition.value.operator))
          : undefined;
    const busInputs = process ? operatorBusInputs.get(symbolKey(process.operator)) : undefined;
    const extras = {
      ...(process?.timing === undefined ? {} : { edgeTimed: true, timing: process.timing }),
      ...(picturePorts === undefined ? {} : { picturePorts }),
      ...(busInputs === undefined ? {} : { busInputs }),
    };
    if (!detailed) return { uses, ...extras };
    if (component) return {
      uses, ...extras, parameterSchema: bridge.authoring.describeParameters("component", component.value.component, component.value.parameters),
    };
    const recipe = process ?? transition?.value;
    if (!recipe) return { uses, ...extras };
    return {
      uses, ...extras, parameterSchema: bridge.authoring.describeParameters(transition ? "transition" : "operator", recipe.operator, recipe.parameters),
    };
  };
}
