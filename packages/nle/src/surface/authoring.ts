import type { DescribeNleParameters, NleDeclaredAssetSlot, NleParameterSchema } from "./parameter-description.js";
import type { NleAnimationAuthoring } from "./animation-authoring.js";
import { assertImplementationBinding, type PackageSymbol } from "../implementation.js";
import { indexNleProject } from "../indexing.js";
import { assertNleParameterGroups, isSubtreePath, planNleComponentParameters, planNleProcessParameters, resolveNleComponentItem, resolveNleProcess, resolveNleTransition } from "../managed-parameters.js";
import type { NleComponentDefinitions } from "./component-definition.js";
import {
  flattenNlePictureTracks,
  isNlePictureStack,
  type NleAdjustItem,
  type NleAudioBus,
  type NleAudioBusProcess,
  type NleAudioItem,
  type NleAudioItemProcess,
  type NleAudioTrack,
  type NleAudioTrackProcess,
  type NleComponentItem,
  type NleComposition,
  type NleParameterGroup,
  type NleParameterRecord,
  type NlePictureItem,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureSignalTrack,
  type NlePictureStack,
  type NlePictureTrack,
  type NlePictureTransition,
  type NleProcess,
  type NlePresentItem,
  type NleProject,
  type NleTrack,
} from "../types.js";
import { applyNleTransaction, type NleCommand, type NleTransaction } from "../transaction.js";
import { assertContributionOwner, packageSymbolKey } from "./symbol.js";

export const nleAuthoringContributionKind = "hypit.nle-authoring";

export type NleComponentAuthoringContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly track: NlePictureTrack | NlePictureSignalTrack;
  readonly item: NleComponentItem;
};

export type NleProcessAuthoringContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly track?: NleTrack | NlePictureSignalTrack;
  readonly stack?: NlePictureStack;
  readonly item?: NlePresentItem | NleAdjustItem;
  readonly bus?: NleAudioBus;
  readonly process: NleProcess;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly scope:
    | { readonly kind: "adjust" }
    | { readonly kind: "occurrence"; readonly medium: "picture" | "audio" }
    | { readonly kind: "stack" }
    | { readonly kind: "track" }
    | { readonly kind: "bus" };
};

export type NleTransitionAuthoringContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly track: NlePictureTrack | NlePictureSignalTrack;
  readonly transition: NlePictureTransition;
};

export type NleTransitionAuthoring = {
  readonly describeParameters?: DescribeNleParameters;
  readonly animation?: NleAnimationAuthoring;
  readonly operator: PackageSymbol;
  readonly parameterGroups?: readonly NleParameterGroup[];
  readonly declaredAssetSlots?: readonly NleDeclaredAssetSlot[];
  readonly editParameters: (operation: unknown, context: NleTransitionAuthoringContext) => Readonly<Record<string, unknown>>;
  readonly assetSlots?: (context: NleTransitionAuthoringContext) => readonly string[];
};

export type NleComponentAuthoring = {
  readonly describeParameters?: DescribeNleParameters;
  readonly animation?: NleAnimationAuthoring;
  readonly component: PackageSymbol;
  readonly declaredAssetSlots?: readonly NleDeclaredAssetSlot[];
  /** Package-owned parameter operation. The returned closed parameters replace this occurrence's parameters. */
  readonly editParameters?: (
    operation: unknown,
    context: NleComponentAuthoringContext,
  ) => Readonly<Record<string, unknown>>;
  /** Optional list of currently active `<asset-input>` slot names so removed list/variant rows prune orphaned asset bindings. */
  readonly assetSlots?: (context: NleComponentAuthoringContext) => readonly string[];
};

export type NleOperatorParameterAuthoring = {
  readonly describeParameters?: DescribeNleParameters;
  readonly animation?: NleAnimationAuthoring;
  readonly operator: PackageSymbol;
  readonly parameterGroups?: readonly NleParameterGroup[];
  readonly declaredAssetSlots?: readonly NleDeclaredAssetSlot[];
  readonly editParameters: (
    operation: unknown,
    context: NleProcessAuthoringContext,
  ) => Readonly<Record<string, unknown>>;
  readonly assetSlots?: (context: NleProcessAuthoringContext) => readonly string[];
};

export type NleProcessAddress =
  | {
      readonly kind: "occurrence";
      readonly item: string;
      readonly medium: "picture" | "audio";
      readonly process: string;
    }
  | {
      readonly kind: "stack";
      readonly stack: string;
      readonly process: string;
    }
  | {
      readonly kind: "track";
      readonly track: string;
      readonly process: string;
    }
  | {
      readonly kind: "bus";
      readonly composition: string;
      readonly bus: string;
      readonly process: string;
    };

/** One explicitly selected npm package's process-local NLE authoring contribution. */
export type NleAuthoringContribution = {
  readonly kind: typeof nleAuthoringContributionKind;
  readonly package: string;
  readonly components: readonly NleComponentAuthoring[];
  readonly operators: readonly NleOperatorParameterAuthoring[];
  readonly transitions?: readonly NleTransitionAuthoring[];
};

type AnimatedInstance = NleComponentItem | NleProcess | NlePictureTransition;
export type NleAuthoringHost = {
  readonly describeParameters: (kind: "component" | "operator" | "transition", symbol: PackageSymbol,
    parameters: Readonly<Record<string, unknown>>) => NleParameterSchema;
  readonly animationAuthoring: (instance: AnimatedInstance) => NleAnimationAuthoring | undefined;
  readonly parameterGroups: (kind: "component" | "operator" | "transition", symbol: PackageSymbol) => readonly NleParameterGroup[];
  readonly declaredAssetSlots: (kind: "component" | "operator" | "transition", symbol: PackageSymbol) => readonly NleDeclaredAssetSlot[];
  readonly componentAssetSlots: (context: NleComponentAuthoringContext) => readonly string[];
  readonly operatorAssetSlots: (context: NleProcessAuthoringContext) => readonly string[];
  readonly transitionAssetSlots: (context: NleTransitionAuthoringContext) => readonly string[];
  readonly hasComponentParameterAuthoring: (component: PackageSymbol) => boolean;
  readonly hasOperatorParameterAuthoring: (operator: PackageSymbol) => boolean;
  readonly hasTransitionParameterAuthoring: (operator: PackageSymbol) => boolean;
  readonly operatorParameterGroups: (operator: PackageSymbol) => readonly NleParameterGroup[];
  readonly transitionParameterGroups: (operator: PackageSymbol) => readonly NleParameterGroup[];
  readonly assertOperatorParameterRecords: (project: NleProject) => void;
  readonly planTransitionParameterEdit: (context: NleTransitionAuthoringContext, operation: unknown) => NleTransaction;
  readonly planComponentParameterEdit: (
    context: NleComponentAuthoringContext,
    operation: unknown,
  ) => NleTransaction;
  readonly planProcessParameterEdit: (
    context: NleProcessAuthoringContext,
    address: NleProcessAddress,
    operation: unknown,
  ) => NleTransaction;
};

export function createNleComponentAuthoringContext(
  project: NleProject,
  itemId: string,
): NleComponentAuthoringContext {
  const located = indexNleProject(project).item(itemId);
  if (located === undefined || (located.medium !== "picture" && located.medium !== "signal")
    || located.item.kind !== "present" || located.item.source !== "component") {
    throw new Error(`NLE Item ${itemId} is not a Component Present.`);
  }
  return { project, composition: located.composition, track: located.track, item: located.item };
}

const assetSlotPattern = /^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u;

function assertDeclaredAssetSlots(slots: readonly NleDeclaredAssetSlot[] | undefined, label: string): void {
  if (slots === undefined) return;
  if (!Array.isArray(slots)) throw new Error(`${label} declaredAssetSlots must be an array.`);
  const seen = new Set<string>();
  for (const entry of slots) {
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`${label} declaredAssetSlots entries must be objects.`);
    }
    if (typeof entry.slot !== "string" || !assetSlotPattern.test(entry.slot)) {
      throw new Error(`${label} declaredAssetSlots has an invalid slot name.`);
    }
    if (seen.has(entry.slot)) {
      throw new Error(`${label} declaredAssetSlots repeats slot ${entry.slot}.`);
    }
    seen.add(entry.slot);
    if (entry.kinds !== undefined && (!Array.isArray(entry.kinds) || entry.kinds.some((kind: unknown) => typeof kind !== "string" || kind.length === 0))) {
      throw new Error(`${label} declaredAssetSlots.${entry.slot}.kinds is invalid.`);
    }
    if (entry.required !== undefined && typeof entry.required !== "boolean") {
      throw new Error(`${label} declaredAssetSlots.${entry.slot}.required must be boolean.`);
    }
    if (entry.defaultAsset !== undefined) {
      if (typeof entry.defaultAsset !== "string" || entry.defaultAsset.trim().length === 0
        || entry.defaultAsset.startsWith("/") || entry.defaultAsset.startsWith("assets/")
        || entry.defaultAsset.includes("..") || entry.defaultAsset.includes(":") || entry.defaultAsset.includes("\\")) {
        throw new Error(`${label} declaredAssetSlots.${entry.slot}.defaultAsset must be a clean relative asset path.`);
      }
    }
  }
}

function assertContribution(value: NleAuthoringContribution): void {
  if (value === null || typeof value !== "object") {
    throw new Error("NLE authoring contribution must be an object.");
  }
  for (const key of Object.keys(value)) {
    if (!["kind", "package", "components", "operators", "transitions"].includes(key)) {
      throw new Error(`Unknown NLE authoring contribution field: ${key}.`);
    }
  }
  if (!Array.isArray(value.components)
    || !Array.isArray(value.operators) || (value.transitions !== undefined && !Array.isArray(value.transitions))) {
    throw new Error("NLE authoring contribution declarations must be arrays.");
  }
  assertContributionOwner(value.package, [
    ...value.components.map((entry) => entry.component),
    ...value.operators.map((entry) => entry.operator),
    ...(value.transitions ?? []).map(entry => entry.operator),
  ], "NLE authoring contribution");
  for (const entry of [...value.components, ...value.operators, ...(value.transitions ?? [])]) {
    if (entry.describeParameters !== undefined && typeof entry.describeParameters !== "function") {
      throw new Error("NLE parameter description must be callable.");
    }
  }
  for (const entry of [...value.components, ...value.operators, ...(value.transitions ?? [])]) {
    if (entry.animation !== undefined && (typeof entry.animation?.properties !== "function" || typeof entry.animation?.validate !== "function")) {
      throw new Error("NLE animation authoring requires properties and validate functions.");
    }
  }
  const keys = new Set<string>();
  for (const entry of value.components) {
    const key = `component:${packageSymbolKey(entry.component)}`;
    if (Object.keys(entry).some(field => !["component", "editParameters", "assetSlots", "declaredAssetSlots", "animation", "describeParameters"].includes(field))) {
      throw new Error(`NLE authoring contribution ${key} has invalid fields.`);
    }
    if (keys.has(key)) throw new Error(`NLE authoring contribution repeats ${key}.`);
    keys.add(key);
    assertDeclaredAssetSlots(entry.declaredAssetSlots, `NLE Component ${key}`);
    if (entry.editParameters !== undefined && typeof entry.editParameters !== "function") {
      throw new Error(`NLE authoring contribution ${key} editParameters is not callable.`);
    }
    if (entry.assetSlots !== undefined && typeof entry.assetSlots !== "function") {
      throw new Error(`NLE authoring contribution ${key} assetSlots is not callable.`);
    }
  }
  for (const entry of value.operators) {
    const key = `operator:${packageSymbolKey(entry.operator)}`;
    if (Object.keys(entry).some(field => !["operator", "parameterGroups", "editParameters", "assetSlots", "declaredAssetSlots", "animation", "describeParameters"].includes(field))) {
      throw new Error(`NLE authoring contribution ${key} has invalid fields.`);
    }
    if (keys.has(key)) throw new Error(`NLE authoring contribution repeats ${key}.`);
    keys.add(key);
    assertNleParameterGroups(entry.parameterGroups, `NLE Operator ${key}`);
    assertDeclaredAssetSlots(entry.declaredAssetSlots, `NLE Operator ${key}`);
    if (typeof entry.editParameters !== "function") {
      throw new Error(`NLE authoring contribution ${key} editParameters is not callable.`);
    }
    if (entry.assetSlots !== undefined && typeof entry.assetSlots !== "function") {
      throw new Error(`NLE authoring contribution ${key} assetSlots is not callable.`);
    }
  }
  for (const entry of value.transitions ?? []) {
    const key = `transition:${packageSymbolKey(entry.operator)}`;
    if (Object.keys(entry).some(field => !["operator", "parameterGroups", "editParameters", "assetSlots", "declaredAssetSlots", "animation", "describeParameters"].includes(field))) {
      throw new Error(`NLE authoring contribution ${key} has invalid fields.`);
    }
    if (keys.has(key)) throw new Error(`NLE authoring contribution repeats ${key}.`);
    keys.add(key);
    assertNleParameterGroups(entry.parameterGroups, `NLE Transition ${key}`);
    assertDeclaredAssetSlots(entry.declaredAssetSlots, `NLE Transition ${key}`);
    if (typeof entry.editParameters !== "function") throw new Error(`NLE authoring contribution ${key} editParameters is not callable.`);
    if (entry.assetSlots !== undefined && typeof entry.assetSlots !== "function") {
      throw new Error(`NLE authoring contribution ${key} assetSlots is not callable.`);
    }
  }

}

export function createNleAuthoringContribution(value: {
  readonly package: string;
  readonly components?: readonly NleComponentAuthoring[];
  readonly operators?: readonly NleOperatorParameterAuthoring[];
  readonly transitions?: readonly NleTransitionAuthoring[];
}): NleAuthoringContribution {
  const contribution: NleAuthoringContribution = {
    kind: nleAuthoringContributionKind,
    package: value.package,
    components: [...(value.components ?? [])],
    operators: [...(value.operators ?? [])],
    ...(value.transitions === undefined ? {} : { transitions: [...value.transitions] }),
  };
  assertContribution(contribution);
  return contribution;
}

/** Assemble only caller-selected installed contributions; missing and duplicate symbols stay observable. */
export function createNleAuthoringHost(
  contributions: readonly NleAuthoringContribution[],
  componentDefinitions?: NleComponentDefinitions,
): NleAuthoringHost {
  const components = new Map<string, NleComponentAuthoring>();
  const operators = new Map<string, NleOperatorParameterAuthoring>();
  const transitions = new Map<string, NleTransitionAuthoring>();
  for (const contribution of contributions) {
    assertContribution(contribution);
    for (const entry of contribution.components) {
      const key = packageSymbolKey(entry.component);
      if (components.has(key)) throw new Error(`NLE authoring Host has multiple Component declarations for ${key}.`);
      components.set(key, entry);
    }
    for (const entry of contribution.operators) {
      const key = packageSymbolKey(entry.operator);
      if (operators.has(key)) throw new Error(`NLE authoring Host has multiple Operator declarations for ${key}.`);
      operators.set(key, entry);
    }
    for (const entry of contribution.transitions ?? []) {
      const key = packageSymbolKey(entry.operator);
      if (transitions.has(key)) throw new Error(`NLE authoring Host has multiple Transition declarations for ${key}.`);
      transitions.set(key, entry);
    }
  }
  const host: NleAuthoringHost = {
    describeParameters(kind, symbol, parameters) {
      const key = packageSymbolKey(symbol);
      const entry = kind === "component" ? components.get(key) : kind === "operator" ? operators.get(key) : transitions.get(key);
      const groups = host.parameterGroups(kind, symbol);
      if (!entry?.describeParameters) return { status: "undeclared", symbol, groups };
      try {
        return { ...entry.describeParameters(parameters), status: "described", symbol, groups };
      } catch (error) {
        return { status: "unavailable", symbol, groups, diagnostic: error instanceof Error ? error.message : String(error) };
      }
    },
    animationAuthoring(instance) {
      if ("component" in instance) return components.get(packageSymbolKey(instance.component))?.animation;
      if ("outgoing" in instance) {
        return transitions.get(packageSymbolKey(instance.operator))?.animation
          ?? operators.get(packageSymbolKey(instance.operator))?.animation;
      }
      return operators.get(packageSymbolKey(instance.operator))?.animation;
    },
    parameterGroups(kind, symbol) {
      if (kind === "component") return componentDefinitions?.definition(symbol).parameterGroups ?? [];
      return kind === "operator" ? host.operatorParameterGroups(symbol) : host.transitionParameterGroups(symbol);
    },
    declaredAssetSlots(kind, symbol) {
      const key = packageSymbolKey(symbol);
      const entry = kind === "component" ? components.get(key) : kind === "operator" ? operators.get(key) : transitions.get(key);
      return entry?.declaredAssetSlots ?? [];
    },
    componentAssetSlots(context) {
      const { item } = context;
      const declare = components.get(packageSymbolKey(item.component))?.assetSlots;
      if (declare === undefined) return [];
      const slots = declare({ ...context, item: resolveNleComponentItem(context.project, item) });
      if (!Array.isArray(slots)) throw new Error(`NLE Component ${item.id} assetSlots must be an array.`);
      const seen = new Set<string>();
      for (const slot of slots) {
        if (typeof slot !== "string" || !assetSlotPattern.test(slot)) {
          throw new Error(`NLE Component ${item.id} has an invalid asset slot declaration.`);
        }
        if (seen.has(slot)) throw new Error(`NLE Component ${item.id} repeats asset slot ${slot}.`);
        seen.add(slot);
      }
      return [...slots];
    },
    operatorAssetSlots(context) {
      const { process } = context;
      const declare = operators.get(packageSymbolKey(process.operator))?.assetSlots;
      if (declare === undefined) return [];
      const resolved = resolveNleProcess(context.project, process);
      const slots = declare({ ...context, process: resolved, parameters: resolved.parameters });
      if (!Array.isArray(slots)) throw new Error(`NLE Operator ${process.id} assetSlots must be an array.`);
      const seen = new Set<string>();
      for (const slot of slots) {
        if (typeof slot !== "string" || !assetSlotPattern.test(slot)) {
          throw new Error(`NLE Operator ${process.id} has an invalid asset slot declaration.`);
        }
        if (seen.has(slot)) throw new Error(`NLE Operator ${process.id} repeats asset slot ${slot}.`);
        seen.add(slot);
      }
      return [...slots];
    },
    transitionAssetSlots(context) {
      const { transition } = context;
      const declare = transitions.get(packageSymbolKey(transition.operator))?.assetSlots;
      if (declare === undefined) return [];
      const resolved = resolveNleTransition(context.project, transition);
      const slots = declare({ ...context, transition: resolved });
      if (!Array.isArray(slots)) throw new Error(`NLE Transition ${transition.id} assetSlots must be an array.`);
      const seen = new Set<string>();
      for (const slot of slots) {
        if (typeof slot !== "string" || !assetSlotPattern.test(slot)) {
          throw new Error(`NLE Transition ${transition.id} has an invalid asset slot declaration.`);
        }
        if (seen.has(slot)) throw new Error(`NLE Transition ${transition.id} repeats asset slot ${slot}.`);
        seen.add(slot);
      }
      return [...slots];
    },
    hasComponentParameterAuthoring(component) {
      return components.get(packageSymbolKey(component))?.editParameters !== undefined;
    },
    hasOperatorParameterAuthoring(operator) {
      return operators.has(packageSymbolKey(operator));
    },
    hasTransitionParameterAuthoring(operator) {
      return transitions.has(packageSymbolKey(operator));
    },
    operatorParameterGroups(operator) {
      return operators.get(packageSymbolKey(operator))?.parameterGroups ?? [];
    },
    transitionParameterGroups(operator) {
      return transitions.get(packageSymbolKey(operator))?.parameterGroups ?? [];
    },
    assertOperatorParameterRecords(project) {
      const records = new Map<string, NleParameterRecord>((project.parameterRecords ?? []).map(record => [record.id, record]));
      const groupsFor = (symbol: PackageSymbol, kind: "operator" | "transition") =>
        kind === "transition"
          ? transitions.get(packageSymbolKey(symbol))?.parameterGroups
          : operators.get(packageSymbolKey(symbol))?.parameterGroups;
      for (const record of project.parameterRecords ?? []) {
        if (record.target !== "operator") continue;
        const symbolKey = packageSymbolKey(record.component);
        const owner = operators.get(symbolKey) ?? transitions.get(symbolKey);
        if (owner === undefined) continue;
        const declared = owner.parameterGroups ?? [];
        const group = declared.find(candidate => candidate.id === record.group);
        if (group === undefined) {
          throw new Error(`NLE parameter record ${record.id} does not match declared operator group ${record.group}.`);
        }
      }
      const checkHost = (
        label: string,
        kind: "operator" | "transition",
        target: Pick<NleProcess, "operator" | "parameters" | "assets" | "parameterRefs" | "animations">,
      ) => {
        if (target.parameterRefs === undefined) return;
        const declared = groupsFor(target.operator, kind);
        if (declared === undefined) return;
        for (const ref of target.parameterRefs) {
          const record = records.get(ref);
          const group = record === undefined ? undefined : declared.find(candidate => candidate.id === record.group);
          if (group === undefined) continue;
          if (Object.hasOwn(target.parameters, group.id)) {
            throw new Error(`${label} has multiple parameter sources for ${group.id}.`);
          }
          for (const slot of Object.keys(target.assets ?? {})) {
            if (isSubtreePath(slot, group.id)) {
              throw new Error(`${label} has multiple asset sources for "${slot}" because "${group.id}" is owned by referenced parameter group "${group.id}".`);
            }
          }
          for (const path of Object.keys(target.animations ?? {})) {
            if (target.animations?.[path] === undefined) continue;
            if (isSubtreePath(path, group.id)) {
              throw new Error(`${label} cannot animate "${path}" because "${group.id}" is owned by referenced parameter group "${group.id}".`);
            }
          }
        }
      };
      for (const composition of project.compositions) {
        for (const track of flattenNlePictureTracks(composition.picture.tracks)) {
          for (const item of track.items) {
            if (item.kind === "adjust") {
              for (const process of item.processes) {
                checkHost(`NLE Adjust ${item.id} Process ${process.id}`, "operator", process);
              }
              continue;
            }
            for (const process of item.picture.processes ?? []) {
              checkHost(`NLE Process ${process.id}`, "operator", process);
            }
          }
        }
        for (const signal of composition.picture.signals ?? []) {
          for (const item of signal.items) {
            for (const process of item.picture.processes ?? []) {
              checkHost(`NLE Signal ${signal.id} Process ${process.id}`, "operator", process);
            }
          }
        }
        const checkStacks = (layers: readonly import("../types.js").NlePictureLayer[]): void => {
          for (const layer of layers) {
            if (!isNlePictureStack(layer)) continue;
            if (layer.isolate) {
              for (const process of layer.processes ?? []) {
                checkHost(`NLE Stack ${layer.id} Process ${process.id}`, "operator", process);
              }
            }
            checkStacks(layer.tracks);
          }
        };
        checkStacks(composition.picture.tracks);
        for (const transition of composition.picture.transitions) {
          checkHost(`NLE Transition ${transition.id}`, "transition", transition);
        }
        for (const track of composition.audio.tracks) {
          for (const process of track.processes ?? []) {
            checkHost(`NLE Audio Track ${track.id} Process ${process.id}`, "operator", process);
          }
          for (const item of track.items) {
            for (const process of item.processes ?? []) {
              checkHost(`NLE Audio Process ${process.id}`, "operator", process);
            }
          }
        }
        for (const bus of composition.audio.buses) {
          for (const process of bus.processes ?? []) {
            checkHost(`NLE Audio Bus ${bus.id} Process ${process.id}`, "operator", process);
          }
        }
      }
    },
    planTransitionParameterEdit(context, operation) {
      const { transition } = context;
      const authored = context.composition.picture.transitions.find(candidate => candidate.id === transition.id) ?? transition;
      const key = packageSymbolKey(authored.operator);
      const contribution = transitions.get(key);
      if (contribution === undefined) throw new Error(`NLE Transition parameter authoring ${key} is not installed.`);
      assertImplementationBinding({ implementation: authored.operator, parameters: { operation } },
        `NLE Transition ${authored.id} parameter operation`);
      const resolved = resolveNleTransition(context.project, authored);
      const parameters = contribution.editParameters(structuredClone(operation), { ...context, transition: resolved });
      assertImplementationBinding({ implementation: authored.operator, parameters }, `NLE Transition ${authored.id} edited parameters`);
      return planNleProcessParameters(context.project, authored, structuredClone(parameters), local => ({
        kind: "picture-transition.replace",
        transition: { ...structuredClone(authored), parameters: local },
      }), contribution.parameterGroups);
    },
    planComponentParameterEdit(context, operation) {
      const key = packageSymbolKey(context.item.component);
      const edit = components.get(key)?.editParameters;
      if (edit === undefined) throw new Error(`NLE Component parameter authoring ${key} is not installed.`);
      assertImplementationBinding({ implementation: context.item.component, parameters: { operation } },
        `NLE Component ${key} parameter operation`);
      const parameters = edit(structuredClone(operation), {
        ...context, item: structuredClone(resolveNleComponentItem(context.project, context.item)),
      });
      assertImplementationBinding({ implementation: context.item.component, parameters },
        `NLE Component ${key} edited parameters`);
      const componentGroups = componentDefinitions?.definition(context.item.component).parameterGroups;
      const plan = planNleComponentParameters(context.project, context.item, parameters, componentGroups);
      if (components.get(key)?.assetSlots === undefined || plan.commands.length === 0) return plan;
      const records = new Set(plan.commands.flatMap(command => command.kind === "parameter-record.update" ? [command.id] : []));
      const candidates = records.size === 0 ? [context] : indexNleProject(context.project).componentUsers(context.item.component)
        .filter(({ item }) => item.kind === "present" && item.source === "component"
          && (item.id === context.item.id || item.parameterRefs?.some(id => records.has(id))));
      const bound = candidates.filter(({ item }) => item.kind === "present" && item.source === "component" && item.assets !== undefined);
      if (bound.length === 0) return plan;
      const draft = applyNleTransaction(context.project, plan);
      const replacements = new Map<string, NleCommand>();
      for (const { item } of bound) {
        const previous = createNleComponentAuthoringContext(context.project, item.id);
        const updated = createNleComponentAuthoringContext(draft, item.id);
        const nextSlots = new Set(host.componentAssetSlots(updated));
        const removed = new Set(host.componentAssetSlots(previous).filter(slot => !nextSlots.has(slot)));
        const { assets, ...occurrence } = updated.item;
        const remaining = Object.entries(assets ?? {}).filter(([slot]) => !removed.has(slot));
        if (remaining.length !== Object.keys(assets ?? {}).length) {
          replacements.set(item.id, { kind: "picture-item.replace", item: { ...occurrence,
            ...(remaining.length === 0 ? {} : { assets: Object.fromEntries(remaining) }) } });
        }
      }
      return { commands: [...plan.commands.filter(command => command.kind !== "picture-item.replace" || !replacements.has(command.item.id)),
        ...replacements.values()] };
    },
    planProcessParameterEdit(context, address, operation) {
      const key = packageSymbolKey(context.process.operator);
      const contribution = operators.get(key);
      const edit = contribution?.editParameters;
      if (edit === undefined) throw new Error(`NLE Operator parameter authoring ${key} is not installed.`);
      const groups = contribution?.parameterGroups;
      assertImplementationBinding({ implementation: context.process.operator, parameters: { operation } },
        `NLE Operator ${key} parameter operation`);
      const resolved = resolveNleProcess(context.project, context.process);
      const parameters = edit(structuredClone(operation), { ...context, process: resolved, parameters: resolved.parameters });
      assertImplementationBinding({ implementation: context.process.operator, parameters },
        `NLE Operator ${key} edited parameters`);
      if (address.kind === "stack") {
        const stackProcesses = context.stack?.isolate ? context.stack.processes : undefined;
        const authoredProcess = (stackProcesses?.find(candidate => candidate.id === address.process) ?? context.process) as NlePictureProcess;
        return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
          kind: "picture-stack-process.replace",
          stack: address.stack,
          process: { ...structuredClone(authoredProcess), parameters: local },
        }), groups);
      }
      if (address.kind === "track") {
        const audioTrack = context.track as NleAudioTrack | undefined;
        const authoredProcess = (audioTrack?.processes?.find(candidate => candidate.id === address.process) ?? context.process) as NleAudioTrackProcess;
        return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
          kind: "audio-track-process.replace",
          track: address.track,
          process: { ...structuredClone(authoredProcess), parameters: local },
        }), groups);
      }
      if (address.kind === "bus") {
        const bus = context.bus ?? context.composition.audio.buses.find(candidate => candidate.id === address.bus);
        if (bus === undefined) throw new Error(`Unknown NLE Audio Bus ${address.bus}.`);
        const authoredProcess: NleAudioBusProcess = bus.processes?.find(candidate => candidate.id === address.process) ?? context.process;
        return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
          kind: "audio-bus.replace",
          composition: address.composition,
          bus: {
            ...structuredClone(bus),
            processes: (bus.processes ?? []).map(candidate =>
              candidate.id === address.process
                ? { ...structuredClone(authoredProcess), parameters: local }
                : structuredClone(candidate)),
          },
        }), groups);
      }
      if (address.medium === "picture") {
        const pictureItem = context.item as NlePictureItem | undefined;
        const processes = pictureItem?.kind === "adjust" ? pictureItem.processes : pictureItem?.picture.processes;
        const authoredProcess = (processes?.find(candidate => candidate.id === address.process) ?? context.process) as NlePictureProcess;
        return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
          kind: "picture-process.replace",
          item: address.item,
          process: { ...structuredClone(authoredProcess), parameters: local },
        }), groups);
      }
      const audioItem = context.item as NleAudioItem | undefined;
      const authoredProcess = (audioItem?.processes?.find(candidate => candidate.id === address.process) ?? context.process) as NleAudioItemProcess;
      return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
        kind: "audio-item-process.replace",
        item: address.item,
        process: { ...structuredClone(authoredProcess), parameters: local },
      }), groups);
    },
  };
  return host;
}
