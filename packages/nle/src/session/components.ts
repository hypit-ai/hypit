import type {
  ProjectComponentInspectorInput,
  ProjectComponentInspectorResult,
  ProjectedAnimatablePath,
  ProjectedAssetSlot,
  ProjectedComponentOffering,
} from "@hypit/application/node";
import {
  resolveLocalizedText,
  type HypitComponentOfferingMedia,
  type ProjectComponentEnvironment,
  type ProjectComponentOfferingResolution,
} from "@hypit/project";
import {
  assertExactTemporalValue,
  compareExactTemporalValues,
  exactTemporalZero,
  type ExactTemporalValue,
} from "@hypit/temporal/algebra";
import {
  assertComponentId,
  assertImplementationBinding,
  assertNlePicturePlacement,
  type ComponentId,
  type NleCanvas,
  type NleComponentTimelineAppearance,
  type NlePicturePlacement,
  type NleProcessControlTime,
  type NleProcessScope,
} from "../index.js";
import {
  deepMergeParameters,
  nleComponentSpecKind,
  normalizeDuration,
  type NleComponentSpecContribution,
} from "../sdk/define.js";
import {
  createNleAuthoringHost,
  nleAuthoringContributionKind,
  nleInspectorPresentationContributionKind,
  resolveNleComponentDefinitions,
  type NleAuthoringContribution,
  type NleAuthoringHost,
  type NleComponentDefinitions,
  type NleInspectorPresentationContribution,
} from "../surface/index.js";

export type NleStudioOfferingMeta = {
  readonly component: ComponentId;
  readonly id: string;
  readonly title: string | Readonly<Record<string, string>>;
  readonly description?: string | Readonly<Record<string, string>>;
  readonly synthetic?: boolean;
  readonly media?: HypitComponentOfferingMedia;
};

export type NleStudioComponentOfferingValue = {
  readonly component: ComponentId;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration: ExactTemporalValue;
  readonly placement?: NlePicturePlacement | ((canvas: NleCanvas) => NlePicturePlacement);
  readonly assets?: Readonly<Record<string, string>>;
};

export type NleStudioComponentOffering = NleStudioOfferingMeta & {
  readonly timeline: NleComponentTimelineAppearance;
  readonly value: NleStudioComponentOfferingValue;
};

type NleStudioProcessTiming = Extract<NleProcessControlTime, { edge: "start" | "end" }>;

export type NleStudioProcessOfferingValue = {
  readonly medium: "picture" | "audio";
  readonly operator: ComponentId;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly scopes: readonly NleProcessScope[];
  readonly temporal: boolean;
  readonly timing?: NleStudioProcessTiming;
  readonly duration?: ExactTemporalValue;
  readonly assets?: Readonly<Record<string, string>>;
};

export type NleStudioProcessOffering = NleStudioOfferingMeta & {
  readonly value: NleStudioProcessOfferingValue;
};

export type NleStudioTransitionOfferingValue = {
  readonly operator: ComponentId;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly duration: ExactTemporalValue;
  readonly assets?: Readonly<Record<string, string>>;
};

export type NleStudioTransitionOffering = NleStudioOfferingMeta & {
  readonly value: NleStudioTransitionOfferingValue;
};

export type NleStudioComponentBridge = {
  readonly authoring: NleAuthoringHost;
  readonly componentDefinitions: NleComponentDefinitions;
  readonly inspectorPresentations: readonly NleInspectorPresentationContribution[];
  readonly specs: ReadonlyMap<ComponentId, NleComponentSpecContribution>;
  readonly components: readonly NleStudioComponentOffering[];
  readonly processes: readonly NleStudioProcessOffering[];
  readonly transitions: readonly NleStudioTransitionOffering[];
  readonly component: (componentName: ComponentId, offering?: string) => NleStudioComponentOffering | undefined;
  readonly process: (componentName: ComponentId, offering?: string) => NleStudioProcessOfferingValue | undefined;
  readonly transition: (componentName: ComponentId, offering?: string) => NleStudioTransitionOffering | undefined;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function assertClosedRecord(value: unknown, label: string): asserts value is Readonly<Record<string, unknown>> {
  assert(value !== null && typeof value === "object" && !Array.isArray(value), `${label} must be an object.`);
}

function parseOfferingDuration(raw: unknown, fallback: ExactTemporalValue, label: string): ExactTemporalValue {
  if (raw === undefined) return structuredClone(fallback);
  if (typeof raw === "number") {
    return normalizeDuration(raw, 5);
  }
  assertExactTemporalValue(raw as ExactTemporalValue, `${label} duration`);
  assert(compareExactTemporalValues(raw as ExactTemporalValue, exactTemporalZero()) > 0, `${label} duration must be positive.`);
  return structuredClone(raw as ExactTemporalValue);
}

function parseOfferingTiming(raw: unknown, fallback: NleStudioProcessTiming | undefined, label: string): NleStudioProcessTiming | undefined {
  if (raw === undefined) return fallback === undefined ? undefined : structuredClone(fallback);
  assertClosedRecord(raw, `${label} timing`);
  assert(Object.keys(raw).length === 3 && (raw.edge === "start" || raw.edge === "end"), `${label} timing is invalid.`);
  const duration = raw.duration as ExactTemporalValue;
  const controlDuration = raw.controlDuration as ExactTemporalValue;
  assertExactTemporalValue(duration, `${label} timing duration`);
  assertExactTemporalValue(controlDuration, `${label} timing control duration`);
  assert(compareExactTemporalValues(duration, exactTemporalZero()) > 0
    && compareExactTemporalValues(controlDuration, exactTemporalZero()) > 0, `${label} timing durations must be positive.`);
  return structuredClone({ edge: raw.edge, duration, controlDuration });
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
    const cleaned = rawPath.trim().replaceAll("\\", "/").replace(/^\.\//u, "");
    assert(!cleaned.startsWith("/") && !cleaned.includes("..") && !cleaned.includes(":"),
      `${label} assets["${slot}"] must be a clean relative asset path.`);
    out[slot] = cleaned;
  }
  return out;
}

function contribution<Value extends { readonly kind: string; readonly component: string }>(
  environment: ProjectComponentEnvironment,
  kind: string,
): readonly Value[] {
  return environment.contributions(kind).map(entry => {
    assert(entry.value !== null && typeof entry.value === "object" && !Array.isArray(entry.value),
      `Project component ${entry.component} contribution ${kind} must be an object.`);
    const value = entry.value as Value;
    assert(value.kind === kind, `Project component ${entry.component} contribution ${kind} declares a different kind.`);
    assert(value.component === entry.component,
      `Project component ${entry.component} contribution ${kind} declares a different component owner.`);
    return value;
  });
}

function mergeSpecParameters(
  spec: NleComponentSpecContribution,
  rawOfferingParams: Readonly<Record<string, unknown>> | undefined,
): Readonly<Record<string, unknown>> {
  if (rawOfferingParams === undefined || Object.keys(rawOfferingParams).length === 0) {
    return structuredClone(spec.defaultParameters);
  }
  if (spec.normalizeParameters !== undefined) {
    return structuredClone(spec.normalizeParameters(rawOfferingParams));
  }
  return deepMergeParameters(spec.defaultParameters, rawOfferingParams);
}

function offeringMeta(entry: ProjectComponentOfferingResolution): NleStudioOfferingMeta {
  return {
    component: entry.component,
    id: entry.id,
    title: entry.title,
    ...(entry.description === undefined ? {} : { description: entry.description }),
    ...(entry.synthetic ? { synthetic: true } : {}),
    ...(entry.media === undefined ? {} : { media: entry.media }),
  };
}

function buildPresentOffering(
  entry: ProjectComponentOfferingResolution,
  spec: Extract<NleComponentSpecContribution, { readonly role: "present" }>,
  definitions: NleComponentDefinitions,
): NleStudioComponentOffering {
  const label = `NLE Component offering ${entry.component}#${entry.id}`;
  assertComponentId(entry.component, `${label} component`);
  const parameters = mergeSpecParameters(spec, entry.parameters);
  assertImplementationBinding({ component: entry.component, parameters }, label);
  const duration = parseOfferingDuration(entry.duration, spec.duration, label);
  const timeline = definitions.find(entry.component)?.timeline ?? spec.timeline;
  const placement = spec.placement;
  if (typeof placement !== "function") {
    assertNlePicturePlacement(placement, `${label} placement`);
  }
  const assets = parseOfferingAssets(entry.assets, label);
  return {
    ...offeringMeta(entry),
    timeline,
    value: {
      component: entry.component,
      parameters,
      duration,
      placement: typeof placement === "function" ? placement : structuredClone(placement),
      ...(assets === undefined ? {} : { assets }),
    },
  };
}

function buildProcessOffering(
  entry: ProjectComponentOfferingResolution,
  spec: Extract<NleComponentSpecContribution, { readonly role: "process" }>,
): NleStudioProcessOffering {
  const label = `NLE Process offering ${entry.component}#${entry.id}`;
  assertComponentId(entry.component, `${label} operator`);
  const parameters = mergeSpecParameters(spec, entry.parameters);
  assertImplementationBinding({ component: entry.component, parameters }, label);
  const timing = parseOfferingTiming(entry.timing, spec.timing, label);
  const temporal = timing !== undefined ? true : spec.temporal;
  const allowsAdjust = spec.medium === "picture" && spec.scopes.includes("adjust");
  let duration: ExactTemporalValue | undefined;
  if (allowsAdjust) {
    duration = parseOfferingDuration(
      entry.duration,
      spec.duration ?? { ticks: "5", timeBase: { numerator: 1, denominator: 1 } },
      label,
    );
  }
  const assets = parseOfferingAssets(entry.assets, label);
  return {
    ...offeringMeta(entry),
    value: {
      medium: spec.medium,
      operator: entry.component,
      parameters,
      scopes: [...spec.scopes],
      temporal,
      ...(timing === undefined ? {} : { timing }),
      ...(duration === undefined ? {} : { duration }),
      ...(assets === undefined ? {} : { assets }),
    },
  };
}

function buildTransitionOffering(
  entry: ProjectComponentOfferingResolution,
  spec: Extract<NleComponentSpecContribution, { readonly role: "transition" }>,
): NleStudioTransitionOffering {
  const label = `NLE Transition offering ${entry.component}#${entry.id}`;
  assertComponentId(entry.component, `${label} operator`);
  const parameters = mergeSpecParameters(spec, entry.parameters);
  assertImplementationBinding({ component: entry.component, parameters }, label);
  const duration = parseOfferingDuration(entry.duration, spec.duration, label);
  const assets = parseOfferingAssets(entry.assets, label);
  return {
    ...offeringMeta(entry),
    value: {
      operator: entry.component,
      parameters,
      duration,
      ...(assets === undefined ? {} : { assets }),
    },
  };
}

function fallbackOfferingFromSpec(
  spec: NleComponentSpecContribution,
): ProjectComponentOfferingResolution {
  return {
    component: spec.component,
    id: "default",
    title: spec.title,
    synthetic: true,
  };
}

/** Assemble the NLE-facing capabilities of all flat components loaded in this Project Boundary. */
export function createNleStudioComponentBridge(
  environment: ProjectComponentEnvironment,
): NleStudioComponentBridge {
  const authoringContributions = contribution<NleAuthoringContribution>(environment, nleAuthoringContributionKind);
  const componentDefinitions = resolveNleComponentDefinitions(environment);
  const inspectorPresentations = contribution<NleInspectorPresentationContribution>(
    environment, nleInspectorPresentationContributionKind,
  );
  const specList = contribution<NleComponentSpecContribution>(environment, nleComponentSpecKind);
  const specs = new Map<ComponentId, NleComponentSpecContribution>();
  for (const spec of specList) {
    assert(!specs.has(spec.component), `NLE repeats component spec ${spec.component}.`);
    specs.set(spec.component, spec);
  }

  const components: NleStudioComponentOffering[] = [];
  const processes: NleStudioProcessOffering[] = [];
  const transitions: NleStudioTransitionOffering[] = [];
  const keys = new Set<string>();

  for (const entry of environment.offerings()) {
    const spec = specs.get(entry.component);
    if (spec === undefined) continue;
    const key = `${entry.component}#${entry.id}`;
    assert(!keys.has(key), `NLE Studio catalog repeats ${key}.`);
    keys.add(key);
    if (spec.role === "present") {
      components.push(buildPresentOffering(entry, spec, componentDefinitions));
    } else if (spec.role === "process") {
      processes.push(buildProcessOffering(entry, spec));
    } else {
      transitions.push(buildTransitionOffering(entry, spec));
    }
  }

  return {
    authoring: createNleAuthoringHost(authoringContributions, componentDefinitions),
    componentDefinitions,
    inspectorPresentations,
    specs,
    components,
    processes,
    transitions,
    component(componentName, offering) {
      if (offering !== undefined) {
        return components.find(entry => entry.component === componentName && entry.id === offering);
      }
      const preferred = components.find(entry => entry.component === componentName && entry.id === "default")
        ?? components.find(entry => entry.component === componentName && entry.id === componentName);
      if (preferred !== undefined) return preferred;
      const spec = specs.get(componentName);
      if (spec?.role !== "present") return undefined;
      return buildPresentOffering(fallbackOfferingFromSpec(spec), spec, componentDefinitions);
    },
    process(componentName, offering) {
      if (offering !== undefined) {
        return processes.find(entry => entry.component === componentName && entry.id === offering)?.value;
      }
      const preferred = processes.find(entry => entry.component === componentName && entry.id === "default")
        ?? processes.find(entry => entry.component === componentName && entry.id === componentName);
      if (preferred !== undefined) return preferred.value;
      const spec = specs.get(componentName);
      if (spec?.role !== "process") return undefined;
      return buildProcessOffering(fallbackOfferingFromSpec(spec), spec).value;
    },
    transition(componentName, offering) {
      if (offering !== undefined) {
        return transitions.find(entry => entry.component === componentName && entry.id === offering);
      }
      const preferred = transitions.find(entry => entry.component === componentName && entry.id === "default")
        ?? transitions.find(entry => entry.component === componentName && entry.id === componentName);
      if (preferred !== undefined) return preferred;
      const spec = specs.get(componentName);
      if (spec?.role !== "transition") return undefined;
      return buildTransitionOffering(fallbackOfferingFromSpec(spec), spec);
    },
  };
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
  environment: ProjectComponentEnvironment,
  offering: ProjectedComponentOffering,
): readonly string[] {
  if (offering.role !== "component") return [];
  for (const contrib of environment.contributions(nleAuthoringContributionKind)) {
    if (contrib.component !== offering.component) continue;
    const value = contrib.value as {
      readonly components?: readonly {
        readonly component?: string;
        readonly assetSlots?: (ctx: unknown) => readonly string[];
      }[];
    } | undefined;
    const entry = value?.components?.find(item => item.component === offering.component);
    if (entry?.assetSlots !== undefined) {
      try {
        const result = entry.assetSlots({
          item: {
            id: "inspect-preview",
            kind: "present",
            source: "component",
            component: offering.component,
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
  environment: ProjectComponentEnvironment,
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
    (key: string, fallback: string) => environment.message(offering.component, locale, key, fallback),
    { locale },
  );
  let inspector: unknown;
  let inspectorError: string | undefined;
  let animatablePaths: readonly ProjectedAnimatablePath[] | undefined;
  let picturePorts: readonly string[] | undefined;
  let busInputs: readonly string[] | undefined;
  for (const contrib of environment.contributions(nleInspectorPresentationContributionKind)) {
    if (contrib.component !== offering.component) continue;
    const value = contrib.value as {
      readonly components?: readonly {
        readonly component?: string;
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly operators?: readonly {
        readonly operator?: string;
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly busInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
      readonly transitions?: readonly {
        readonly operator?: string;
        readonly animatablePaths?: unknown;
        readonly pictureInputs?: unknown;
        readonly project?: (ctx: unknown, text: unknown) => unknown;
      }[];
    } | undefined;
    if (offering.role === "component") {
      const entry = value?.components?.find(item => item.component === offering.component);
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
                component: offering.component,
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
    } else if (offering.role === "process") {
      const entry = value?.operators?.find(item => item.operator === offering.component);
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
                operator: offering.component,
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
    } else if (offering.role === "transition") {
      const entry = value?.transitions?.find(item => item.operator === offering.component);
      if (entry !== undefined) {
        animatablePaths = normalizeAnimatablePaths(entry.animatablePaths);
        picturePorts = normalizePortNames(entry.pictureInputs);
        if (entry.project !== undefined) {
          try {
            inspector = entry.project({
              transition: {
                id: "inspect-preview",
                operator: offering.component,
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
  for (const slotName of collectAuthoringAssetSlots(environment, offering)) {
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

function resolveOfferingTitle(
  environment: ProjectComponentEnvironment,
  meta: NleStudioOfferingMeta,
  locale: string,
): string {
  return environment.offeringTitle(meta, locale);
}

/** Product-supplied component/offering inspector for `GET /api/projects/:id/components`. */
export function inspectNleProjectComponents(
  input: ProjectComponentInspectorInput,
): ProjectComponentInspectorResult {
  const { components: environment, locale } = input;
  const bridge = createNleStudioComponentBridge(environment);

  const componentPorts = new Map<string, readonly string[]>();
  const operatorPorts = new Map<string, readonly string[]>();
  const operatorBusInputs = new Map<string, readonly string[]>();
  const transitionPorts = new Map<string, readonly string[]>();
  for (const presentation of bridge.inspectorPresentations) {
    for (const entry of presentation.components ?? []) {
      const names = (entry.pictureInputs ?? []).map(port => port.name);
      if (names.length > 0) componentPorts.set(entry.component, names);
    }
    for (const entry of presentation.operators ?? []) {
      const picNames = (entry.pictureInputs ?? []).map(port => port.name);
      if (picNames.length > 0) operatorPorts.set(entry.operator, picNames);
      const busNames = (entry.busInputs ?? []).map(port => port.name);
      if (busNames.length > 0) operatorBusInputs.set(entry.operator, busNames);
    }
    for (const entry of presentation.transitions ?? []) {
      const names = (entry.pictureInputs ?? []).map(port => port.name);
      if (names.length > 0) transitionPorts.set(entry.operator, names);
    }
  }

  const allOfferings: ProjectedComponentOffering[] = [
    ...bridge.components.map<ProjectedComponentOffering>(entry => {
      const title = resolveOfferingTitle(environment, entry, locale);
      const description = entry.description === undefined ? undefined : resolveLocalizedText(entry.description, locale) || undefined;
      const picturePorts = componentPorts.get(entry.component);
      return {
        component: entry.component,
        offering: entry.id,
        key: `${entry.component}#${entry.id}`,
        role: "component",
        timeline: entry.timeline,
        title,
        ...(description === undefined ? {} : { description }),
        ...(entry.synthetic ? { synthetic: true } : {}),
        ...(entry.media === undefined ? {} : { media: entry.media }),
        ...(picturePorts === undefined ? {} : { picturePorts }),
        parameters: entry.value.parameters,
        duration: entry.value.duration,
      };
    }),
    ...bridge.processes.map<ProjectedComponentOffering>(entry => {
      const title = resolveOfferingTitle(environment, entry, locale);
      const description = entry.description === undefined ? undefined : resolveLocalizedText(entry.description, locale) || undefined;
      const picturePorts = operatorPorts.get(entry.component);
      const busInputs = operatorBusInputs.get(entry.component);
      return {
        component: entry.component,
        offering: entry.id,
        key: `${entry.component}#${entry.id}`,
        role: "process",
        title,
        ...(description === undefined ? {} : { description }),
        ...(entry.synthetic ? { synthetic: true } : {}),
        ...(entry.media === undefined ? {} : { media: entry.media }),
        medium: entry.value.medium,
        scopes: entry.value.scopes,
        temporal: entry.value.temporal,
        ...(entry.value.timing === undefined ? {} : { edgeTimed: true, timing: entry.value.timing }),
        ...(picturePorts === undefined ? {} : { picturePorts }),
        ...(busInputs === undefined ? {} : { busInputs }),
        parameters: entry.value.parameters,
        ...(entry.value.duration === undefined ? {} : { duration: entry.value.duration }),
      };
    }),
    ...bridge.transitions.map<ProjectedComponentOffering>(entry => {
      const title = resolveOfferingTitle(environment, entry, locale);
      const description = entry.description === undefined ? undefined : resolveLocalizedText(entry.description, locale) || undefined;
      const picturePorts = transitionPorts.get(entry.component);
      return {
        component: entry.component,
        offering: entry.id,
        key: `${entry.component}#${entry.id}`,
        role: "transition",
        title,
        ...(description === undefined ? {} : { description }),
        ...(entry.synthetic ? { synthetic: true } : {}),
        ...(entry.media === undefined ? {} : { media: entry.media }),
        ...(picturePorts === undefined ? {} : { picturePorts }),
        parameters: entry.value.parameters,
        duration: entry.value.duration,
      };
    }),
  ];

  let offerings = allOfferings;
  if (input.role) {
    offerings = offerings.filter(item => item.role === input.role);
  }
  if (input.query) {
    const q = input.query.trim();
    const byKey = offerings.filter(item => item.key === q);
    const matches = byKey.length > 0 ? byKey : offerings.filter(item => item.component === q);
    offerings = matches.map(item => {
      const uses: { kind: string; timeline?: string; medium?: string; scopes?: readonly string[] }[] = [];
      if (item.role === "component") {
        uses.push({ kind: "component.materialize", ...(item.timeline === undefined ? {} : { timeline: item.timeline }) });
      } else if (item.role === "process") {
        if (item.medium === "picture" && item.scopes?.includes("adjust")) {
          uses.push({ kind: "adjust.materialize" });
        }
        uses.push({
          kind: "process.materialize",
          ...(item.medium === undefined ? {} : { medium: item.medium }),
          ...(item.scopes === undefined ? {} : { scopes: [...item.scopes] }),
        });
      } else if (item.role === "transition") {
        uses.push({ kind: "transition.materialize" });
      }
      const parameterSchema = matches.length === 1
        ? bridge.authoring.describeParameters(
            item.role === "component" ? "component" : item.role === "transition" ? "transition" : "operator",
            item.component,
            item.parameters,
          )
        : undefined;
      return {
        ...item,
        uses,
        ...(parameterSchema === undefined ? {} : { parameterSchema }),
        ...(matches.length === 1 ? inspectNleOfferingMetadata(environment, item, locale) : {}),
      };
    });
  }

  return { offerings };
}
