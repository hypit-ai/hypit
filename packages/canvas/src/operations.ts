import { createHash, randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import {
  InvocationIdentityConflict, InvocationRejected, type CapabilityConstraints, type CapabilityDescriptor, type CapabilityStatus, type ExecutionClient,
  type ExecutionEndpointProjection, type ExecutionQuote, type ExecutionResourceSource, type FieldRestriction, type InvocationAddress, type InvocationRequest, type JsonValue, type Publication, type QuoteInputs,
} from "@hypit/execution";
import { compileCapability, evaluateModelFields, type Capability, type ModelField, type ModelMediaRole } from "@hypit/execution/model";
import { mediaFileExtension } from "@hypit/media";
import { errorCategory, resolveDictionaryMessage, type ProjectHostContext } from "@hypit/project";
import {
  CanvasError, bindingValues, identity, readAddress, readModelId, record, sameAddress, sameMedia, text,
  type CanvasBinding, type CanvasDocument, type CanvasFailureRecord, type CanvasMedia, type CanvasOutputRecord, type CanvasRecipeNode,
  type CanvasValue, type MediaReference,
} from "./document.js";
import { localizeModelFields, type CanvasField } from "./fields.js";
import { requestDependencies, type CanvasService, type CanvasSnapshot } from "./service.js";
import type { CanvasCommand } from "./transaction.js";

type NodeResults = CanvasDocument["results"][string];
type BindingSource = { readonly input: string; readonly index: number; readonly binding: CanvasValue; readonly media?: MediaReference };
type CanvasTarget = { readonly environment: string; readonly endpoint: ExecutionEndpointProjection };
type PrepareOptions = { readonly node: string; readonly environment?: string; readonly endpoint?: string };
export type CanvasQuoteRequest = PrepareOptions;
export type CanvasQuoteIssue = { readonly code: string; readonly message: string; readonly input?: string };
/** A complete, executable quote carries an identifier for revalidation at admission. */
export type CanvasQuoteReceipt = {
  readonly revision: string;
  readonly quoteId?: string;
  readonly quote?: ExecutionQuote;
  readonly needs: readonly CanvasQuoteIssue[];
};
export type CanvasInvokeRequest = PrepareOptions & { readonly expectedQuote?: string; readonly expectedRevision?: string; readonly invocation?: string };
export type CanvasModel = {
  readonly id: string;
  readonly title: string;
  readonly protocol: string;
  readonly status: CapabilityStatus;
  readonly media: CanvasMedia;
  readonly authoring: readonly CanvasField[];
  readonly constraints?: CapabilityConstraints;
  /** Limits the Endpoint a request uses by default states about these fields; empty until an Environment is consulted. */
  readonly restrictions: readonly FieldRestriction[];
};
type RegisteredModel = {
  readonly model: Capability;
  readonly description: CanvasModel;
  readonly messages: CapabilityDescriptor["messages"];
  readonly publicationOutput: string;
};
/** Which Endpoints of one Execution Environment can run each Catalog model, in preference order. */
export type CanvasEnvironmentCatalog = {
  readonly id: string;
  readonly capabilities: readonly { readonly capability: string; readonly defaultEndpoint?: string; readonly endpoints: readonly ExecutionEndpointProjection[] }[];
};

/** Protocols Canvas offers as generative recipe cards (processing/analysis tools like matting & transcription stay outside Canvas). */
const canvasProtocols: ReadonlySet<string> = new Set([
  "image-generation.v1",
  "video-generation.v1",
  "speech-generation.v1",
  "music-generation.v1",
  "sound-effect.v1",
]);

/** Deterministic intra-media palette order so multi-protocol media buckets (like audio) stay cleanly ordered. */
const protocolOrder: Readonly<Record<string, number>> = {
  "image-generation.v1": 0,
  "video-generation.v1": 1,
  "speech-generation.v1": 2,
  "music-generation.v1": 3,
  "sound-effect.v1": 4,
};

function protocolRank(protocol: string): number {
  return Object.hasOwn(protocolOrder, protocol) ? protocolOrder[protocol]! : 99;
}

/** Compile one Catalog descriptor as a Canvas model: it must use a generative protocol and publish one image, video or audio output. */
function canvasModel(descriptor: CapabilityDescriptor): RegisteredModel | undefined {
  if (!canvasProtocols.has(descriptor.protocol)) return undefined;
  const model = compileCapability(descriptor);
  const outputs = Object.entries(model.outputs).filter(([, output]) => output.media !== undefined);
  const media = outputs[0]?.[1].media;
  if (outputs.length !== 1 || media === undefined) return undefined;
  return {
    model, messages: descriptor.messages, publicationOutput: outputs[0]![0],
    description: {
      id: model.id, title: model.title, protocol: descriptor.protocol, status: descriptor.status, media, authoring: model.authoring,
      ...(descriptor.constraints === undefined ? {} : { constraints: descriptor.constraints }),
      restrictions: [],
    },
  };
}

function localMessage(messages: CapabilityDescriptor["messages"], locale: string | undefined, key: string, fallback: string): string {
  return resolveDictionaryMessage(messages, locale, key, fallback);
}

/** The Endpoint a request uses: the chosen one, or the first that does not state it cannot run the model. */
function selectEndpoint(listing: { readonly endpoints: readonly ExecutionEndpointProjection[]; readonly defaultEndpoint?: string } | undefined, chosen?: string) {
  return listing?.endpoints.find(endpoint => endpoint.id === (chosen ?? listing.defaultEndpoint));
}

function restrictionsOf(endpoint: ExecutionEndpointProjection | undefined): readonly FieldRestriction[] {
  return endpoint?.support.status === "available" ? endpoint.support.restrictions : [];
}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
/** Wrap a lower owner's failure for this input: its code, message and category stay, the node and input are added. */
function inputFailure(error: unknown, node: string, input: string): CanvasError {
  const lower = error !== null && typeof error === "object" ? error as { code?: unknown; category?: unknown } : {};
  const code = error instanceof CanvasError ? error.code
    : typeof lower.code === "string" && lower.code.length > 0 ? lower.code : "input-unavailable";
  const category = error instanceof CanvasError ? error.category : errorCategory(lower.category);
  return new CanvasError(code, errorMessage(error), { node, input }, category);
}
function get<T>(map: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return map !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
}

function recipe(document: CanvasDocument, id: string): CanvasRecipeNode {
  const node = document.nodes.find(node => node.id === id);
  if (node === undefined || !("recipe" in node)) throw new CanvasError("missing-recipe", "Recipe " + id + " does not exist.", { node: id });
  return node;
}

function literalInputs(inputs: Readonly<Record<string, CanvasBinding>>): Readonly<Record<string, JsonValue | undefined>> {
  const values: Record<string, JsonValue | undefined> = {};
  for (const [name, binding] of Object.entries(inputs)) {
    if ("value" in binding) values[name] = binding.value;
  }
  return values;
}

function reconcileScalar(field: ModelField, value: JsonValue): JsonValue | undefined {
  if (field.kind === "choice") {
    if (typeof value === "string" && field.choices?.includes(value)) return value;
    if (typeof field.default === "string" && field.choices?.includes(field.default)) return field.default;
    return field.choices?.[0];
  }
  if (field.kind === "number") {
    if (field.numberChoices !== undefined) {
      if (typeof value === "number" && Number.isFinite(value) && field.numberChoices.includes(value)) return value;
      if (typeof field.default === "number" && field.numberChoices.includes(field.default)) return field.default;
      return field.numberChoices[0];
    }
    if (field.range !== undefined) {
      const [min, max] = field.range;
      const whole = field.step === undefined || Number.isInteger(field.step);
      if (typeof value === "number" && Number.isFinite(value) && value >= min && value <= max && (!whole || Number.isInteger(value))) {
        return value;
      }
      if (typeof field.default === "number" && Number.isFinite(field.default) && field.default >= min && field.default <= max) {
        return field.default;
      }
      if (typeof value === "number" && Number.isFinite(value)) {
        const clamped = Math.min(max, Math.max(min, value));
        return whole ? Math.round(clamped) : clamped;
      }
      return undefined;
    }
    return typeof value === "number" && Number.isFinite(value) ? value : field.default;
  }
  if (field.kind === "boolean") return typeof value === "boolean" ? value : field.default;
  return value;
}

function activeModelFields(model: Capability, node: CanvasRecipeNode, restrictions: readonly FieldRestriction[] = []) {
  const raw = literalInputs(node.recipe.inputs);
  if (restrictions.length === 0) return evaluateModelFields(model.authoring, raw, restrictions);
  const controls = controllingFields(model);
  if (controls.size === 0) return evaluateModelFields(model.authoring, raw, restrictions);
  const baseline = evaluateModelFields(model.authoring, {}, restrictions);
  const normalized: Record<string, JsonValue | undefined> = { ...raw };
  for (const name of controls) {
    if (!Object.hasOwn(normalized, name) || normalized[name] === undefined) continue;
    const restricted = baseline.find(field => field.name === name);
    if (restricted !== undefined) normalized[name] = reconcileScalar(restricted, normalized[name]!);
  }
  return evaluateModelFields(model.authoring, normalized, restrictions);
}

function isSuppressedByConstraint(
  constraints: CapabilityConstraints | undefined,
  fieldName: string,
  node: CanvasRecipeNode,
): boolean {
  return (constraints?.requiredUnlessPresent ?? []).some(rule => {
    if (rule.field !== fieldName || !rule.forbidWhenPresent) return false;
    const other = get(node.recipe.inputs, rule.unlessPresent);
    return other !== undefined && bindingValues(other).length > 0;
  });
}

function clampMaxSumEntries(
  constraints: CapabilityConstraints | undefined,
  fields: readonly ModelField[],
  entries: Map<string, JsonValue>,
): void {
  for (const rule of constraints?.maxSum ?? []) {
    let total = 0;
    let adjustable: { readonly field: ModelField; readonly value: number } | undefined;
    for (const name of rule.fields) {
      const value = entries.get(name);
      const field = fields.find(item => item.name === name);
      if (Array.isArray(value)) {
        total += value.length;
      } else if (typeof value === "number" && Number.isFinite(value)) {
        total += value;
        if (field?.kind === "number") adjustable = { field, value };
      } else if (value !== undefined) {
        total += 1;
      } else if (typeof field?.default === "number") {
        total += field.default;
      }
    }
    if (total <= rule.limit || adjustable === undefined) continue;
    const min = adjustable.field.range?.[0] ?? 1;
    const clamped = Math.max(min, adjustable.value - (total - rule.limit));
    entries.set(adjustable.field.name, clamped);
  }
}

function isMediaField(field: ModelField | undefined): boolean {
  return field !== undefined && (field.kind === "resource" || field.kind === "resources");
}

function isMediaBinding(binding: CanvasBinding): boolean {
  return "items" in binding || "media" in binding || "from" in binding;
}

function mediaRolesCompatible(sourceRole?: ModelMediaRole, targetRole?: ModelMediaRole): boolean {
  const from = sourceRole ?? "reference";
  const to = targetRole ?? "reference";
  if (from === to) return true;
  if (from === "mask" || to === "mask") return false;
  return true;
}

function mediaFieldOrder(registered: RegisteredModel | undefined): readonly string[] {
  if (!registered) return [];
  return registered.model.authoring.filter(isMediaField).map(field => field.name);
}

function canvasValueKey(value: CanvasValue): string {
  if ("from" in value) return `from:${value.from.node}/${value.from.output}`;
  if ("media" in value) return `media:${value.media.path}`;
  return `value:${JSON.stringify(value.value)}`;
}

function controllingFields(model: Capability): ReadonlySet<string> {
  const names = new Set<string>();
  for (const field of model.authoring ?? []) {
    if (field.when) names.add(field.when.field);
    for (const override of field.overrides ?? []) names.add(override.when.field);
  }
  return names;
}

async function client(context: ProjectHostContext, environment?: string): Promise<ExecutionClient> {
  if (environment === undefined) {
    const available = await context.refreshExecutionClients();
    if (available.length === 1) return available[0]!.client;
    if (available.length === 0) throw new CanvasError("missing-environment", "No Execution Environment is connected to this Project.");
    throw new CanvasError("missing-environment", "Choose one Execution Environment by id.");
  }
  const found = context.executionClients.find(entry => entry.environment === environment)?.client
    ?? (await context.refreshExecutionClients()).find(entry => entry.environment === environment)?.client;
  if (found === undefined) throw new CanvasError("missing-environment", "Execution Environment " + environment + " is unavailable.");
  return found;
}

function isPending(results: NodeResults | undefined, address: InvocationAddress): boolean {
  return results?.pending?.some(item => sameAddress(item, address)) === true;
}

const quoteDraftRecoverable = new Set(["invalid-request", "missing-result", "upstream-pending", "input-unavailable"]);

function quoteId(quote: ExecutionQuote): string {
  return createHash("sha256").update(JSON.stringify(quote)).digest("hex");
}

function quoted(revision: string, quote: ExecutionQuote, missing: readonly CanvasQuoteIssue[] = []): CanvasQuoteReceipt {
  if (quote.kind === "unavailable") {
    return { revision, quote, needs: [...missing, { code: "quote-unavailable", message: quote.reason }] };
  }
  return { revision, quote, needs: missing, ...(missing.length ? {} : { quoteId: quoteId(quote) }) };
}

/** A draft estimate stands only when no field it depends on was synthesized for the draft. */
function sanitizeDraftQuote(quote: ExecutionQuote, synthesized: ReadonlySet<string>): ExecutionQuote {
  if (quote.kind === "unavailable" && quote.reference?.kind === "estimate") {
    const { reference, ...unavailable } = quote;
    const depends = reference.depends.filter(field => synthesized.has(field));
    if (!depends.length) return quote;
    if (!reference.rates.length) return unavailable;
    const { rates, notes, provider, origin, scope, updatedAt, freshness, fetchedAt } = reference;
    return { ...unavailable, reference: { kind: "rates", rates, notes, provider, origin, scope, updatedAt, freshness, fetchedAt, depends } };
  }
  if (quote.kind !== "estimate") return quote;
  const depends = quote.depends.filter(field => synthesized.has(field));
  if (depends.length === 0) return quote;
  return { kind: "rates", environment: quote.environment, capability: quote.capability, endpoint: quote.endpoint,
    billing: quote.billing, binding: quote.binding,
    rates: quote.rates, depends, notes: quote.notes };
}

/** Malformed quote requests stay errors; every other Canvas diagnosis becomes part of the receipt. */
const callerErrors: ReadonlySet<string> = new Set(["invalid-value", "missing-recipe"]);

export class CanvasOperations {
  readonly #context: ProjectHostContext;
  #models: ReadonlyMap<string, RegisteredModel> = new Map();
  #environments: readonly CanvasEnvironmentCatalog[] = [];
  #issues: readonly string[] = [];
  #loading: Promise<void> | undefined;
  #loaded = false;
  readonly #admitting = new Set<string>();
  readonly #ended = new Set<string>();
  readonly #reconciling = new Map<string, Promise<"settled" | "retry">>();

  constructor(context: ProjectHostContext) {
    this.#context = context;
  }

  /**
   * Read the models every connected Execution Environment's Catalog describes, and the Endpoints that run them.
   * An Environment that fails to list its Catalog keeps the entries it listed last.
   */
  async #refresh(): Promise<void> {
    this.#loading ??= (async () => {
      const clients = await this.#context.refreshExecutionClients();
      const listed = await Promise.allSettled(clients.map(async ({ client }) => ({ id: client.environment, capabilities: await client.capabilities() })));
      const previous = this.#environments;
      const models = new Map<string, RegisteredModel>();
      const environments: CanvasEnvironmentCatalog[] = [];
      const issues: string[] = [];
      for (const [index, result] of listed.entries()) {
        const id = clients[index]!.environment;
        if (result.status === "rejected") {
          issues.push(`Execution Environment ${id} did not list its Catalog: ${errorMessage(result.reason)}`);
          const kept = previous.find(item => item.id === id);
          if (kept === undefined) continue;
          environments.push(kept);
          for (const { capability } of kept.capabilities) {
            const registered = this.#models.get(capability);
            if (registered !== undefined && !models.has(capability)) models.set(capability, registered);
          }
          continue;
        }
        environments.push({ id: result.value.id, capabilities: result.value.capabilities
          .map(({ descriptor, ...listing }) => ({ capability: descriptor.id, ...listing })) });
        for (const { descriptor } of result.value.capabilities) {
          if (models.has(descriptor.id)) continue;
          try {
            const registered = canvasModel(descriptor);
            if (registered !== undefined) models.set(descriptor.id, registered);
          } catch (error) {
            issues.push(`${descriptor.id}: ${errorMessage(error)}`);
          }
        }
      }
      this.#models = models;
      this.#environments = environments;
      this.#issues = issues;
      this.#loaded = true;
    })().finally(() => { this.#loading = undefined; });
    await this.#loading;
  }

  /** Load the registry once, and read it again when a referenced model is missing from it. */
  async #ready(models: Iterable<string> = []): Promise<void> {
    if (!this.#loaded) return await this.#refresh();
    for (const model of models) if (!this.#models.has(model)) return await this.#refresh();
  }

  #model(node: CanvasRecipeNode): RegisteredModel {
    const registered = this.#models.get(node.recipe.model);
    if (registered === undefined) {
      throw new CanvasError("missing-model", `Recipe ${node.id} needs model ${node.recipe.model}, which no connected Execution Environment describes.`, { node: node.id });
    }
    if (node.media !== registered.description.media) {
      throw new CanvasError("incompatible-model", `Model ${registered.model.id} does not generate ${node.media}.`, { node: node.id });
    }
    return registered;
  }

  /** The palette offers active models that some connected Endpoint can run or has not ruled out. */
  #offered(model: CanvasModel): boolean {
    return model.status === "active" && this.#target(model.id) !== undefined;
  }

  #palette(): readonly CanvasModel[] {
    return [...this.#models.values()]
      .map(item => item.description)
      .filter(item => this.#offered(item))
      .sort((first, second) => protocolRank(first.protocol) - protocolRank(second.protocol));
  }

  #localizeModel(registered: RegisteredModel, locale?: string): CanvasModel {
    const { description, messages } = registered;
    const message = (key: string, fallback = "") => localMessage(messages, locale, key, fallback);
    return {
      ...description,
      title: message("title", description.title),
      authoring: localizeModelFields(description.authoring, description.media, message, locale, description.protocol),
    };
  }

  /** The Endpoints an Environment's Catalog lists for the model. */
  #listing(model: string, environment: string): readonly ExecutionEndpointProjection[] {
    return this.#environments.find(item => item.id === environment)?.capabilities
      .find(entry => entry.capability === model)?.endpoints ?? [];
  }

  /** Execution publishes the deployment default. Explicit callers may name a specific target. */
  #target(model: string, chosen: Pick<PrepareOptions, "environment" | "endpoint"> = {}): CanvasTarget | undefined {
    for (const environment of this.#environments) {
      if (chosen.environment !== undefined && environment.id !== chosen.environment) continue;
      const listing = environment.capabilities.find(entry => entry.capability === model);
      const endpoint = selectEndpoint(listing, chosen.endpoint);
      if (endpoint) return { environment: environment.id, endpoint };
    }
    return undefined;
  }

  async catalog(locale?: string) {
    await this.#refresh();
    // Each model carries the restrictions of its first runnable Endpoint; a node observation narrows them to its own target.
    const models = [...this.#models.values()]
      .map(item => ({
        ...this.#localizeModel(item, locale),
        restrictions: restrictionsOf(this.#target(item.model.id)?.endpoint),
      }))
      .sort((first, second) => protocolRank(first.protocol) - protocolRank(second.protocol));
    return {
      palette: models.filter(item => this.#offered(item)), models,
      environments: this.#environments, issues: this.#issues,
    };
  }

  /** Observe one node with the fields its model accepts through the Environment and Endpoint its request would use. */
  async observeNode(document: CanvasDocument, id: string, options: { readonly locale?: string; readonly environment?: string; readonly endpoint?: string } = {}) {
    const node = document.nodes.find(node => node.id === id);
    if (node === undefined) throw new CanvasError("missing-node", "Node " + id + " does not exist.", { node: id });
    if (!("recipe" in node)) return { node, outputs: ["media"], issues: [] };
    await this.#refresh();
    const registered = this.#models.get(node.recipe.model);
    if (registered === undefined) {
      return { node, outputs: [node.media], issues: [`Recipe ${id} needs model ${node.recipe.model}, which no connected Execution Environment describes.`] };
    }
    this.#model(node);
    const target = this.#target(node.recipe.model, options);
    const endpoint = target?.endpoint;
    const localized = { ...this.#localizeModel(registered, options.locale), restrictions: restrictionsOf(endpoint) };
    const fields = evaluateModelFields(localized.authoring, literalInputs(node.recipe.inputs), localized.restrictions);
    const issues: string[] = [];
    if (endpoint === undefined || endpoint.support.status === "unavailable") {
      const listed = target !== undefined ? [target.endpoint] : this.#environments
        .filter(item => options.environment === undefined || item.id === options.environment)
        .flatMap(item => this.#listing(node.recipe.model, item.id));
      const reasons = [...new Set(listed.flatMap(item => item.support.status === "unavailable" ? [item.support.reason] : []))];
      issues.push(reasons.length === 0 ? `No connected Execution Environment runs ${localized.title}.` : reasons.join(" "));
    }
    for (const field of fields) {
      if (field.disabled) continue;
      const input = get(node.recipe.inputs, field.name);
      if (field.required && field.default === undefined && (input === undefined || bindingValues(input).length === 0)) {
        issues.push(`Missing input ${field.name}.`);
      }
    }
    return { node, model: localized, fields, outputs: [node.media], issues, current: get(document.results, id)?.current,
      ...(target === undefined ? {} : { target: { environment: target.environment, endpoint: target.endpoint.id } }) };
  }

  async connectionModels(document: CanvasDocument, nodeId: string, side: unknown) {
    if (side !== "source" && side !== "target") throw new CanvasError("invalid-value", "Choose a connector side.");
    const anchor = document.nodes.find(node => node.id === nodeId);
    if (!anchor) throw new CanvasError("missing-node", `Node ${nodeId} does not exist.`, { node: nodeId });
    await this.#ready("recipe" in anchor ? [anchor.recipe.model] : []);
    const palette = this.#palette();
    const inputAccepts = (field: ModelField, media: string) =>
      (field.kind === "resource" || field.kind === "resources") && (field.media === undefined || field.media === media);
    if (side === "target") {
      if (!("recipe" in anchor)) return [];
      const { model } = this.#model(anchor);
      const fields = activeModelFields(model, anchor);
      return palette.flatMap(item => {
        const connections = fields.filter(field => {
          const binding = get(anchor.recipe.inputs, field.name);
          return inputAccepts(field, item.media) && (field.kind !== "resources" || field.maxItems === undefined ||
            binding === undefined || bindingValues(binding).length < field.maxItems);
        }).map(field => ({ input: field.name, output: item.media }));
        return connections.length ? [{ model: item.id, connections }] : [];
      });
    }
    const media = "recipe" in anchor ? anchor.media : (await this.#context.assets.resolveMedia(anchor.media)).resource.mediaType.split("/")[0]!;
    const output = "recipe" in anchor ? anchor.media : "media";
    return palette.flatMap(item => {
      const modeField = item.authoring.find(field => field.name === "mode" && field.kind === "choice");
      const variants: readonly (readonly [string | undefined, readonly ModelField[]])[] = modeField?.choices?.length
        ? modeField.choices.map(mode => [mode, evaluateModelFields(item.authoring, { mode })] as const)
        : [[undefined, evaluateModelFields(item.authoring, {})] as const];
      const connections = variants.flatMap(([mode, fields]) => fields.filter(field => inputAccepts(field, media))
        .map(field => ({ input: field.name, output, ...(mode === undefined ? {} : { mode }) })));
      return connections.length ? [{ model: item.id, connections }] : [];
    });
  }

  #bindingIssue(document: CanvasDocument, field: ModelField, binding: CanvasBinding): string | undefined {
    if (("items" in binding) !== (field.kind === "resources")) return `Input ${field.name} has the wrong binding shape.`;
    const values = bindingValues(binding);
    if (field.maxItems !== undefined && values.length > field.maxItems) return `Input ${field.name} has too many references.`;
    const media = field.kind === "resource" || field.kind === "resources";
    for (const value of values) {
      if ("value" in value) {
        const valid = field.kind === "choice" ? field.choices?.includes(String(value.value)) && typeof value.value === "string"
          : field.kind === "color" ? typeof value.value === "string"
          : typeof value.value === (field.kind === "text" ? "string" : field.kind);
        if (!valid || field.numberChoices !== undefined && typeof value.value === "number" && !field.numberChoices.includes(value.value)) {
          return `Input ${field.name} has an invalid literal.`;
        }
        if (field.range && typeof value.value === "number") {
          const [min, max] = field.range;
          if (!Number.isFinite(value.value) || value.value < min || value.value > max
            || (field.step === 1 && !Number.isInteger(value.value))) {
            return `Input ${field.name} requires a number from ${min} to ${max}.`;
          }
        }
        continue;
      }
      if (!media) return `Input ${field.name} takes a value.`;
      if ("from" in value) {
        const source = document.nodes.find(candidate => candidate.id === value.from.node);
        if (!source) return `Source node ${value.from.node} does not exist.`;
        if ("recipe" in source) {
          if (value.from.output !== source.media) return `Source does not expose output ${value.from.output}.`;
          if (field.media !== undefined && source.media !== field.media) return `Source output does not supply ${field.media} media.`;
        } else if (value.from.output !== "media") return "Link requires the Project Media output.";
      }
    }
  }

  #adaptRecipe(
    document: CanvasDocument, node: CanvasRecipeNode, previous: CanvasRecipeNode,
    explicit: ReadonlySet<string>, restrictions: readonly FieldRestriction[] = [],
  ) {
    const targetReg = this.#model(node);
    const { model } = targetReg;
    const priorReg = this.#models.get(previous.recipe.model);
    const prior = priorReg?.model;
    const switched = model.id !== prior?.id;
    if (switched && priorReg !== undefined && priorReg.description.protocol !== targetReg.description.protocol) {
      throw new CanvasError(
        "incompatible-model",
        `Cannot switch ${priorReg.description.protocol} node to ${targetReg.description.protocol} model ${targetReg.model.id}.`,
        { node: node.id },
      );
    }
    const baseInputs = new Map(Object.entries(node.recipe.inputs));
    const droppedControls = new Set<string>();

    for (const control of controllingFields(model)) {
      const binding = baseInputs.get(control);
      const targetControl = model.authoring?.find(field => field.name === control);
      if (switched && binding && !explicit.has(control) && (!targetControl || this.#bindingIssue(document, targetControl, binding))) {
        baseInputs.delete(control);
        droppedControls.add(control);
      }
    }

    const priorFields = prior ? activeModelFields(prior, previous) : [];
    const priorByName = new Map(priorFields.map(field => [field.name, field]));
    const sourceOrder = mediaFieldOrder(priorReg);
    const targetOrder = mediaFieldOrder(targetReg);

    const evaluateWith = (candidateInputs: Map<string, CanvasBinding>) => {
      const candidate = { ...node, recipe: { ...node.recipe, inputs: Object.fromEntries(candidateInputs) } };
      const fields = activeModelFields(model, candidate, restrictions);
      const targetByName = new Map(fields.map(field => [field.name, field]));
      const next = new Map<string, CanvasBinding>();
      const dropped = new Set<string>(droppedControls);
      let carriedMediaCount = 0;

      // 1. Preserve explicitly written inputs from the current transaction.
      for (const name of explicit) {
        const binding = candidateInputs.get(name);
        if (binding !== undefined) next.set(name, binding);
      }

      // 2. Preserve compatible non-media (literal) bindings by exact field name.
      for (const [name, binding] of candidateInputs) {
        if (explicit.has(name) || isMediaBinding(binding)) continue;
        const targetField = targetByName.get(name);
        const priorField = priorByName.get(name) ?? prior?.authoring?.find(item => item.name === name);
        if (targetField === undefined || isMediaField(targetField)
          || this.#bindingIssue(document, targetField, binding) !== undefined
          || (switched && priorField !== undefined && priorField.kind !== targetField.kind)) {
          dropped.add(name);
          continue;
        }
        next.set(name, binding);
      }

      // 3. Gather all non-explicit source media inputs in source authoring order.
      const mediaNames = [
        ...sourceOrder.filter(name => !explicit.has(name) && candidateInputs.has(name) && isMediaBinding(candidateInputs.get(name)!)),
        ...[...candidateInputs.keys()].filter(name => !explicit.has(name) && !sourceOrder.includes(name) && isMediaBinding(candidateInputs.get(name)!)),
      ];

      type PoolItem = {
        readonly sourceField: string;
        readonly media: CanvasMedia | undefined;
        readonly role: ModelMediaRole;
        readonly value: CanvasValue;
        consumed: boolean;
      };
      const pool: PoolItem[] = [];

      const inferMedia = (value: CanvasValue, declared?: CanvasMedia): CanvasMedia | undefined => {
        if (declared !== undefined) return declared;
        if ("from" in value) {
          const sourceNode = document.nodes.find(item => item.id === value.from.node);
          if (sourceNode && "recipe" in sourceNode) return sourceNode.media;
        }
        return undefined;
      };

      // 3a. Exact-name + compatible role/media/shape pass (respecting target maxItems).
      for (const name of mediaNames) {
        const binding = candidateInputs.get(name)!;
        const priorField = priorByName.get(name) ?? prior?.authoring?.find(item => item.name === name);
        const sourceRole: ModelMediaRole = priorField?.role ?? "reference";
        const targetField = targetByName.get(name);
        const values = bindingValues(binding);

        if (targetField !== undefined && isMediaField(targetField) && !next.has(name)
          && (priorField?.media === undefined || targetField.media === undefined || priorField.media === targetField.media)
          && mediaRolesCompatible(sourceRole, targetField.role)
          && ((targetField.kind === "resources") === ("items" in binding))) {
          if (targetField.kind === "resource") {
            const single = values[0];
            if (single !== undefined && this.#bindingIssue(document, targetField, single) === undefined) {
              next.set(name, single);
              carriedMediaCount += 1;
              continue;
            }
          } else {
            const limit = targetField.maxItems ?? Infinity;
            const kept: CanvasValue[] = [];
            for (const item of values) {
              if (kept.length < limit && this.#bindingIssue(document, targetField, { items: [item] }) === undefined) {
                kept.push(item);
              } else {
                pool.push({ sourceField: name, media: inferMedia(item, priorField?.media), role: sourceRole, value: item, consumed: false });
              }
            }
            if (kept.length > 0) {
              next.set(name, { items: kept });
              carriedMediaCount += kept.length;
            }
            continue;
          }
        }

        for (const item of values) {
          pool.push({ sourceField: name, media: inferMedia(item, priorField?.media), role: sourceRole, value: item, consumed: false });
        }
      }

      // 3b. Role-aware cross-slot carryover in target authoring order (single <-> list, frames <-> references, etc.).
      const targetMediaOrder = [
        ...targetOrder.filter(name => targetByName.has(name)),
        ...fields.filter(field => isMediaField(field) && !targetOrder.includes(field.name)).map(field => field.name),
      ];
      for (const name of targetMediaOrder) {
        if (explicit.has(name)) continue;
        const targetField = targetByName.get(name);
        if (!targetField || !isMediaField(targetField)) continue;

        if (targetField.kind === "resource") {
          if (next.has(name)) continue;
          const match = pool.find(item => !item.consumed
            && (targetField.media === undefined || item.media === undefined || item.media === targetField.media)
            && mediaRolesCompatible(item.role, targetField.role)
            && this.#bindingIssue(document, targetField, item.value) === undefined);
          if (match) {
            match.consumed = true;
            next.set(name, match.value);
            carriedMediaCount += 1;
          }
        } else {
          const prevBinding = next.get(name);
          const existing = prevBinding !== undefined ? [...bindingValues(prevBinding)] : [];
          const seenKeys = new Set(existing.map(canvasValueKey));
          const limit = targetField.maxItems ?? Infinity;
          let added = 0;
          for (const item of pool) {
            if (existing.length >= limit) break;
            if (item.consumed) continue;
            if (targetField.media !== undefined && item.media !== undefined && item.media !== targetField.media) continue;
            if (!mediaRolesCompatible(item.role, targetField.role)) continue;
            if (this.#bindingIssue(document, targetField, { items: [item.value] }) !== undefined) continue;
            item.consumed = true;
            const key = canvasValueKey(item.value);
            if (!seenKeys.has(key)) {
              seenKeys.add(key);
              existing.push(item.value);
              added += 1;
            }
          }
          if (added > 0) {
            next.set(name, { items: existing });
            carriedMediaCount += added;
          }
        }
      }

      for (const item of pool) {
        if (!item.consumed) dropped.add(item.sourceField);
      }
      for (const name of next.keys()) {
        if (!pool.some(item => !item.consumed && item.sourceField === name)) dropped.delete(name);
      }

      return { next, dropped: [...dropped], carriedMediaCount };
    };

    let best = evaluateWith(baseInputs);

    // 4. When switching models with existing media bindings, try the target's controlling choices and keep the one that preserves more wires.
    const hasUnexplicitMedia = [...baseInputs.entries()].some(([name, binding]) => !explicit.has(name) && isMediaBinding(binding));
    const hasExplicitControl = [...controllingFields(model)].some(name => explicit.has(name));
    if (switched && hasUnexplicitMedia && !hasExplicitControl) {
      const variants: Readonly<Record<string, JsonValue>>[] = [];
      for (const controlName of controllingFields(model)) {
        const controlField = model.authoring?.find(field => field.name === controlName);
        if (controlField?.kind === "choice" && controlField.choices) {
          for (const choice of controlField.choices) variants.push({ [controlName]: choice });
        }
      }
      const tried = new Set<string>();
      for (const activation of variants) {
        const key = JSON.stringify(activation);
        if (tried.has(key)) continue;
        tried.add(key);
        const trialInputs = new Map(baseInputs);
        let valid = true;
        for (const [k, v] of Object.entries(activation)) {
          const controlField = model.authoring?.find(field => field.name === k);
          if (!controlField || this.#bindingIssue(document, controlField, { value: v }) !== undefined) {
            valid = false;
            break;
          }
          trialInputs.set(k, { value: v });
        }
        if (!valid) continue;
        const result = evaluateWith(trialInputs);
        if (result.carriedMediaCount > best.carriedMediaCount) {
          best = result;
        }
      }
    }

    return { recipe: { ...node.recipe, inputs: Object.fromEntries(best.next) }, dropped: best.dropped };
  }

  async previewModel(document: CanvasDocument, nodeId: string, value: unknown) {
    const node = recipe(document, nodeId);
    const model = readModelId(value);
    await this.#ready([node.recipe.model, model]);
    return this.#adaptRecipe(document, { ...node, recipe: { ...node.recipe, model } }, node, new Set()).dropped;
  }

  /** Reject what Canvas itself can judge. Media, Environment and run facts are reported by observation, quote and prepare. */
  async validate(before: CanvasDocument, after: CanvasDocument, commands: readonly CanvasCommand[]): Promise<CanvasDocument> {
    const previousNodes = new Map(before.nodes.map(node => [node.id, node]));
    const changed = after.nodes.filter((node): node is CanvasRecipeNode => {
      const previous = previousNodes.get(node.id);
      return "recipe" in node && JSON.stringify(previous && "recipe" in previous ? previous.recipe : undefined) !== JSON.stringify(node.recipe);
    });
    const changedModels = changed.flatMap(node => {
      const previous = previousNodes.get(node.id);
      return previous && "recipe" in previous && previous.recipe.model !== node.recipe.model
        ? [previous.recipe.model, node.recipe.model]
        : [node.recipe.model];
    });
    await this.#ready(changedModels);
    const edited = new Set<string>();
    const explicit = new Map<string, Set<string>>();
    for (const command of commands) {
      if (command.kind === "node.set-model") edited.add(command.node);
      if (command.kind !== "input.set" && command.kind !== "input.clear") continue;
      const names = explicit.get(command.node) ?? new Set();
      names.add(command.input);
      explicit.set(command.node, names);
      const target = after.nodes.find(node => node.id === command.node);
      const registered = target && "recipe" in target ? this.#models.get(target.recipe.model) : undefined;
      if (registered && controllingFields(registered.model).has(command.input)) edited.add(command.node);
    }
    const nodes = after.nodes.map(node => {
      const previous = previousNodes.get(node.id);
      if (!("recipe" in node) || !previous || !("recipe" in previous) || !this.#models.has(node.recipe.model)) return node;
      const nodeExplicit = explicit.get(node.id) ?? new Set<string>();
      const restrictions = restrictionsOf(this.#target(node.recipe.model)?.endpoint);
      let needsAdapt = edited.has(node.id);
      if (!needsAdapt && changed.some(item => item.id === node.id)) {
        const { model } = this.#model(node);
        const fields = activeModelFields(model, node, restrictions);
        needsAdapt = Object.entries(node.recipe.inputs).some(([name, binding]) => {
          if (nodeExplicit.has(name) || isMediaBinding(binding)) return false;
          const field = fields.find(item => item.name === name);
          return field === undefined || this.#bindingIssue(after, field, binding) !== undefined;
        });
      }
      if (!needsAdapt) return node;
      return { ...node, recipe: this.#adaptRecipe(after, node, previous, nodeExplicit, restrictions).recipe };
    });
    after = { ...after, nodes };
    for (const node of nodes) {
      if (!("recipe" in node) || !changed.some(item => item.id === node.id)) continue;
      const previous = previousNodes.get(node.id);
      const prior = previous && "recipe" in previous ? previous : undefined;
      if (previous && previous.media !== node.media) {
        throw new CanvasError("incompatible-model", "A recipe node keeps its media type.", { node: node.id });
      }
      // An unknown description keeps the card's inputs as written; choosing a model needs its description.
      if (!this.#models.has(node.recipe.model) && prior?.recipe.model === node.recipe.model) continue;
      const registered = this.#model(node);
      if (prior && prior.recipe.model !== node.recipe.model) {
        const priorRegistered = this.#models.get(prior.recipe.model);
        if (priorRegistered !== undefined && priorRegistered.description.protocol !== registered.description.protocol) {
          throw new CanvasError(
            "incompatible-model",
            `Cannot switch ${priorRegistered.description.protocol} node to ${registered.description.protocol} model ${registered.model.id}.`,
            { node: node.id },
          );
        }
      }
      const { model } = registered;
      const fields = activeModelFields(model, node);
      for (const [name, binding] of Object.entries(node.recipe.inputs)) {
        const field = fields.find(item => item.name === name);
        if (field === undefined) throw new CanvasError("invalid-input", `Model has no active input ${name}.`, { node: node.id, input: name });
        const issue = this.#bindingIssue(after, field, binding);
        if (issue !== undefined) throw new CanvasError("invalid-binding", issue, { node: node.id, input: name });
      }
    }
    const selectCommands = commands.filter((cmd): cmd is Extract<CanvasCommand, { readonly kind: "result.select" }> => cmd.kind === "result.select");
    if (selectCommands.length > 0) {
      let catalog = await this.#context.assets.observe();
      let refreshed = false;
      for (const cmd of selectCommands) {
        const targetNode = after.nodes.find(item => item.id === cmd.node);
        if (!targetNode || !("recipe" in targetNode)) continue;
        let entry = catalog.entries.find(item => item.reference.path === cmd.media.path);
        if ((entry === undefined || entry.state !== "available") && !refreshed) {
          catalog = await this.#context.assets.refresh();
          refreshed = true;
          entry = catalog.entries.find(item => item.reference.path === cmd.media.path);
        }
        if (entry === undefined || entry.state !== "available") {
          throw new CanvasError("missing-media", `Project Media ${cmd.media.path} is unavailable.`, { node: cmd.node });
        }
        if (entry.family !== targetNode.media) {
          throw new CanvasError(
            "incompatible-media",
            `Media ${cmd.media.path} (${entry.kind}) does not match ${targetNode.media} recipe node.`,
            { node: cmd.node },
          );
        }
      }
    }
    return after;
  }

  async openMedia(reference: MediaReference) {
    const { resource, interpretation } = await this.#context.assets.resolveMedia(reference);
    const duration = interpretation.domain?.duration;
    const durationSeconds = duration === undefined ? undefined
      : Number(duration.ticks) * duration.timeBase.numerator / duration.timeBase.denominator;
    return { mediaType: resource.mediaType,
      ...(durationSeconds === undefined || durationSeconds <= 0 || !Number.isFinite(durationSeconds) ? {} : { durationSeconds }), ...(resource.size === undefined ? {} : { size: resource.size }),
      bytes: (async function* () { yield* createReadStream(resource.address); })() } satisfies ExecutionResourceSource & { durationSeconds?: number };
  }

  /** The Endpoint of this Environment a request for the model uses, as the Environment currently states it. */
  async #runnable(execution: ExecutionClient, model: Capability, chosen?: string): Promise<ExecutionEndpointProjection | undefined> {
    const listed = (await execution.capabilities()).find(entry => entry.descriptor.id === model.id);
    return selectEndpoint(listed, chosen);
  }

  async #prepare(snapshot: CanvasSnapshot, options: PrepareOptions, execution: ExecutionClient) {
    const node = recipe(snapshot.document, options.node);
    const { model } = this.#model(node);
    const endpoint = await this.#runnable(execution, model, options.endpoint);
    if (endpoint === undefined || endpoint.support.status === "unavailable") {
      const reason = endpoint?.support.status === "unavailable" ? ` ${endpoint.support.reason}` : "";
      throw new CanvasError("unavailable-capability", `Environment ${execution.environment} cannot run ${model.id} with this Endpoint.${reason}`, { node: node.id });
    }
    const inputs = new Map<string, ExecutionResourceSource & { durationSeconds?: number }>();
    const sources: BindingSource[] = [];
    function stage(resource: ExecutionResourceSource & { durationSeconds?: number }, field: ModelField): JsonValue {
      if (field.media !== undefined && !resource.mediaType.startsWith(field.media + "/")) {
        throw new CanvasError("input-unavailable", `Input ${field.name} requires ${field.media} media.`);
      }
      const key = "input-" + (inputs.size + 1);
      inputs.set(key, resource);
      return { resource: key };
    }
    const fields = activeModelFields(model, node, restrictionsOf(endpoint));
    const entries = new Map<string, JsonValue>();
    for (const field of fields) {
      if (field.disabled || isSuppressedByConstraint(model.descriptor.constraints, field.name, node)) continue;
      const name = field.name;
      const binding = get(node.recipe.inputs, name);
      if (binding === undefined) {
        if (field.default !== undefined) entries.set(name, field.default);
        else if (field.kind === "choice" && field.choices?.[0] !== undefined) entries.set(name, field.choices[0]);
        continue;
      }
      const values: JsonValue[] = [];
      for (const [index, value] of bindingValues(binding).entries()) {
        const source = { input: name, index, binding: value };
        try {
          if ("value" in value) {
            const resolved = reconcileScalar(field, value.value);
            if (resolved !== undefined) values.push(resolved);
          } else if ("media" in value) values.push(stage(await this.openMedia(value.media), field));
          else {
            const upstream = snapshot.document.nodes.find(candidate => candidate.id === value.from.node)!;
            if (!("recipe" in upstream)) values.push(stage(await this.openMedia(upstream.media), field));
            else {
              const selected = get(snapshot.document.results, upstream.id)?.current;
              if (selected?.kind === "invocation") {
                throw new CanvasError("upstream-pending", `Upstream ${upstream.name ?? upstream.id} has no selected file for its current run.`);
              }
              if (selected === undefined) throw new CanvasError("missing-result", `Select a result on ${upstream.name ?? upstream.id} before using ${name}.`);
              values.push(stage(await this.openMedia(selected.media), field));
              sources.push({ ...source, media: selected.media });
              continue;
            }
          }
          sources.push(source);
        } catch (error) {
          throw inputFailure(error, node.id, name);
        }
      }
      if ("items" in binding) entries.set(name, values);
      else if (values.length > 0) entries.set(name, values[0]!);
    }
    clampMaxSumEntries(model.descriptor.constraints, fields, entries);
    const metadata: QuoteInputs = Object.fromEntries([...inputs].map(([key, { mediaType, size, durationSeconds }]) =>
      [key, { mediaType, ...(size === undefined ? {} : { size }), ...(durationSeconds === undefined ? {} : { durationSeconds }) }]));
    let input: JsonValue;
    try {
      input = model.readRequest(Object.fromEntries(entries));
      model.checkInputs(input, metadata);
    } catch (error) { throw new CanvasError("invalid-request", errorMessage(error), { node: node.id }); }
    const request: InvocationRequest = { capability: model.id, input, endpoint: endpoint.id };
    return { execution, request, inputs: Object.fromEntries(inputs), metadata, sources };
  }

  async #prepareQuoteDraft(
    snapshot: CanvasSnapshot, options: PrepareOptions, execution: ExecutionClient, original: CanvasError,
  ): Promise<{ readonly request: InvocationRequest; readonly metadata: QuoteInputs; readonly missing: readonly CanvasQuoteIssue[]; readonly synthesized: ReadonlySet<string> } | undefined> {
    const node = recipe(snapshot.document, options.node);
    const { model } = this.#model(node);
    const endpoint = await this.#runnable(execution, model, options.endpoint);
    if (endpoint === undefined || endpoint.support.status === "unavailable") return undefined;

    const metadata: Record<string, { readonly mediaType: string; readonly size?: number; readonly durationSeconds?: number }> = {};
    const missing: CanvasQuoteIssue[] = [];
    const synthesized = new Set<string>();
    let draftIndex = 0;

    const placeholderMediaType = (media?: CanvasMedia) =>
      media === "video" ? "video/mp4" : media === "audio" ? "audio/mpeg" : "image/png";

    const stageReal = (resource: ExecutionResourceSource & { durationSeconds?: number }): JsonValue => {
      draftIndex += 1;
      const key = "input-" + draftIndex;
      metadata[key] = {
        mediaType: resource.mediaType,
        ...(resource.size === undefined ? {} : { size: resource.size }),
        ...(resource.durationSeconds === undefined ? {} : { durationSeconds: resource.durationSeconds }),
      };
      return { resource: key };
    };

    const stageDraft = (media?: CanvasMedia): JsonValue => {
      draftIndex += 1;
      const key = "draft-" + draftIndex;
      metadata[key] = { mediaType: placeholderMediaType(media) };
      return { resource: key };
    };

    const fields = activeModelFields(model, node, restrictionsOf(endpoint));

    const entries = new Map<string, JsonValue>();
    const missingFieldNames = new Set<string>();
    const recordMissing = (issue: CanvasQuoteIssue) => {
      if (issue.input !== undefined && missingFieldNames.has(issue.input)) return;
      if (issue.input !== undefined) missingFieldNames.add(issue.input);
      missing.push(issue);
    };

    for (const field of fields) {
      if (field.disabled || isSuppressedByConstraint(model.descriptor.constraints, field.name, node)) continue;
      const name = field.name;
      const binding = get(node.recipe.inputs, name);
      if (binding === undefined) {
        if (field.default !== undefined) {
          entries.set(name, field.default);
        } else if (field.kind === "choice" && field.choices?.[0] !== undefined) {
          entries.set(name, field.choices[0]);
        } else if (field.required) {
          recordMissing({ code: "missing-input", message: `${name} is required.`, input: name });
          synthesized.add(name);
          if (field.kind === "text") entries.set(name, "x");
          else if (field.kind === "resource") entries.set(name, stageDraft(field.media));
          else if (field.kind === "resources") entries.set(name, [stageDraft(field.media)]);
          else if (field.kind === "number" && field.numberChoices?.[0] !== undefined) entries.set(name, field.numberChoices[0]);
          else if (field.kind === "number" && field.range !== undefined) entries.set(name, field.range[0]);
          else if (field.kind === "boolean") entries.set(name, false);
        }
        continue;
      }

      const values: JsonValue[] = [];
      for (const value of bindingValues(binding)) {
        try {
          if ("value" in value) {
            if (field.kind === "text" && typeof value.value === "string" && value.value.trim().length === 0 && field.required) {
              recordMissing({ code: "missing-input", message: `${name} is required.`, input: name });
              synthesized.add(name);
              values.push("x");
            } else {
              const resolved = reconcileScalar(field, value.value);
              if (resolved !== undefined) values.push(resolved);
            }
          } else if ("media" in value) {
            values.push(stageReal(await this.openMedia(value.media)));
          } else {
            const upstream = snapshot.document.nodes.find(candidate => candidate.id === value.from.node)!;
            if (!("recipe" in upstream)) {
              values.push(stageReal(await this.openMedia(upstream.media)));
            } else {
              const selected = get(snapshot.document.results, upstream.id)?.current;
              if (selected?.kind === "invocation") {
                recordMissing({ code: "upstream-pending", message: `Upstream ${upstream.name ?? upstream.id} has no selected file for its current run.`, input: name });
                synthesized.add(name);
                values.push(stageDraft(field.media ?? upstream.media));
              } else if (selected === undefined) {
                recordMissing({ code: "missing-result", message: `Select a result on ${upstream.name ?? upstream.id} before using ${name}.`, input: name });
                synthesized.add(name);
                values.push(stageDraft(field.media ?? upstream.media));
              } else {
                values.push(stageReal(await this.openMedia(selected.media)));
              }
            }
          }
        } catch (error) {
          const failure = inputFailure(error, node.id, name);
          recordMissing({ code: failure.code, message: failure.message, input: name });
          synthesized.add(name);
          values.push(stageDraft(field.media));
        }
      }
      if ("items" in binding && values.length === 0 && field.required) {
        recordMissing({ code: "missing-input", message: `${name} is required.`, input: name });
        synthesized.add(name);
        values.push(stageDraft(field.media));
      }
      if ("items" in binding) entries.set(name, values);
      else if (values.length > 0) entries.set(name, values[0]!);
    }
    clampMaxSumEntries(model.descriptor.constraints, fields, entries);

    const tryValidate = (): JsonValue | undefined => {
      try {
        const parsed = model.readRequest(Object.fromEntries(entries));
        model.checkInputs(parsed, metadata);
        return parsed;
      } catch {
        return undefined;
      }
    };

    let input = tryValidate();
    if (input === undefined) {
      // Fill conditionally-required fields (e.g. MiMo text when autoGenerateText=false, or visual reference slot in references mode)
      const candidates = [
        ...fields.filter(field => !field.disabled && !entries.has(field.name) && field.kind === "text" && (field.name === "text" || field.name === "prompt" || field.name === "description")),
        ...fields.filter(field => !field.disabled && !entries.has(field.name) && (field.kind === "resource" || field.kind === "resources") && field.media === "image"),
        ...fields.filter(field => !field.disabled && !entries.has(field.name) && (field.kind === "resource" || field.kind === "resources") && field.media === "audio"),
        ...fields.filter(field => !field.disabled && !entries.has(field.name) && (field.kind === "resource" || field.kind === "resources") && field.media === "video"),
      ];
      for (const candidate of candidates) {
        synthesized.add(candidate.name);
        recordMissing({ code: "missing-input", message: `${candidate.name} is required.`, input: candidate.name });
        if (candidate.kind === "text") entries.set(candidate.name, "x");
        else if (candidate.kind === "resource") entries.set(candidate.name, stageDraft(candidate.media));
        else if (candidate.kind === "resources") entries.set(candidate.name, [stageDraft(candidate.media)]);
        input = tryValidate();
        if (input !== undefined) break;
      }
    }
    if (input === undefined) return undefined;
    if (missing.length === 0) {
      missing.push({ code: original.code, message: original.message, ...(original.subject?.input === undefined ? {} : { input: original.subject.input }) });
    }
    return { request: { capability: model.id, input, endpoint: endpoint.id }, metadata, missing, synthesized };
  }

  /** Resolve where a recipe runs and connect to that Environment, or explain why it cannot run. */
  async #resolve(document: CanvasDocument, options: PrepareOptions) {
    const node = recipe(document, options.node);
    await this.#ready([node.recipe.model]);
    const { model } = this.#model(node);
    const target = this.#target(node.recipe.model, options);
    if (target === undefined) {
      if (this.#environments.length === 0) throw new CanvasError("missing-environment", "No Execution Environment is connected to this Project.", { node: node.id });
      const through = options.endpoint === undefined ? "" : ` through Endpoint ${options.endpoint}`;
      throw new CanvasError("unavailable-capability", options.environment === undefined
        ? `No connected Execution Environment can run ${model.id}${through}.`
        : `Execution Environment ${options.environment} cannot run ${model.id}${through}.`, { node: node.id });
    }
    const execution = await client(this.#context, target.environment);
    return { execution, options: { ...options, environment: target.environment, endpoint: target.endpoint.id } };
  }

  /** Quote the current revision. A request that cannot run returns its diagnostics instead of a price. */
  async quote(snapshot: CanvasSnapshot, value: unknown, signal?: AbortSignal): Promise<CanvasQuoteReceipt> {
    const requested = readPrepare(value);
    try {
      const { execution, options } = await this.#resolve(snapshot.document, requested);
      try {
        const prepared = await this.#prepare(snapshot, options, execution);
        const quote = await prepared.execution.quote(prepared.request, { inputs: prepared.metadata, ...(signal === undefined ? {} : { signal }) });
        return quoted(snapshot.revision, quote);
      } catch (error) {
        if (!(error instanceof CanvasError) || !quoteDraftRecoverable.has(error.code)) throw error;
        const draft = await this.#prepareQuoteDraft(snapshot, options, execution, error);
        if (draft === undefined) throw error;
        const rawQuote = await execution.quote(draft.request, { inputs: draft.metadata, ...(signal === undefined ? {} : { signal }) });
        return quoted(snapshot.revision, sanitizeDraftQuote(rawQuote, draft.synthesized), draft.missing);
      }
    } catch (error) {
      if (!(error instanceof CanvasError) || callerErrors.has(error.code)) throw error;
      const input = error.subject?.input;
      return { revision: snapshot.revision, needs: [{ code: error.code, message: error.message, ...(input === undefined ? {} : { input }) }] };
    }
  }

  /**
   * Submit against the latest document when this card's request is unchanged since the quoted revision: its own card, the
   * results of upstream recipes and the upstream Media cards it reads.
   */
  async invoke(service: CanvasService, value: unknown, signal?: AbortSignal) {
    await this.#refresh();
    const requested = readPrepare(value, true);
    const snapshot = await service.refresh();
    const { execution, options } = await this.#resolve(snapshot.document, requested);
    const address = readAddress({ environment: execution.environment, invocation: requested.invocation ?? randomUUID() });
    const existing = () => execution.get(address);
    const status = (revision: string, observation: Awaited<ReturnType<typeof existing>>) => ({
      revision, address, admission: observation === undefined ? "unconfirmed" as const : "accepted" as const,
      ...(observation === undefined ? {} : { observation }),
    });
    if (isPending(get(snapshot.document.results, options.node), address)) return status(snapshot.revision, await existing());
    const dependencies = requestDependencies(snapshot.document, options.node);
    const changed = "Generation inputs changed since the quote. Refresh the quote.";
    if (requested.expectedRevision !== undefined) await service.requireUnchanged(requested.expectedRevision, dependencies, changed);
    const prepared = await this.#prepare(snapshot, options, execution);
    const observation = await existing();
    if (observation !== undefined) {
      const latest = service.snapshot();
      if (isPending(get(latest.document.results, options.node), address)) return status(latest.revision, observation);
      throw new CanvasError("invocation-conflict", "This Invocation ID already exists in the Environment.");
    }
    const current = await execution.quote(prepared.request, { inputs: prepared.metadata, ...(signal ? { signal } : {}) });
    if (current.kind === "unavailable") throw new CanvasError("unavailable-capability", current.reason, { node: options.node });
    if (requested.expectedQuote !== undefined && requested.expectedQuote !== quoteId(current)) {
      throw new CanvasError("unavailable-capability", "The execution target or price changed. Refresh the quote.", { node: options.node });
    }
    signal?.throwIfAborted();
    const admitKey = addressKey(address);
    this.#admitting.add(admitKey);
    try {
      const reservation = await service.reserve(options.node, address, snapshot.revision, dependencies);
      if (!reservation.reserved) return status(reservation.revision, await existing());
      try {
        await execution.start({ ...prepared.request, expectedBinding: current.binding }, { invocation: address.invocation, inputs: prepared.inputs, ...(signal === undefined ? {} : { signal }) });
        return { revision: reservation.revision, address, admission: "accepted" as const };
      } catch (error) {
        const observed = await existing().catch(() => undefined);
        if (error instanceof InvocationIdentityConflict || (error instanceof InvocationRejected && observed === undefined)) {
          const revision = await service.reconcile(options.node, address, "rejected");
          return { revision, address, admission: "rejected" as const, issue: error.message };
        }
        return { ...status(reservation.revision, observed), issue: errorMessage(error) };
      }
    } finally {
      this.#admitting.delete(admitKey);
    }
  }

  async #observeRun(address: InvocationAddress, media: CanvasMedia) {
    let execution: ExecutionClient;
    try {
      execution = await client(this.#context, address.environment);
    } catch (error) {
      return { address, phase: "unavailable" as const, reachable: false, terminal: false, issue: errorMessage(error), files: [] };
    }
    try {
      const observation = await execution.get(address);
      if (observation === undefined) {
        if (this.#admitting.has(addressKey(address))) {
          return { address, phase: "unconfirmed" as const, reachable: true, terminal: false, issue: undefined, files: [] };
        }
        return {
          address,
          phase: "unavailable" as const,
          reachable: true,
          terminal: true,
          issue: `Invocation ${address.invocation} was not found in the Execution Environment.`,
          files: [],
        };
      }
      if (observation.phase === "complete") {
        if (observation.handoff === "released") {
          return {
            address,
            phase: "unavailable" as const,
            reachable: true,
            terminal: true,
            observation,
            issue: "Execution output was already released before Canvas saved it.",
            files: [],
          };
        }
        if (observation.handoff === "expired") {
          return {
            address,
            phase: "unavailable" as const,
            reachable: true,
            terminal: true,
            observation,
            issue: "Execution output expired from the Delivery Spool before Canvas saved it.",
            files: [],
          };
        }
        const publication = await execution.publication(address);
        if (!publication) {
          const refreshed = await execution.get(address).catch(() => undefined);
          return {
            address,
            phase: "unavailable" as const,
            reachable: true,
            terminal: true,
            observation: refreshed ?? observation,
            issue: refreshed?.handoff === "released"
              ? "Execution output was already released before Canvas saved it."
              : "Execution publication is no longer available in the Delivery Spool.",
            files: [],
          };
        }
        const files = resourcesFor(publication, media, this.#models.get(publication.capability)?.publicationOutput);
        return {
          address,
          phase: files.length ? "complete" as const : "empty" as const,
          reachable: true,
          terminal: files.length === 0,
          observation,
          capability: publication.capability,
          issue: files.length ? undefined : `The run published no usable ${media} files.`,
          files,
        };
      }
      if (observation.phase === "failed" || observation.phase === "cancelled") {
        return {
          address,
          phase: observation.phase,
          reachable: true,
          terminal: true,
          observation,
          issue: observation.failure?.message ?? (observation.phase === "cancelled" ? "Generation was cancelled." : "Generation failed."),
          files: [],
        };
      }
      return {
        address,
        phase: observation.phase,
        reachable: true,
        terminal: false,
        observation,
        issue: observation.failure?.message,
        files: [],
      };
    } catch (error) {
      return { address, phase: "unavailable" as const, reachable: false, terminal: false, issue: errorMessage(error), files: [] };
    }
  }

  async executionClient(environment: string): Promise<ExecutionClient> {
    return await client(this.#context, environment);
  }

  isEnded(address: InvocationAddress): boolean {
    return this.#ended.has(addressKey(address));
  }

  /** Wait for any in-flight materialization + Execution release for `(nodeId, address)` to finish. */
  async waitReconciling(nodeId: string, address: InvocationAddress): Promise<void> {
    const active = this.#reconciling.get(`${nodeId}\0${addressKey(address)}`);
    if (active !== undefined) await active.catch(() => undefined);
  }

  async #releaseBestEffort(address: InvocationAddress, execution?: ExecutionClient): Promise<void> {
    try {
      const target = execution ?? await client(this.#context, address.environment);
      await target.release(address);
    } catch {
      // Best-effort Delivery Spool cleanup; fallback retention handles transient disconnects.
    }
  }

  /**
   * Materialize all usable outputs of one completed pending run as bare files directly under `assets/canvas/`,
   * atomically commit project-relative references to `canvas.json`, and immediately release the Execution Delivery Spool.
   * Terminal failures settle out of `pending[]` into a self-contained `lastFailure` record so steady-state `canvas.json`
   * holds zero Execution pointers.
   */
  async reconcileNode(
    service: CanvasService,
    nodeId: string,
    address: InvocationAddress,
    signal?: AbortSignal,
  ): Promise<"settled" | "retry"> {
    signal?.throwIfAborted();
    const key = `${nodeId}\0${addressKey(address)}`;
    const existing = this.#reconciling.get(key);
    if (existing !== undefined) return await existing;
    const task = this.#materializeNodeRun(service, nodeId, address, signal).finally(() => {
      if (this.#reconciling.get(key) === task) this.#reconciling.delete(key);
    });
    this.#reconciling.set(key, task);
    return await task;
  }

  async #settleFailure(
    service: CanvasService,
    nodeId: string,
    address: InvocationAddress,
    failure: CanvasFailureRecord,
    execution?: ExecutionClient,
  ): Promise<"settled"> {
    await this.#releaseBestEffort(address, execution);
    await service.reconcile(nodeId, address, { failure });
    this.#ended.add(addressKey(address));
    return "settled";
  }

  async #materializeNodeRun(
    service: CanvasService,
    nodeId: string,
    address: InvocationAddress,
    signal?: AbortSignal,
  ): Promise<"settled" | "retry"> {
    signal?.throwIfAborted();
    const { document } = service.snapshot();
    const node = document.nodes.find(item => item.id === nodeId);
    if (!node || !("recipe" in node) || !isPending(get(document.results, nodeId), address)) {
      return "settled";
    }
    if (this.#ended.has(addressKey(address))) return "settled";
    await this.#ready([node.recipe.model]);
    const state = await this.#observeRun(address, node.media);
    if (state.terminal) {
      const phase = state.phase === "failed" || state.phase === "cancelled" || state.phase === "empty" || state.phase === "unavailable"
        ? state.phase
        : "failed";
      return await this.#settleFailure(service, node.id, address, {
        phase,
        message: state.issue ?? `Generation ended in ${phase} state.`,
        at: new Date().toISOString(),
      });
    }
    if (state.phase !== "complete" || state.files.length === 0 || signal?.aborted) return "retry";

    const media = this.#context.assets;
    if (typeof media.adoptStream !== "function") return "retry";

    const baseLabel = node.name?.trim()
      || this.#models.get(node.recipe.model)?.description.title
      || node.id;

    let execution: ExecutionClient;
    try {
      execution = await client(this.#context, address.environment);
    } catch {
      return "retry";
    }

    const catalog = await media.observe();
    const availablePaths = new Set(
      catalog.entries.filter(entry => entry.state === "available").map(entry => entry.reference.path),
    );

    const shortInv = safePathSegment(address.invocation).slice(0, 8);
    const labelStem = safeLabelSegment(baseLabel);
    const usedNames = new Set<string>();
    const outputs: CanvasOutputRecord[] = [];
    try {
      for (const [index, file] of state.files.entries()) {
        if (signal?.aborted) return "retry";
        const extension = mediaFileExtension(file.mediaType);
        if (extension === undefined) continue;
        const stemBase = labelStem.length > 0 ? labelStem : safeResourceStem(file.name, extension);
        const numbered = state.files.length === 1 ? `${stemBase}-${shortInv}` : `${stemBase}-${shortInv}-${index + 1}`;
        let fileName = `${numbered}.${extension}`;
        for (let suffix = 2; usedNames.has(fileName.toLowerCase()); suffix += 1) {
          fileName = `${numbered}-${suffix}.${extension}`;
        }
        usedNames.add(fileName.toLowerCase());
        const targetPath = `assets/canvas/${fileName}`;

        if (!availablePaths.has(targetPath)) {
          const source = await execution.openResource(address, file.output, file.name);
          try {
            await media.adoptStream({
              bytes: source.bytes,
              sourceName: fileName,
              mediaType: file.mediaType,
              target: { path: targetPath },
              reuseIfPresent: true,
            }, signal === undefined ? {} : { signal });
          } finally {
            source.close?.();
          }
          availablePaths.add(targetPath);
        }

        outputs.push({
          media: { path: targetPath },
          ...(state.capability === undefined ? {} : { model: state.capability }),
          ...(file.publishedAt === undefined ? {} : { createdAt: file.publishedAt }),
        });
      }
    } catch (error) {
      if (signal?.aborted) return "retry";
      const rawCategory = error !== null && typeof error === "object" && "category" in error
        ? errorCategory((error as { readonly category?: unknown }).category)
        : undefined;
      const rawCode = error !== null && typeof error === "object" && "code" in error
        && typeof (error as { readonly code?: unknown }).code === "string"
        ? (error as { readonly code: string }).code
        : undefined;
      const message = errorMessage(error);
      const isPermanent = rawCategory === "invalid-request"
        || rawCategory === "rejected"
        || rawCode === "media-rejected"
        || rawCode === "empty-media"
        || /already been released|expired from the Delivery Spool/u.test(message);
      if (isPermanent) {
        return await this.#settleFailure(service, node.id, address, {
          phase: "materialize-failed",
          message,
          at: new Date().toISOString(),
        }, execution);
      }
      return "retry";
    }

    if (signal?.aborted) return "retry";
    if (outputs.length === 0) {
      return await this.#settleFailure(service, node.id, address, {
        phase: "empty",
        message: `The run published no supported ${node.media} files.`,
        at: new Date().toISOString(),
      }, execution);
    }
    await service.reconcile(node.id, address, outputs);
    await this.#releaseBestEffort(address, execution);
    this.#ended.add(addressKey(address));
    return "settled";
  }

  /** Materialize all completed or terminal pending runs across the board. */
  async reconcile(service: CanvasService, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { document } = await service.refresh();
    const pendingRuns = document.nodes.flatMap(node => {
      if (!("recipe" in node)) return [];
      const pending = get(document.results, node.id)?.pending ?? [];
      return pending
        .filter(address => !this.#ended.has(addressKey(address)))
        .map(address => ({ node, address }));
    });
    if (pendingRuns.length === 0) return;
    await Promise.all(pendingRuns.map(async ({ node, address }) => {
      await this.reconcileNode(service, node.id, address, signal);
    }));
  }

  /** Whether `canvas.json` has already settled this run out of `pending[]`, or the Environment cannot report it now. */
  async settlement(document: CanvasDocument, nodeId: string, address: InvocationAddress): Promise<"settled" | "waiting" | "unavailable"> {
    const node = document.nodes.find(item => item.id === nodeId);
    if (!node || !("recipe" in node) || !isPending(get(document.results, nodeId), address)) return "settled";
    const observed = await this.#observeRun(address, node.media);
    return !observed.reachable ? "unavailable" : "waiting";
  }

  async history(document: CanvasDocument, nodeId: string) {
    const node = recipe(document, nodeId);
    await this.#ready([node.recipe.model]);
    const result = get(document.results, node.id);
    const current = result?.current;
    const [catalog, observed] = await Promise.all([
      this.#context.assets.observe(),
      Promise.all((result?.pending ?? []).map(address => this.#observeRun(address, node.media))),
    ]);
    const byPath = new Map(catalog.entries.map(entry => [entry.reference.path, entry]));
    const rawFiles = (result?.outputs ?? []).map((output, index) => {
      const entry = byPath.get(output.media.path);
      const state = entry === undefined ? "missing" as const : entry.state;
      const name = entry !== undefined && entry.state !== "invalid"
        ? entry.displayName
        : (output.media.path.split("/").at(-1) ?? output.media.path);
      const mediaType = entry !== undefined && entry.state !== "invalid" ? entry.mediaType : undefined;
      const publishedAt = output.createdAt ?? (entry !== undefined && entry.state !== "invalid" ? entry.adoptedAt : undefined);
      return {
        index,
        file: {
          media: output.media,
          name,
          state,
          ...(mediaType === undefined ? {} : { mediaType }),
          ...(publishedAt === undefined ? {} : { publishedAt }),
          ...(output.model === undefined ? {} : { model: output.model }),
          inUse: current?.kind === "media" && sameMedia(current.media, output.media),
        },
      };
    });
    rawFiles.sort((first, second) => {
      const timeCmp = (second.file.publishedAt ?? "").localeCompare(first.file.publishedAt ?? "");
      if (timeCmp !== 0) return timeCmp;
      // Same timestamp (e.g. n=4 batch) keeps natural 1..n order; missing timestamps put newest appended first.
      return first.file.publishedAt !== undefined ? first.index - second.index : second.index - first.index;
    });
    const files = rawFiles.map(item => item.file);
    const runs = observed.map(({ files: _files, capability: _capability, reachable: _reachable, terminal: _terminal, ...run }) => run);
    return { files, runs };
  }

  async cancel(document: CanvasDocument, node: string, address: InvocationAddress) {
    if (!isPending(get(document.results, node), address)) throw new CanvasError("missing-pending", "Invocation is not pending on this recipe.");
    return await (await client(this.#context, address.environment)).cancel(address);
  }
}

const addressKey = (address: InvocationAddress) => `${address.environment}\u0000${address.invocation}`;

function safeLabelSegment(value: string): string {
  const cleaned = value
    .trim()
    .replace(/[<>:"/\\|?*\u0000-\u001f]+/gu, "-")
    .replace(/^\.+|\.+$/gu, "")
    .replace(/\s+/gu, " ")
    .trim();
  return cleaned.slice(0, 64).trim();
}

function safePathSegment(value: string): string {
  const cleaned = value.trim().replace(/[^A-Za-z0-9._-]+/gu, "-").replace(/^[._-]+|[._-]+$/gu, "");
  return cleaned.length > 0 ? cleaned.slice(0, 96) : "output";
}

function safeResourceStem(value: string, extension: string): string {
  const lower = value.toLowerCase();
  const suffix = `.${extension.toLowerCase()}`;
  const stripped = lower.endsWith(suffix) && value.length > suffix.length ? value.slice(0, -suffix.length) : value;
  return safePathSegment(stripped);
}

function resourcesFor(publication: Publication, media: CanvasMedia, designated?: string) {
  return Object.entries(publication.outputs).flatMap(([output, value]) => {
    if (designated !== undefined && output !== designated) return [];
    const ordered = value.value !== null && typeof value.value === "object" && !Array.isArray(value.value)
      ? get(value.value as Readonly<Record<string, JsonValue>>, media + "s") : undefined;
    const names = Array.isArray(ordered) && ordered.every(name => typeof name === "string")
      ? [...new Set([...ordered as string[], ...Object.keys(value.resources)])] : Object.keys(value.resources);
    return names.flatMap(name => {
      const resource = get(value.resources, name);
      return !resource || resource.size <= 0 || !resource.mediaType.startsWith(media + "/") ? [] : [{
        output, name, mediaType: resource.mediaType, size: resource.size, publishedAt: publication.publishedAt,
      }];
    });
  });
}

function readPrepare(value: unknown, invoke = false) {
  const fields = record(value, "Canvas action", ["node", "environment", "endpoint", ...(invoke ? ["expectedRevision", "expectedQuote", "invocation"] : [])]);
  return {
    node: identity(fields.node, "Node ID"),
    ...(fields.environment === undefined ? {} : { environment: identity(fields.environment, "Environment ID") }),
    ...(fields.expectedRevision === undefined ? {} : { expectedRevision: text(fields.expectedRevision, "Expected revision") }),
    ...(fields.expectedQuote === undefined ? {} : { expectedQuote: text(fields.expectedQuote, "Expected quote") }),
    ...(fields.endpoint === undefined ? {} : { endpoint: text(fields.endpoint, "Endpoint") }),
    ...(fields.invocation === undefined ? {} : { invocation: text(fields.invocation, "Invocation ID") }),
  };
}
