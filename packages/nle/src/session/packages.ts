import type {
  ExternalPackComponentReference,
  PackAdoptedPackageInspector,
  ProjectComponentInspectorInput,
  ProjectComponentInspectorResult,
  ProjectedAnimatablePath,
  ProjectedAssetSlot,
  ProjectedComponentOffering,
  ProjectedComponentReconstruction,
  ProjectTimelineInspector,
} from "@hypit/application/node";
import {
  isLocalComponentPackage,
  normalizePackAssetRelPath,
  parsePackId,
  parsePackPackageName,
  type PackOfferingCategory,
  type ProjectPackageCatalogResolution,
  type ProjectPackageEnvironment,
} from "@hypit/project";
import {
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  assertImplementationBinding,
  assertNlePicturePlacement,
  assertPackageSymbol,
  collectNleProjectPackageSymbols,
  readNleProject,
  type NleCanvas,
  type NleComponentTimelineAppearance,
  type NlePicturePlacement,
  type NleProcessControlTime,
  type NleProcessScope,
  type PackageSymbol,
} from "../index.js";
import { nleRenderContributionKind, type NleRenderContribution } from "../delivery/render-contribution.js";
import {
  createNleAuthoringHost,
  nleAuthoringContributionKind,
  nleComponentDefinitionKind,
  nleInspectorPresentationContributionKind,
  resolveNleComponentDefinitions,
  type NleAuthoringContribution,
  type NleAuthoringHost,
  type NleComponentDefinitions,
  type NleInspectorPresentationContribution,
} from "../surface/index.js";

export const nleStudioComponentOfferingKind = "hypit.nle-component";
export const nleStudioProcessOfferingKind = "hypit.nle-process";
export const nleStudioTransitionOfferingKind = "hypit.nle-transition";

export type NleStudioPackageBridgeOptions = {
  /** Bundled official Pack IDs allowed as cross-Pack symbol dependencies (e.g. `hypit.text`, `hypit.motion`). */
  readonly allowedDependencyPackIds?: ReadonlySet<string>;
};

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
  allowedDependencyPackIds?: ReadonlySet<string>,
): void {
  if (symbolPackage !== offeringPackage) {
    const symbolPack = parsePackPackageName(symbolPackage);
    const offeringPack = parsePackPackageName(offeringPackage);
    const samePack = symbolPack !== undefined && offeringPack !== undefined && symbolPack.packId === offeringPack.packId;
    const allowedOfficialDependency = symbolPack !== undefined && (
      allowedDependencyPackIds !== undefined
        ? allowedDependencyPackIds.has(symbolPack.packId)
        : parsePackId(symbolPack.packId)?.namespace === "hypit"
    );
    assert(
      samePack || allowedOfficialDependency,
      `${label} symbol package "${symbolPackage}" must belong to "${offeringPackage}", the same Pack, or a bundled official Pack.`,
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
    out[slot] = normalizePackAssetRelPath(rawPath, `${label} assets["${slot}"]`);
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
  allowedDependencyPackIds?: ReadonlySet<string>,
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
  assertAllowedOfferingSymbolOwner(entry.package, symbol.package, packages, label, allowedDependencyPackIds);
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
  allowedDependencyPackIds?: ReadonlySet<string>,
): NleStudioProcessRecipe {
  assertClosedRecord(value, label);
  assert(Object.keys(value).every(key => ["medium", "operator", "parameters", "timing", "assets"].includes(key)),
    `${label} fields are invalid.`);
  assert(value.medium === "picture" || value.medium === "audio", `${label} medium is invalid.`);
  const operator = value.operator as PackageSymbol;
  assertPackageSymbol(operator, `${label} Operator`);
  assertAllowedOfferingSymbolOwner(owner, operator.package, packages, label, allowedDependencyPackIds);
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
  allowedDependencyPackIds?: ReadonlySet<string>,
): NleStudioProcessOffering {
  const label = `NLE Studio Process offering ${entry.package}#${entry.id}`;
  assertClosedRecord(entry.value, label);
  const { scopes, temporal, duration, ...recipe } = entry.value;
  const parsed = processRecipe(recipe, entry.package, packages, label, allowedDependencyPackIds);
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
  allowedDependencyPackIds?: ReadonlySet<string>,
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
  assertAllowedOfferingSymbolOwner(entry.package, operator.package, packages, label, allowedDependencyPackIds);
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
export function createNleStudioPackageBridge(
  packages: ProjectPackageEnvironment,
  options: NleStudioPackageBridgeOptions = {},
): NleStudioPackageBridge {
  const allowed = options.allowedDependencyPackIds;
  const authoringContributions = contribution<NleAuthoringContribution>(packages, nleAuthoringContributionKind);
  const componentDefinitions = resolveNleComponentDefinitions(packages);
  const inspectorPresentations = contribution<NleInspectorPresentationContribution>(
    packages, nleInspectorPresentationContributionKind,
  );
  const components = packages.catalog(nleStudioComponentOfferingKind)
    .map(entry => componentOffering(entry, componentDefinitions, packages, allowed));
  const processes = packages.catalog(nleStudioProcessOfferingKind)
    .map(entry => processOffering(entry, packages, allowed));
  const transitions = packages.catalog(nleStudioTransitionOfferingKind)
    .map(entry => transitionOffering(entry, packages, allowed));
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

export type NleOfferingCategory = {
  readonly package: string;
  readonly offering: string;
  readonly category: PackOfferingCategory;
};

/** Every Offering of the loaded packages with the card category its kind gives it. */
export function nleOfferingCategories(bridge: NleStudioPackageBridge): readonly NleOfferingCategory[] {
  return [
    ...bridge.components.map(entry => ({
      package: entry.package, offering: entry.id, category: entry.timeline === "text" ? "text" as const : "component" as const,
    })),
    ...bridge.processes.map(entry => ({
      package: entry.package, offering: entry.id, category: entry.value.medium === "audio" ? "audio" as const : "effect" as const,
    })),
    ...bridge.transitions.map(entry => ({
      package: entry.package, offering: entry.id, category: "transition" as const,
    })),
  ];
}

/**
 * Product-supplied Pack adoption inspector for NLE packages.
 * Extracts offering-scoped companion assets (`offering.assets` + backing symbol `declaredAssetSlots`)
 * and same-Pack or bundled-Pack dependency components without leaking NLE contribution names into `@hypit/application`.
 */
export const extractNleAdoptedPackageDependencies: PackAdoptedPackageInspector = ({
  environment,
  packageName,
  ownerPackId,
  allowedDependencyPackIds,
  offering,
}) => {
  const catalogEntries = environment.catalog().filter(entry => entry.package === packageName);
  const matchingOfferings = offering === undefined
    ? catalogEntries
    : catalogEntries.filter(entry => entry.id === offering);

  const dependencyComponents: ExternalPackComponentReference[] = [];
  const seenDeps = new Set<string>();
  const companionAssets = new Set<string>();
  const activeSymbols = new Set<string>();

  for (const entry of matchingOfferings) {
    const value = entry.value;
    if (value === null || typeof value !== "object" || Array.isArray(value)) continue;
    const rec = value as {
      readonly component?: { readonly package?: unknown; readonly symbol?: unknown };
      readonly operator?: { readonly package?: unknown; readonly symbol?: unknown };
      readonly assets?: unknown;
    };
    const symRef = entry.kind === nleStudioComponentOfferingKind
      ? rec.component
      : (entry.kind === nleStudioProcessOfferingKind || entry.kind === nleStudioTransitionOfferingKind)
        ? rec.operator
        : (rec.component ?? rec.operator);
    if (typeof symRef?.package === "string" && typeof symRef?.symbol === "string") {
      activeSymbols.add(`${symRef.package}#${symRef.symbol}`);
      if (symRef.package !== packageName) {
        const parsed = parsePackPackageName(symRef.package);
        if (parsed !== undefined && (parsed.packId === ownerPackId || allowedDependencyPackIds.has(parsed.packId))) {
          const key = `${parsed.packId}/${parsed.slug}`;
          if (!seenDeps.has(key)) {
            seenDeps.add(key);
            dependencyComponents.push(parsed);
          }
        }
      }
    }
    if (rec.assets !== null && typeof rec.assets === "object" && !Array.isArray(rec.assets)) {
      for (const relPath of Object.values(rec.assets as Readonly<Record<string, unknown>>)) {
        if (typeof relPath === "string" && relPath.trim().length > 0) {
          companionAssets.add(relPath.trim());
        }
      }
    }
  }

  for (const contrib of environment.contributions(nleAuthoringContributionKind)) {
    if (contrib.package !== packageName) continue;
    const value = contrib.value as {
      readonly components?: readonly {
        readonly component?: { readonly package?: unknown; readonly symbol?: unknown };
        readonly declaredAssetSlots?: readonly { readonly defaultAsset?: unknown }[];
      }[];
      readonly operators?: readonly {
        readonly operator?: { readonly package?: unknown; readonly symbol?: unknown };
        readonly declaredAssetSlots?: readonly { readonly defaultAsset?: unknown }[];
      }[];
      readonly transitions?: readonly {
        readonly operator?: { readonly package?: unknown; readonly symbol?: unknown };
        readonly declaredAssetSlots?: readonly { readonly defaultAsset?: unknown }[];
      }[];
    } | undefined;

    const collectGroup = (
      items: readonly {
        readonly ref?: { readonly package?: unknown; readonly symbol?: unknown } | undefined;
        readonly slots?: readonly { readonly defaultAsset?: unknown }[] | undefined;
      }[],
    ) => {
      for (const item of items) {
        if (offering !== undefined) {
          if (typeof item.ref?.package !== "string" || typeof item.ref?.symbol !== "string") continue;
          if (!activeSymbols.has(`${item.ref.package}#${item.ref.symbol}`)) continue;
        }
        for (const slot of item.slots ?? []) {
          if (typeof slot?.defaultAsset === "string" && slot.defaultAsset.trim().length > 0) {
            companionAssets.add(slot.defaultAsset.trim());
          }
        }
      }
    };

    collectGroup((value?.components ?? []).map(item => ({ ref: item.component, slots: item.declaredAssetSlots })));
    collectGroup((value?.operators ?? []).map(item => ({ ref: item.operator, slots: item.declaredAssetSlots })));
    collectGroup((value?.transitions ?? []).map(item => ({ ref: item.operator, slots: item.declaredAssetSlots })));
  }

  return {
    ...(offering === undefined ? {} : { offeringFound: matchingOfferings.length > 0 }),
    dependencyComponents,
    companionAssets: [...companionAssets],
  };
};

/** Every component, effect, transition and reconstruction of the packages, written as `package#symbol`. */
function installedSymbols(packages: ProjectPackageEnvironment): ReadonlySet<string> {
  return new Set(packages.contributions(nleRenderContributionKind).flatMap(entry => {
    const { components, pictureProcesses, audioProcesses, transitions, pictureReconstructions } = entry.value as NleRenderContribution;
    return [components, pictureProcesses, audioProcesses, transitions, pictureReconstructions]
      .flatMap(implementations => (implementations ?? []).map(({ symbol }) => `${entry.package}#${symbol}`));
  }));
}

/** Tells whether a timeline opens with a set of packages, in the way an editing session opens it. */
export const inspectNleTimelinePackages: ProjectTimelineInspector = ({ environment, svmlText, allowedDependencyPackIds }) => {
  try {
    const project = readNleProject(svmlText);
    const installed = installedSymbols(environment);
    const missing = collectNleProjectPackageSymbols(project).filter(entry => !installed.has(`${entry.package}#${entry.symbol}`));
    if (missing.length > 0) return { missing };
    const { authoring, componentDefinitions } = createNleStudioPackageBridge(environment, { allowedDependencyPackIds });
    componentDefinitions.assertProject(project);
    authoring.assertOperatorParameterRecords(project);
    return undefined;
  } catch (error) {
    return { missing: [], message: error instanceof Error ? error.message : String(error) };
  }
};

type NleProjectedOfferingKind = "component" | "process" | "transition" | "other";

function normalizeNleOfferingKind(rawKind: string): NleProjectedOfferingKind {
  switch (rawKind) {
    case nleStudioComponentOfferingKind: return "component";
    case nleStudioProcessOfferingKind: return "process";
    case nleStudioTransitionOfferingKind: return "transition";
    default: return "other";
  }
}

function offeringSymbol(kind: NleProjectedOfferingKind, value: Record<string, unknown>, fallbackId: string): string {
  if (kind === "component") {
    const ref = value.component as { readonly symbol?: unknown } | undefined;
    if (typeof ref?.symbol === "string") return ref.symbol;
  }
  if (kind === "process" || kind === "transition") {
    const ref = (value.operator ?? value.transition) as { readonly symbol?: unknown } | undefined;
    if (typeof ref?.symbol === "string") return ref.symbol;
  }
  return fallbackId;
}

function offeringParameters(value: Record<string, unknown>): Readonly<Record<string, unknown>> {
  const direct = value.parameters;
  if (direct !== null && typeof direct === "object" && !Array.isArray(direct)) {
    return direct as Readonly<Record<string, unknown>>;
  }
  return {};
}

function collectComponentTimelines(
  packages: ProjectPackageEnvironment,
): ReadonlyMap<string, "card" | "text" | "stamp"> {
  const timelines = new Map<string, "card" | "text" | "stamp">();
  for (const contrib of packages.contributions(nleComponentDefinitionKind)) {
    const value = contrib.value as {
      readonly components?: readonly { readonly component?: { readonly package?: string; readonly symbol?: string }; readonly timeline?: string }[];
    } | undefined;
    for (const def of value?.components ?? []) {
      if (typeof def.component?.package === "string" && typeof def.component?.symbol === "string"
        && (def.timeline === "card" || def.timeline === "text" || def.timeline === "stamp")) {
        timelines.set(`${def.component.package}#${def.component.symbol}`, def.timeline);
      }
    }
  }
  return timelines;
}

function collectInspectorAssetSlots(inspector: unknown): readonly ProjectedAssetSlot[] {
  const slots = new Map<string, ProjectedAssetSlot>();
  const scanFields = (fields: unknown) => {
    if (!Array.isArray(fields)) return;
    for (const raw of fields) {
      if (raw === null || typeof raw !== "object") continue;
      const field = raw as { readonly control?: unknown; readonly assetSlot?: unknown; readonly assetKinds?: unknown; readonly label?: unknown };
      if (field.control !== "asset-input" || typeof field.assetSlot !== "string" || field.assetSlot.length === 0) continue;
      if (slots.has(field.assetSlot)) continue;
      const kinds = Array.isArray(field.assetKinds) && field.assetKinds.every(k => typeof k === "string")
        ? field.assetKinds as readonly string[]
        : undefined;
      const label = typeof field.label === "string" && field.label.length > 0 ? field.label : undefined;
      slots.set(field.assetSlot, {
        slot: field.assetSlot,
        ...(kinds === undefined ? {} : { kinds }),
        ...(label === undefined ? {} : { label }),
      });
    }
  };
  const scanForm = (form: unknown) => {
    if (Array.isArray(form)) {
      for (const item of form) scanForm(item);
      return;
    }
    if (form === null || typeof form !== "object") return;
    const obj = form as {
      readonly fields?: unknown;
      readonly subSections?: unknown;
      readonly collections?: unknown;
    };
    scanFields(obj.fields);
    if (Array.isArray(obj.subSections)) {
      for (const section of obj.subSections) scanForm(section);
    }
    if (Array.isArray(obj.collections)) {
      for (const collection of obj.collections) {
        if (collection === null || typeof collection !== "object") continue;
        const rows = (collection as { readonly rows?: unknown }).rows;
        if (!Array.isArray(rows)) continue;
        for (const row of rows) {
          if (row !== null && typeof row === "object") {
            scanFields((row as { readonly fields?: unknown }).fields);
          }
        }
      }
    }
  };
  scanForm(inspector);
  return [...slots.values()];
}

function collectAuthoringAssetSlots(
  packages: ProjectPackageEnvironment,
  offering: ProjectedComponentOffering,
): readonly string[] {
  if (offering.kind !== "component") return [];
  for (const contrib of packages.contributions(nleAuthoringContributionKind)) {
    if (contrib.package !== offering.package) continue;
    const value = contrib.value as {
      readonly components?: readonly {
        readonly component?: { readonly package?: string; readonly symbol?: string };
        readonly assetSlots?: (ctx: unknown) => readonly string[];
      }[];
    } | undefined;
    const entry = value?.components?.find(item => item.component?.package === offering.package && item.component?.symbol === offering.symbol);
    if (entry?.assetSlots !== undefined) {
      try {
        const result = entry.assetSlots({
          item: {
            id: "inspect-preview",
            kind: "present",
            source: "component",
            component: { package: offering.package, symbol: offering.symbol },
            parameters: offering.parameters,
            start: { ticks: "0", timeBase: { numerator: 1, denominator: 1 } },
            duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
            enabled: true,
          },
        });
        if (Array.isArray(result)) return result.filter((s): s is string => typeof s === "string" && s.length > 0);
      } catch {
        return [];
      }
    }
  }
  return [];
}

function normalizeAnimatablePaths(raw: unknown): readonly ProjectedAnimatablePath[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const entries = raw.filter((item): item is ProjectedAnimatablePath =>
    item !== null && typeof item === "object"
    && typeof (item as { path?: unknown }).path === "string"
    && typeof (item as { type?: unknown }).type === "string");
  return entries.length > 0 ? entries : undefined;
}

function normalizePortNames(raw: unknown): readonly string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const names = raw.flatMap(item =>
    item !== null && typeof item === "object" && typeof (item as { name?: unknown }).name === "string"
      ? [(item as { name: string }).name]
      : []);
  return names.length > 0 ? names : undefined;
}

function inspectNleOfferingMetadata(
  packages: ProjectPackageEnvironment,
  offering: ProjectedComponentOffering,
  locale: string,
): {
  readonly inspector?: unknown;
  readonly inspectorError?: string;
  readonly animatablePaths?: readonly ProjectedAnimatablePath[];
  readonly assetSlots?: readonly ProjectedAssetSlot[];
  readonly picturePorts?: readonly string[];
  readonly busInputs?: readonly string[];
} {
  const text = Object.assign(
    (key: string, fallback: string) => packages.message(offering.package, locale, key, fallback),
    { locale },
  );
  let inspector: unknown;
  let inspectorError: string | undefined;
  let animatablePaths: readonly ProjectedAnimatablePath[] | undefined;
  let picturePorts: readonly string[] | undefined;
  let busInputs: readonly string[] | undefined;
  for (const contrib of packages.contributions(nleInspectorPresentationContributionKind)) {
    if (contrib.package !== offering.package) continue;
    const value = contrib.value as {
      readonly components?: readonly {
        readonly component?: { readonly package?: string; readonly symbol?: string };
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly operators?: readonly {
        readonly operator?: { readonly package?: string; readonly symbol?: string };
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly busInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly transitions?: readonly {
        readonly operator?: { readonly package?: string; readonly symbol?: string };
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
    } | undefined;
    if (offering.kind === "component") {
      const entry = value?.components?.find(item => item.component?.package === offering.package && item.component?.symbol === offering.symbol);
      if (entry !== undefined) {
        animatablePaths = normalizeAnimatablePaths(entry.animatablePaths);
        picturePorts = normalizePortNames(entry.pictureInputs);
        if (entry.project !== undefined) {
          try {
            inspector = entry.project({
              item: {
                id: "inspect-preview",
                kind: "present",
                source: "component",
                component: { package: offering.package, symbol: offering.symbol },
                parameters: offering.parameters,
                start: { ticks: "0", timeBase: { numerator: 1, denominator: 1 } },
                duration: { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
                enabled: true,
              },
            }, text);
          } catch (error) {
            inspectorError = error instanceof Error ? error.message : String(error);
          }
        }
        break;
      }
    } else if (offering.kind === "process") {
      const entry = value?.operators?.find(item => item.operator?.package === offering.package && item.operator?.symbol === offering.symbol);
      if (entry !== undefined) {
        animatablePaths = normalizeAnimatablePaths(entry.animatablePaths);
        picturePorts = normalizePortNames(entry.pictureInputs);
        busInputs = normalizePortNames(entry.busInputs);
        if (entry.project !== undefined) {
          try {
            inspector = entry.project({
              parameters: offering.parameters,
              process: {
                id: "inspect-preview",
                operator: { package: offering.package, symbol: offering.symbol },
                parameters: offering.parameters,
                enabled: true,
              },
            }, text);
          } catch (error) {
            inspectorError = error instanceof Error ? error.message : String(error);
          }
        }
        break;
      }
    } else if (offering.kind === "transition") {
      const entry = value?.transitions?.find(item => item.operator?.package === offering.package && item.operator?.symbol === offering.symbol);
      if (entry !== undefined) {
        animatablePaths = normalizeAnimatablePaths(entry.animatablePaths);
        picturePorts = normalizePortNames(entry.pictureInputs);
        if (entry.project !== undefined) {
          try {
            inspector = entry.project({
              transition: {
                id: "inspect-preview",
                operator: { package: offering.package, symbol: offering.symbol },
                parameters: offering.parameters,
              },
            }, text);
          } catch (error) {
            inspectorError = error instanceof Error ? error.message : String(error);
          }
        }
        break;
      }
    }
  }
  const slotMap = new Map<string, ProjectedAssetSlot>();
  for (const slot of collectInspectorAssetSlots(inspector)) slotMap.set(slot.slot, slot);
  for (const slotName of collectAuthoringAssetSlots(packages, offering)) {
    if (!slotMap.has(slotName)) slotMap.set(slotName, { slot: slotName });
  }
  const assetSlots = slotMap.size > 0 ? [...slotMap.values()] : undefined;
  return {
    ...(inspectorError === undefined ? {} : { inspectorError }),
    ...(inspector === undefined ? {} : { inspector }),
    ...(animatablePaths === undefined ? {} : { animatablePaths }),
    ...(assetSlots === undefined ? {} : { assetSlots }),
    ...(picturePorts === undefined ? {} : { picturePorts }),
    ...(busInputs === undefined ? {} : { busInputs }),
  };
}

function buildNleOfferingDetails(
  packages: ProjectPackageEnvironment,
  options: NleStudioPackageBridgeOptions = {},
) {
  const bridge = createNleStudioPackageBridge(packages, options);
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

/** Product-supplied component/offering inspector for `GET /api/projects/:id/components`. */
export function inspectNleProjectComponents(
  input: ProjectComponentInspectorInput,
  options: NleStudioPackageBridgeOptions = {},
): ProjectComponentInspectorResult {
  const { packages, locale } = input;
  const componentTimelines = collectComponentTimelines(packages);
  const allOfferings: ProjectedComponentOffering[] = packages.catalog().map(item => {
    const kind = normalizeNleOfferingKind(item.kind);
    const value = (item.value !== null && typeof item.value === "object" && !Array.isArray(item.value)
      ? item.value
      : {}) as Record<string, unknown>;
    const symbol = offeringSymbol(kind, value, item.id);
    const timeline = kind === "component" ? (componentTimelines.get(`${item.package}#${symbol}`) ?? "card") : undefined;
    const scope = isLocalComponentPackage(item.package) ? "local" as const : "official" as const;
    const title = item.titleMessage !== undefined
      ? packages.message(item.package, locale, item.titleMessage, item.title)
      : item.title;
    const medium = kind === "process" && (value.medium === "picture" || value.medium === "audio") ? value.medium : undefined;
    const scopes = Array.isArray(value.scopes) && value.scopes.every(s => s === "item" || s === "adjust" || s === "track" || s === "bus")
      ? value.scopes as readonly ("item" | "adjust" | "track" | "bus")[]
      : undefined;
    const temporal = typeof value.temporal === "boolean" ? value.temporal : undefined;
    const timing = kind === "process" && value.timing !== undefined && value.timing !== null && typeof value.timing === "object"
      ? value.timing
      : undefined;
    return {
      package: item.package,
      id: item.id,
      symbol,
      key: `${item.package}#${item.id}`,
      kind,
      ...(timeline === undefined ? {} : { timeline }),
      scope,
      title,
      ...(medium === undefined ? {} : { medium }),
      ...(scopes === undefined ? {} : { scopes }),
      ...(temporal === undefined ? {} : { temporal }),
      ...(timing === undefined ? {} : { edgeTimed: true, timing }),
      parameters: offeringParameters(value),
      ...(value.duration === undefined ? {} : { duration: value.duration }),
    };
  });

  let offerings = allOfferings;
  if (input.scope && input.scope !== "all") {
    offerings = offerings.filter(item => item.scope === input.scope);
  }
  if (input.kind) {
    offerings = offerings.filter(item => item.kind === input.kind);
  }
  if (input.query) {
    const q = input.query.trim();
    const byId = offerings.filter(item => item.key === q);
    const matches = byId.length > 0 ? byId : offerings.filter(item =>
      `${item.package}#${item.symbol}` === q
      || item.package === q
      || (item.scope === "local" && item.package === `local/${q}`),
    );
    let details: ReturnType<typeof buildNleOfferingDetails> | undefined;
    let usesError: string | undefined;
    try { details = buildNleOfferingDetails(packages, options); }
    catch (error) { usesError = error instanceof Error ? error.message : String(error); }
    offerings = matches.map(item => ({
      ...item,
      ...details?.(item.package, item.id, matches.length === 1),
      ...(usesError === undefined ? {} : { usesError }),
      ...(matches.length === 1 ? inspectNleOfferingMetadata(packages, item, locale) : {}),
    }));
  }

  const reconstructions: ProjectedComponentReconstruction[] = [];
  for (const contrib of packages.contributions(nleRenderContributionKind)) {
    const value = contrib.value as {
      readonly pictureReconstructions?: readonly { readonly symbol?: unknown }[];
    } | undefined;
    const scope = isLocalComponentPackage(contrib.package) ? "local" as const : "official" as const;
    for (const entry of value?.pictureReconstructions ?? []) {
      if (typeof entry?.symbol !== "string" || entry.symbol.length === 0) continue;
      if (input.scope && input.scope !== "all" && scope !== input.scope) continue;
      reconstructions.push({
        package: contrib.package,
        symbol: entry.symbol,
        key: `${contrib.package}#${entry.symbol}`,
        scope,
      });
    }
  }

  return { offerings, reconstructions };
}
