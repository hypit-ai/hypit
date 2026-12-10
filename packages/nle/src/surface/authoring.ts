import { assertImplementationBinding, type PackageSymbol } from "../implementation.js";
import { indexNleProject } from "../indexing.js";
import { planNleComponentParameters, planNleProcessParameters, resolveNleComponentItem, resolveNleProcess, resolveNleTransition } from "../managed-parameters.js";
import type {
  NleAdjustItem,
  NleAudioBus,
  NleAudioBusProcess,
  NleAudioItem,
  NleAudioItemProcess,
  NleAudioTrack,
  NleAudioTrackProcess,
  NleOperatorAdjustItem,
  NleComponentItem,
  NleComposition,
  NleMediaInterpretation,
  NleMediaReference,
  NlePicturePresentItem,
  NlePictureProcess,
  NlePictureTrack,
  NlePictureTransition,
  NleProcess,
  NlePresentItem,
  NleProject,
  NleTrack,
} from "../types.js";
import { applyNleTransaction, type NleCommand, type NleTransaction } from "../transaction.js";
import { assertContributionOwner, packageSymbolKey } from "./symbol.js";

export const nleAuthoringContributionKind = "hypit.nle-authoring";

export type NleComponentAuthoringContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly track: NlePictureTrack;
  readonly item: NleComponentItem;
};

/** One package-owned Media role in the current Component occurrence. */
export type NleComponentMediaInput = {
  readonly slot: string;
  readonly label: string;
  readonly required: boolean;
  readonly picture?: "any" | "constant" | "signal";
  readonly audio?: true;
};

export function acceptsNleComponentMedia(input: NleComponentMediaInput, interpretation: NleMediaInterpretation): boolean {
  return (input.picture === undefined
    || (interpretation.picture !== undefined && (input.picture === "any" || input.picture === interpretation.picture.kind)))
    && (input.audio !== true || interpretation.audio !== undefined);
}

export type NleProcessAuthoringContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly track?: NleTrack;
  readonly item?: NlePresentItem | NleAdjustItem;
  readonly bus?: NleAudioBus;
  readonly process: NleProcess;
  readonly parameters: Readonly<Record<string, unknown>>;
  readonly scope:
    | { readonly kind: "adjust" }
    | { readonly kind: "occurrence"; readonly medium: "picture" | "audio" }
    | { readonly kind: "track" }
    | { readonly kind: "bus" };
};

export type NleTransitionAuthoringContext = {
  readonly project: NleProject;
  readonly composition: NleComposition;
  readonly track: NlePictureTrack;
  readonly transition: NlePictureTransition;
};

export type NleTransitionAuthoring = {
  readonly operator: PackageSymbol;
  readonly editParameters: (operation: unknown, context: NleTransitionAuthoringContext) => Readonly<Record<string, unknown>>;
};

export type NleComponentAuthoring = {
  readonly component: PackageSymbol;
  /** Package-owned parameter operation. The returned closed parameters replace this occurrence's parameters. */
  readonly editParameters?: (
    operation: unknown,
    context: NleComponentAuthoringContext,
  ) => Readonly<Record<string, unknown>>;
  readonly mediaInputs?: (context: NleComponentAuthoringContext) => readonly NleComponentMediaInput[];
};

export type NleOperatorParameterAuthoring = {
  readonly operator: PackageSymbol;
  readonly editParameters: (
    operation: unknown,
    context: NleProcessAuthoringContext,
  ) => Readonly<Record<string, unknown>>;
};

export type NleProcessAddress =
  | { readonly kind: "adjust"; readonly item: string }
  | {
      readonly kind: "occurrence";
      readonly item: string;
      readonly medium: "picture" | "audio";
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

export type NleAuthoringHost = {
  readonly componentMediaInputs: (context: NleComponentAuthoringContext) => readonly NleComponentMediaInput[];
  readonly hasComponentParameterAuthoring: (component: PackageSymbol) => boolean;
  readonly hasOperatorParameterAuthoring: (operator: PackageSymbol) => boolean;
  readonly hasTransitionParameterAuthoring: (operator: PackageSymbol) => boolean;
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
  if (located === undefined || located.medium !== "picture" || located.item.kind !== "present" || located.item.source !== "component") {
    throw new Error(`NLE Item ${itemId} is not a Component Present.`);
  }
  return { project, composition: located.composition, track: located.track, item: located.item };
}

export function planNleComponentMediaEdit(
  authoring: NleAuthoringHost,
  context: NleComponentAuthoringContext,
  slot: string,
  binding?: { readonly asset: NleMediaReference; readonly interpretation: NleMediaInterpretation },
): NleTransaction {
  const { item } = context;
  const input = authoring.componentMediaInputs(context).find(entry => entry.slot === slot);
  if (input === undefined) throw new Error(`NLE Component ${item.id} does not declare Media input ${slot}.`);
  if (binding !== undefined && !acceptsNleComponentMedia(input, binding.interpretation)) {
    throw new Error(`NLE Media ${binding.asset.path} does not satisfy Component ${item.id} input ${slot}.`);
  }
  if (item.assets?.[slot]?.path === binding?.asset.path) return { commands: [] };
  const { assets: existing, ...occurrence } = structuredClone(item);
  const assets = { ...existing };
  if (binding === undefined) delete assets[slot];
  else assets[slot] = structuredClone(binding.asset);
  return { commands: [{ kind: "picture-item.replace", item: { ...occurrence, ...(Object.keys(assets).length === 0 ? {} : { assets }) } }] };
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
  const keys = new Set<string>();
  for (const entry of value.components) {
    const key = `component:${packageSymbolKey(entry.component)}`;
    if (Object.keys(entry).some(field => !["component", "editParameters", "mediaInputs"].includes(field))) {
      throw new Error(`NLE authoring contribution ${key} has invalid fields.`);
    }
    if (keys.has(key)) throw new Error(`NLE authoring contribution repeats ${key}.`);
    keys.add(key);
    if (entry.editParameters !== undefined && typeof entry.editParameters !== "function") {
      throw new Error(`NLE authoring contribution ${key} editParameters is not callable.`);
    }
    if (entry.mediaInputs !== undefined && typeof entry.mediaInputs !== "function") {
      throw new Error(`NLE authoring contribution ${key} mediaInputs is not callable.`);
    }
  }
  for (const entry of value.operators) {
    const key = `operator:${packageSymbolKey(entry.operator)}`;
    if (Object.keys(entry).some(field => !["operator", "editParameters"].includes(field))) {
      throw new Error(`NLE authoring contribution ${key} has invalid fields.`);
    }
    if (keys.has(key)) throw new Error(`NLE authoring contribution repeats ${key}.`);
    keys.add(key);
    if (typeof entry.editParameters !== "function") {
      throw new Error(`NLE authoring contribution ${key} editParameters is not callable.`);
    }
  }
  for (const entry of value.transitions ?? []) {
    const key = `transition:${packageSymbolKey(entry.operator)}`;
    if (keys.has(key)) throw new Error(`NLE authoring contribution repeats ${key}.`);
    keys.add(key);
    if (typeof entry.editParameters !== "function") throw new Error(`NLE authoring contribution ${key} editParameters is not callable.`);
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
    componentMediaInputs(context) {
      const { item } = context;
      const declare = components.get(packageSymbolKey(item.component))?.mediaInputs;
      if (declare === undefined) return [];
      const inputs = declare({ ...context, item: resolveNleComponentItem(context.project, item) });
      if (!Array.isArray(inputs)) throw new Error(`NLE Component ${item.id} Media inputs must be an array.`);
      const slots = new Set<string>();
      for (const input of inputs as readonly NleComponentMediaInput[]) {
        if (input === null || typeof input !== "object" || Array.isArray(input)
          || !Object.keys(input).every(key => ["slot", "label", "required", "picture", "audio"].includes(key))
          || typeof input.slot !== "string" || !/^[A-Za-z][A-Za-z0-9_.:#-]{0,191}$/u.test(input.slot)
          || typeof input.label !== "string" || input.label.trim().length === 0 || typeof input.required !== "boolean"
          || (input.picture !== undefined && !["any", "constant", "signal"].includes(input.picture))
          || (input.audio !== undefined && input.audio !== true) || (input.picture === undefined && input.audio !== true)) {
          throw new Error(`NLE Component ${item.id} has an invalid Media input declaration.`);
        }
        if (slots.has(input.slot)) throw new Error(`NLE Component ${item.id} repeats Media input ${input.slot}.`);
        slots.add(input.slot);
      }
      return structuredClone(inputs);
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
      }));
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
      const plan = planNleComponentParameters(context.project, context.item, parameters);
      if (components.get(key)?.mediaInputs === undefined || plan.commands.length === 0) return plan;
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
        const nextSlots = new Set(host.componentMediaInputs(updated).map(input => input.slot));
        const removed = new Set(host.componentMediaInputs(previous).filter(input => !nextSlots.has(input.slot)).map(input => input.slot));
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
      const edit = operators.get(key)?.editParameters;
      if (edit === undefined) throw new Error(`NLE Operator parameter authoring ${key} is not installed.`);
      assertImplementationBinding({ implementation: context.process.operator, parameters: { operation } },
        `NLE Operator ${key} parameter operation`);
      const resolved = resolveNleProcess(context.project, context.process);
      const parameters = edit(structuredClone(operation), { ...context, process: resolved, parameters: resolved.parameters });
      assertImplementationBinding({ implementation: context.process.operator, parameters },
        `NLE Operator ${key} edited parameters`);
      if (address.kind === "adjust") {
        const adjustItem = context.item as NleOperatorAdjustItem;
        return planNleProcessParameters(context.project, adjustItem, structuredClone(parameters), local => ({
          kind: "picture-item.replace",
          item: { ...structuredClone(adjustItem), parameters: local },
        }));
      }
      if (address.kind === "track") {
        const audioTrack = context.track as NleAudioTrack | undefined;
        const authoredProcess = (audioTrack?.processes?.find(candidate => candidate.id === address.process) ?? context.process) as NleAudioTrackProcess;
        return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
          kind: "audio-track-process.replace",
          track: address.track,
          process: { ...structuredClone(authoredProcess), parameters: local },
        }));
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
        }));
      }
      if (address.medium === "picture") {
        const pictureItem = context.item as NlePicturePresentItem | undefined;
        const authoredProcess = (pictureItem?.picture.processes?.find(candidate => candidate.id === address.process) ?? context.process) as NlePictureProcess;
        return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
          kind: "picture-process.replace",
          item: address.item,
          process: { ...structuredClone(authoredProcess), parameters: local },
        }));
      }
      const audioItem = context.item as NleAudioItem | undefined;
      const authoredProcess = (audioItem?.processes?.find(candidate => candidate.id === address.process) ?? context.process) as NleAudioItemProcess;
      return planNleProcessParameters(context.project, authoredProcess, structuredClone(parameters), local => ({
        kind: "audio-item-process.replace",
        item: address.item,
        process: { ...structuredClone(authoredProcess), parameters: local },
      }));
    },
  };
  return host;
}
