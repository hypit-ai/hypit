import { corePackId, parsePackPackageName } from "@hypit/application";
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
  /** Optional Pack-relative asset bindings under the offering package's Pack `assets/` directory (`slot -> relPath`). */
  readonly assets?: Readonly<Record<string, string>>;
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
  readonly assets?: Readonly<Record<string, string>>;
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
  readonly assets?: Readonly<Record<string, string>>;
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

function assertAllowedOfferingSymbolOwner(
  offeringPackage: string,
  symbolPackage: string,
  packages: ProjectPackageEnvironment,
  label: string,
): void {
  if (symbolPackage !== offeringPackage) {
    const symbolPack = parsePackPackageName(symbolPackage);
    const offeringPack = parsePackPackageName(offeringPackage);
    const allowedCrossPackage = symbolPack?.packId === corePackId
      || (symbolPack !== undefined && offeringPack !== undefined && symbolPack.packId === offeringPack.packId);
    assert(
      allowedCrossPackage,
      `${label} symbol package "${symbolPackage}" must belong to "${offeringPackage}", the same Pack, or "@${corePackId}/*".`,
    );
    assert(
      packages.module(symbolPackage) !== undefined,
      `${label} requires package ${symbolPackage} to be selected in the Project Boundary.`,
    );
  }
}

function parseOfferingAssets(raw: unknown, label: string): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return undefined;
  assertClosedRecord(raw, `${label} assets`);
  const entries = Object.entries(raw);
  if (entries.length === 0) return undefined;
  const out: Record<string, string> = {};
  for (const [rawSlot, rawPath] of entries) {
    const slot = rawSlot.trim();
    assert(slot.length > 0, `${label} assets contains an empty slot name.`);
    assert(typeof rawPath === "string" && rawPath.trim().length > 0, `${label} assets["${slot}"] must be a non-empty path.`);
    const normalized = rawPath.trim().replaceAll("\\", "/");
    const segments = normalized.split("/");
    assert(
      !normalized.startsWith("/")
      && !normalized.startsWith("assets/")
      && !normalized.includes(":")
      && !segments.some(seg => seg.length === 0 || seg === "." || seg === ".." || seg.startsWith(".")),
      `${label} assets["${slot}"] must be a clean Pack-relative path under assets/: "${rawPath}".`,
    );
    out[slot] = segments.join("/");
  }
  return out;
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

function componentOffering(
  entry: ProjectPackageCatalogResolution,
  definitions: NleComponentDefinitions,
  packages: ProjectPackageEnvironment,
): NleStudioComponentOffering {
  const label = `NLE Studio Component offering ${entry.package}#${entry.id}`;
  assert(entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
    `${label} value must be an object.`);
  const value = entry.value as Readonly<Record<string, unknown>>;
  assert(Object.keys(value).every((field) => ["component", "parameters", "duration", "placement", "assets"].includes(field))
    && ["component", "parameters", "duration"].every((field) => Object.hasOwn(value, field)),
  `${label} fields are invalid.`);
  assertPackageSymbol(value.component as PackageSymbol, `${label} Component`);
  const symbol = value.component as PackageSymbol;
  assertAllowedOfferingSymbolOwner(entry.package, symbol.package, packages, label);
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
  const assets = parseOfferingAssets(value.assets, label);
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
      ...(assets === undefined ? {} : { assets }),
    },
  };
}

function processRecipe(
  value: unknown,
  owner: string,
  packages: ProjectPackageEnvironment,
  label: string,
): NleStudioProcessRecipe {
  assertClosedRecord(value, label);
  assert(Object.keys(value).every(key => ["medium", "operator", "parameters", "timing", "assets"].includes(key)),
    `${label} fields are invalid.`);
  assert(value.medium === "picture" || value.medium === "audio", `${label} medium is invalid.`);
  const operator = value.operator as PackageSymbol;
  assertPackageSymbol(operator, `${label} Operator`);
  assertAllowedOfferingSymbolOwner(owner, operator.package, packages, label);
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
  const assets = parseOfferingAssets(value.assets, label);
  return {
    medium: value.medium, operator: structuredClone(operator), parameters: structuredClone(value.parameters),
    ...(timing === undefined ? {} : { timing }),
    ...(assets === undefined ? {} : { assets }),
  };
}

function processOffering(
  entry: ProjectPackageCatalogResolution,
  packages: ProjectPackageEnvironment,
): NleStudioProcessOffering {
  const label = `NLE Studio Process offering ${entry.package}#${entry.id}`;
  assertClosedRecord(entry.value, label);
  const { scopes, temporal, duration, ...recipe } = entry.value;
  const parsed = processRecipe(recipe, entry.package, packages, label);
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

function transitionOffering(
  entry: ProjectPackageCatalogResolution,
  packages: ProjectPackageEnvironment,
): NleStudioTransitionOffering {
  const label = `NLE Studio Transition offering ${entry.package}#${entry.id}`;
  assert(entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
    `${label} value must be an object.`);
  const value = entry.value as Readonly<Record<string, unknown>>;
  assert(Object.keys(value).every((field) => ["operator", "parameters", "duration", "assets"].includes(field))
    && ["operator", "parameters", "duration"].every((field) => Object.hasOwn(value, field)),
    `${label} fields are invalid.`);
  assertPackageSymbol(value.operator as PackageSymbol, `${label} Operator`);
  const operator = value.operator as PackageSymbol;
  assertAllowedOfferingSymbolOwner(entry.package, operator.package, packages, label);
  assertClosedRecord(value.parameters, `${label} parameters`);
  assertImplementationBinding({ implementation: operator, parameters: value.parameters }, label);
  assertExactTemporalValue(value.duration as ExactTemporalValue, `${label} duration`);
  assert(compareExactTemporalValues(value.duration as ExactTemporalValue, exactTemporalZero()) > 0,
    `${label} duration must be positive.`);
  const assets = parseOfferingAssets(value.assets, label);
  return {
    package: entry.package,
    id: entry.id,
    title: entry.title,
    value: {
      operator: structuredClone(operator),
      parameters: structuredClone(value.parameters),
      duration: structuredClone(value.duration as ExactTemporalValue),
      ...(assets === undefined ? {} : { assets }),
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
  const components = packages.catalog(nleStudioComponentOfferingKind).map(entry => componentOffering(entry, componentDefinitions, packages));
  const processes = packages.catalog(nleStudioProcessOfferingKind).map(entry => processOffering(entry, packages));
  const transitions = packages.catalog(nleStudioTransitionOfferingKind).map(entry => transitionOffering(entry, packages));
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
