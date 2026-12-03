import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import {
  InvocationIdentityConflict, InvocationRejected, type ExecutionClient, type ExecutionResourceSource, type InvocationAddress,
  type InvocationRequest, type JsonValue, type Publication, type QuoteInputs,
} from "@hypit/execution";
import { evaluateModelFields, type Capability, type ModelField } from "@hypit/execution/model";
import { defaultMediaSelection } from "@hypit/media";
import { NodeProjectMediaService } from "@hypit/media-asset/service/node";
import { inspectMediaFileForAdoption, mediaFileExtension } from "@hypit/media-local";
import type { ProjectHostContext } from "@hypit/project";
import {
  CanvasError, bindingValues, identity, modelId, readAddress, readModelReference, readMediaReference, readSelection, record, sameAddress, text,
  type CanvasBinding, type CanvasDocument, type CanvasMedia, type CanvasModelReference, type CanvasRecipeNode,
  type CanvasSelection, type CanvasValue, type MediaReference,
} from "./document.js";
import {
  localizePresentationModel, readModelPresentation, type CanvasField, type ModelPresentation,
} from "./presentation.js";
import type { CanvasService, CanvasSnapshot } from "./service.js";
import type { CanvasCommand } from "./transaction.js";

type NodeResults = CanvasDocument["results"][string];
type BindingSource = { readonly input: string; readonly index: number; readonly binding: CanvasValue; readonly selection?: CanvasSelection };
type PrepareOptions = { readonly node: string; readonly environment?: string; readonly expectedRevision?: string; readonly endpoint?: string };
export type CanvasQuoteRequest = PrepareOptions;
export type CanvasInvokeRequest = PrepareOptions & { readonly expectedRevision: string; readonly invocation?: string; readonly basis?: string };
export type CanvasAdoptionRequest = {
  readonly node: string;
  readonly selection: CanvasSelection;
  readonly target: { readonly kind: "media"; readonly path?: string };
};
export type CanvasModel = {
  readonly id: string;
  readonly title: string;
  readonly reference: CanvasModelReference;
  readonly media: CanvasMedia;
  readonly authoring: readonly CanvasField[];
  readonly presentation: ModelPresentation;
};
type RegisteredModel = { readonly model: Capability; readonly description: CanvasModel; readonly publicationOutput: string };

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }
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

function activeModelFields(model: Capability, node: CanvasRecipeNode) {
  return evaluateModelFields(model.authoring, literalInputs(node.recipe.inputs));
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

function attached(results: NodeResults | undefined, address: InvocationAddress): boolean {
  return results?.invocations.some(item => sameAddress(item, address)) === true;
}

export class CanvasOperations {
  readonly #context: ProjectHostContext;
  readonly #models = new Map<string, RegisteredModel>();
  readonly #inspectOptions: { readonly ffprobePath?: string };

  constructor(context: ProjectHostContext, inspectOptions: { readonly ffprobePath?: string } = {}) {
    this.#context = context;
    this.#inspectOptions = inspectOptions;
    for (const contribution of context.packages.contributions("canvas.model")) {
      const definition = record(contribution.value, `Canvas Model contribution from ${contribution.package}`, ["model", "presentation"]);
      const model = definition.model as Capability | undefined;
      if (typeof model?.id !== "string" || !model.id.startsWith(contribution.package + "/")
        || typeof model.title !== "string" || typeof model.readRequest !== "function" || model.outputs == null
        || !Object.values(model.outputs).some(output => output?.media === "image" || output?.media === "video" || output?.media === "audio")
        || this.#models.has(model.id)) {
        throw new CanvasError("invalid-model", "Invalid Canvas Model contribution from " + contribution.package + ".");
      }
      const mediaOutputs = Object.entries(model.outputs).filter(([, output]) => output.media !== undefined);
      const media = mediaOutputs[0]?.[1].media;
      if (mediaOutputs.length !== 1 || media === undefined) {
        throw new CanvasError("invalid-model", `Canvas Model ${model.id} must declare one media output.`);
      }
      const presentation = readModelPresentation(definition.presentation, model);
      const reference = readModelReference({ package: contribution.package, symbol: model.id.slice(contribution.package.length + 1) });
      const description: CanvasModel = {
        id: model.id,
        title: model.title,
        reference,
        media,
        authoring: model.authoring ?? [],
        presentation,
      };
      this.#models.set(model.id, { model, description, publicationOutput: mediaOutputs[0]![0] });
    }
  }

  #model(node: CanvasRecipeNode): RegisteredModel {
    const registered = this.#models.get(modelId(node.recipe.model));
    if (registered === undefined) {
      throw new CanvasError("missing-model", `Recipe ${node.id} needs model ${node.recipe.model.symbol} from Project package ${node.recipe.model.package}.`, { node: node.id });
    }
    if (node.media !== registered.description.media) {
      throw new CanvasError("incompatible-model", `Model ${registered.model.id} does not generate ${node.media}.`, { node: node.id });
    }
    return registered;
  }

  #palette() {
    return this.#context.packages.catalog("canvas.model").map(offering => {
      const model = typeof offering.value === "string" && this.#models.get(offering.value);
      if (!model || !model.description.id.startsWith(offering.package + "/")) {
        throw new CanvasError("invalid-model", "Catalog offering " + offering.package + "#" + offering.id + " has no Model.");
      }
      return model.description;
    });
  }

  #localizeModel(description: CanvasModel, locale?: string): CanvasModel {
    const { reference, presentation } = description;
    const message = (key: string, fallback = "") =>
      this.#context.packages.message(reference.package, locale, `canvas.${reference.symbol}.${key}`, fallback);
    const localized = localizePresentationModel(description.authoring, presentation, description.media, message, locale);
    return {
      ...description,
      title: message("title", description.title),
      authoring: localized.authoring,
      presentation: localized.presentation,
    };
  }

  async catalog(locale?: string) {
    const models = new Map([...this.#models.values()].map(({ description }) => [description.id, this.#localizeModel(description, locale)]));
    return {
      palette: this.#palette().map(item => models.get(item.id)!), models: [...models.values()],
      environments: (await this.#context.refreshExecutionClients()).map(({ client }) =>
        ({ id: client.environment, capabilities: client.capabilities() })),
    };
  }

  observeNode(document: CanvasDocument, id: string, locale?: string) {
    const node = document.nodes.find(node => node.id === id);
    if (node === undefined) throw new CanvasError("missing-node", "Node " + id + " does not exist.", { node: id });
    if (!("recipe" in node)) return { node, outputs: ["media"], issues: [] };
    const registered = this.#models.get(modelId(node.recipe.model));
    if (registered === undefined) return { node, outputs: [node.media], issues: [`Recipe ${id} needs model ${node.recipe.model.symbol} from Project package ${node.recipe.model.package}.`] };
    const { description } = this.#model(node);
    const localized = this.#localizeModel(description, locale);
    const fields = evaluateModelFields(localized.authoring, literalInputs(node.recipe.inputs));
    const issues = fields.flatMap(field => {
      if (field.disabled) return [];
      const input = get(node.recipe.inputs, field.name);
      return field.required && field.default === undefined && (input === undefined || bindingValues(input).length === 0)
        ? [`Missing input ${field.name}.`] : [];
    });
    return { node, model: localized, fields, outputs: [node.media], issues, current: get(document.results, id)?.current };
  }

  async connectionModels(document: CanvasDocument, nodeId: string, side: unknown) {
    if (side !== "source" && side !== "target") throw new CanvasError("invalid-value", "Choose a connector side.");
    const anchor = document.nodes.find(node => node.id === nodeId);
    if (!anchor) throw new CanvasError("missing-node", `Node ${nodeId} does not exist.`, { node: nodeId });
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
    const media = "recipe" in anchor ? anchor.media : (await this.#context.media.resolveMedia(anchor.media)).resource.mediaType.split("/")[0]!;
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

  async #output(selection: CanvasSelection) {
    const execution = await client(this.#context, selection.address.environment);
    const publication = await execution.publication(selection.address);
    if (publication === undefined) throw new CanvasError("missing-publication", "This Invocation has no completed Publication.");
    const designated = this.#models.get(publication.capability)?.publicationOutput;
    const resource = designated === undefined || designated === selection.output
      ? get(get(publication.outputs, selection.output)?.resources, selection.resource) : undefined;
    if (resource === undefined) throw new CanvasError("missing-resource", "Publication has no resource " + selection.resource + ".");
    return { resource, execution };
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

  #adaptRecipe(document: CanvasDocument, node: CanvasRecipeNode, previous: CanvasRecipeNode, explicit: ReadonlySet<string>) {
    const { model } = this.#model(node);
    const prior = this.#models.get(modelId(previous.recipe.model))?.model;
    const switched = model.id !== prior?.id;
    const inputs = new Map(Object.entries(node.recipe.inputs));
    const dropped: string[] = [];
    const discard = (name: string) => { inputs.delete(name); dropped.push(name); };
    for (const control of controllingFields(model)) {
      const binding = inputs.get(control);
      const targetControl = model.authoring?.find(field => field.name === control);
      if (switched && binding && !explicit.has(control) && (!targetControl || this.#bindingIssue(document, targetControl, binding))) {
        discard(control);
      }
    }
    const candidate = { ...node, recipe: { ...node.recipe, inputs: Object.fromEntries(inputs) } };
    const fields = activeModelFields(model, candidate);
    for (const [name, binding] of inputs) {
      if (explicit.has(name)) continue;
      const field = fields.find(item => item.name === name);
      const priorField = prior?.authoring?.find(item => item.name === name);
      if (field === undefined || this.#bindingIssue(document, field, binding) || switched &&
          (priorField?.kind !== field.kind || priorField.media !== field.media)) discard(name);
    }
    return { recipe: { ...node.recipe, inputs: Object.fromEntries(inputs) }, dropped };
  }

  previewModel(document: CanvasDocument, nodeId: string, value: unknown) {
    const node = recipe(document, nodeId);
    return this.#adaptRecipe(document, { ...node, recipe: { ...node.recipe, model: readModelReference(value) } }, node, new Set()).dropped;
  }

  async validate(before: CanvasDocument, after: CanvasDocument, commands: readonly CanvasCommand[]): Promise<CanvasDocument> {
    const previousNodes = new Map(before.nodes.map(node => [node.id, node]));
    const edited = new Set<string>();
    for (const command of commands) {
      if (command.kind === "node.set-model") edited.add(command.node);
      else if (command.kind === "input.set" || command.kind === "input.clear") {
        const target = after.nodes.find(node => node.id === command.node);
        const registered = target && "recipe" in target ? this.#models.get(modelId(target.recipe.model)) : undefined;
        if (registered && controllingFields(registered.model).has(command.input)) edited.add(command.node);
      }
    }
    const explicit = new Map<string, Set<string>>();
    for (const command of commands) if (command.kind === "input.set" || command.kind === "input.clear") {
      const names = explicit.get(command.node) ?? new Set();
      names.add(command.input);
      explicit.set(command.node, names);
    }
    const nodes = after.nodes.map(node => {
      const previous = previousNodes.get(node.id);
      if (!("recipe" in node) || !previous || !("recipe" in previous) || !edited.has(node.id)) return node;
      return { ...node, recipe: this.#adaptRecipe(after, node, previous, explicit.get(node.id) ?? new Set()).recipe };
    });
    after = { ...after, nodes };
    for (const node of nodes) {
      if (!("recipe" in node)) continue;
      const previous = previousNodes.get(node.id);
      if (previous && "recipe" in previous && previous.media !== node.media) {
        throw new CanvasError("incompatible-model", "A recipe node keeps its media type.", { node: node.id });
      }
      const priorRecipe = previous && "recipe" in previous ? previous.recipe : undefined;
      const recipeChanged = JSON.stringify(priorRecipe) !== JSON.stringify(node.recipe);
      if (recipeChanged) {
        const { model } = this.#model(node);
        const fields = activeModelFields(model, node);
        for (const [name, binding] of Object.entries(node.recipe.inputs)) {
          const field = fields.find(item => item.name === name);
          if (field === undefined) throw new CanvasError("invalid-input", `Model has no active input ${name}.`, { node: node.id, input: name });
          const issue = this.#bindingIssue(after, field, binding);
          if (issue !== undefined) throw new CanvasError("invalid-binding", issue, { node: node.id, input: name });
          if (field.media === undefined || JSON.stringify(get(priorRecipe?.inputs, name)) === JSON.stringify(binding)) continue;
          for (const value of bindingValues(binding)) {
            const upstream = "from" in value ? nodes.find(item => item.id === value.from.node) : undefined;
            const reference = "media" in value ? value.media : upstream && !("recipe" in upstream) ? upstream.media : undefined;
            if (reference === undefined) continue;
            try {
              const { resource } = await this.#context.media.resolveMedia(reference);
              if (!resource.mediaType.startsWith(field.media + "/")) throw new Error(`Input ${name} requires ${field.media} media.`);
            } catch (error) {
              throw new CanvasError("input-unavailable", errorMessage(error), { node: node.id, input: name });
            }
          }
        }
      }
      const results = get(after.results, node.id);
      const priorResults = get(before.results, node.id);
      for (const address of results?.invocations ?? []) {
        if (attached(priorResults, address)) continue;
        const execution = await client(this.#context, address.environment);
        const invocation = await execution.get(address);
        const media = invocation && this.#models.get(invocation.capability)?.description.media;
        const publication = invocation?.phase === "complete" && media === undefined ? await execution.publication(address) : undefined;
        if (!invocation || (media === undefined
          ? !publication || resourcesFor(publication, node.media, this.#models.get(publication.capability)?.publicationOutput).length === 0
          : media !== node.media)) {
          throw new CanvasError("incompatible-invocation", `Attach an existing Invocation for ${node.media}.`, { node: node.id });
        }
      }
      const current = results?.current;
      if (current?.kind === "resource" && JSON.stringify(priorResults?.current) !== JSON.stringify(current)) {
        const { resource } = await this.#output(current);
        if (!resource.mediaType.startsWith(node.media + "/")) {
          throw new CanvasError("incompatible-publication", `Publication does not supply ${node.media}.`, { node: node.id });
        }
      }
    }
    return after;
  }

  async openMedia(reference: MediaReference) {
    const { resource, interpretation } = await this.#context.media.resolveMedia(reference);
    const duration = interpretation.domain?.duration;
    const durationSeconds = duration === undefined ? undefined
      : Number(duration.ticks) * duration.timeBase.numerator / duration.timeBase.denominator;
    return { mediaType: resource.mediaType,
      ...(durationSeconds === undefined || durationSeconds <= 0 || !Number.isFinite(durationSeconds) ? {} : { durationSeconds }), ...(resource.size === undefined ? {} : { size: resource.size }),
      bytes: (async function* () { yield* createReadStream(resource.address); })() } satisfies ExecutionResourceSource & { durationSeconds?: number };
  }

  async #prepare(snapshot: CanvasSnapshot, options: PrepareOptions, execution: ExecutionClient) {
    const node = recipe(snapshot.document, options.node);
    const { model } = this.#model(node);
    const supported = execution.capabilities().find(value => value.capability === model.id);
    const endpoint = options.endpoint ?? (supported?.endpoints.length === 1 ? supported.endpoints[0] : undefined);
    if (endpoint === undefined || !supported?.endpoints.includes(endpoint)) {
      throw new CanvasError("unavailable-capability", `Environment ${execution.environment} cannot execute ${model.id} with this Endpoint.`, { node: node.id });
    }
    const inputs = new Map<string, ExecutionResourceSource & { durationSeconds?: number }>();
    const sources: BindingSource[] = [];
    function stage(resource: ExecutionResourceSource & { durationSeconds?: number }): JsonValue {
      const key = "input-" + (inputs.size + 1);
      inputs.set(key, resource);
      return { resource: key };
    }
    const fields = activeModelFields(model, node);
    for (const name of Object.keys(node.recipe.inputs)) {
      if (!fields.some(field => field.name === name)) throw new CanvasError("invalid-input", `Model has no active input ${name}.`, { node: node.id, input: name });
    }
    const entries: [string, JsonValue][] = [];
    for (const field of fields) {
      if (field.disabled) continue;
      const name = field.name;
      const binding = get(node.recipe.inputs, name);
      if (binding === undefined) {
        if (field.default !== undefined) entries.push([name, field.default]);
        continue;
      }
      const values: JsonValue[] = [];
      for (const [index, value] of bindingValues(binding).entries()) {
        const source = { input: name, index, binding: value };
        try {
          if ("value" in value) values.push(value.value);
          else if ("media" in value) values.push(stage(await this.openMedia(value.media)));
          else {
            const upstream = snapshot.document.nodes.find(candidate => candidate.id === value.from.node)!;
            if (!("recipe" in upstream)) values.push(stage(await this.openMedia(upstream.media)));
            else {
              const selected = get(snapshot.document.results, upstream.id)?.current;
              if (selected?.kind === "invocation") {
                throw new CanvasError("upstream-pending", `Upstream ${upstream.name ?? upstream.id} has no selected file for its current run.`);
              }
              if (selected === undefined) throw new CanvasError("missing-selection", `Select a result on ${upstream.name ?? upstream.id} before using ${name}.`);
              const origin = await client(this.#context, selected.address.environment);
              values.push(stage(await origin.openResource(selected.address, selected.output, selected.resource)));
              const { kind: _kind, ...selection } = selected;
              sources.push({ ...source, selection });
              continue;
            }
          }
          sources.push(source);
        } catch (error) {
          throw new CanvasError(error instanceof CanvasError ? error.code : "input-unavailable", errorMessage(error), { node: node.id, input: name });
        }
      }
      entries.push([name, "items" in binding ? values : values[0]!]);
    }
    const metadata: QuoteInputs = Object.fromEntries([...inputs].map(([key, { mediaType, size, durationSeconds }]) =>
      [key, { mediaType, ...(size === undefined ? {} : { size }), ...(durationSeconds === undefined ? {} : { durationSeconds }) }]));
    let input: JsonValue;
    try {
      input = model.readRequest(Object.fromEntries(entries));
      model.checkInputs?.(input, metadata);
    } catch (error) { throw new CanvasError("invalid-request", errorMessage(error), { node: node.id }); }
    const request: InvocationRequest = { capability: model.id, input, endpoint };
    const basis = createHash("sha256").update(JSON.stringify([execution.environment, request, metadata, sources])).digest("hex");
    return { execution, request, inputs: Object.fromEntries(inputs), metadata, sources, basis };
  }

  async quote(snapshot: CanvasSnapshot, value: unknown, signal?: AbortSignal) {
    const options = readPrepare(value);
    requireRevision(snapshot, options.expectedRevision);
    const prepared = await this.#prepare(snapshot, options, await client(this.#context, options.environment));
    const quote = await prepared.execution.quote(prepared.request, { inputs: prepared.metadata, ...(signal === undefined ? {} : { signal }) });
    return { revision: snapshot.revision, basis: prepared.basis, sources: prepared.sources, quote,
      submission: quote.kind === "estimate" ? "estimated" as const : "unpriced" as const };
  }

  async invoke(service: CanvasService, value: unknown, signal?: AbortSignal) {
    const options = readPrepare(value, true);
    const execution = await client(this.#context, options.environment);
    const address = readAddress({ environment: execution.environment, invocation: options.invocation ?? randomUUID() });
    const snapshot = await service.refresh();
    const existing = () => execution.get(address);
    const status = (revision: string, observation: Awaited<ReturnType<typeof existing>>) => ({
      revision, address, admission: observation === undefined ? "unconfirmed" as const : "accepted" as const,
      ...(observation === undefined ? {} : { observation }),
    });
    if (attached(get(snapshot.document.results, options.node), address)) return status(snapshot.revision, await existing());
    if (options.basis === undefined) requireRevision(snapshot, text(options.expectedRevision, "Expected revision"));
    const prepared = await this.#prepare(snapshot, options, execution);
    if (options.basis !== undefined && options.basis !== prepared.basis) {
      throw new CanvasError("revision-conflict", "Generation inputs or the Execution target changed. Refresh the quote.", { node: options.node });
    }
    const observation = await existing();
    if (observation !== undefined) {
      const latest = service.snapshot();
      if (attached(get(latest.document.results, options.node), address)) return status(latest.revision, observation);
      throw new CanvasError("invocation-conflict", "This Invocation ID already exists in the Environment.");
    }
    signal?.throwIfAborted();
    const reservation = await service.reserve(options.node, address, snapshot.revision);
    if (!reservation.reserved) return status(reservation.revision, await existing());
    try {
      await execution.start(prepared.request, { invocation: address.invocation, inputs: prepared.inputs, ...(signal === undefined ? {} : { signal }) });
      return { revision: reservation.revision, address, admission: "accepted" as const };
    } catch (error) {
      const observed = await existing().catch(() => undefined);
      if (error instanceof InvocationIdentityConflict || (error instanceof InvocationRejected && observed === undefined)) {
        const revision = await service.reconcile(options.node, address, "rejected");
        return { revision, address, admission: "rejected" as const, issue: error.message };
      }
      return { ...status(reservation.revision, observed), issue: errorMessage(error) };
    }
  }

  async #observeRun(address: InvocationAddress, media: CanvasMedia) {
    try {
      const execution = await client(this.#context, address.environment);
      const observation = await execution.get(address);
      if (observation?.phase === "complete") {
        const publication = await execution.publication(address);
        if (!publication) return { address, phase: "unavailable" as const, observation, issue: "Publication is temporarily unavailable.", files: [] };
        const files = resourcesFor(publication, media, this.#models.get(publication.capability)?.publicationOutput);
        return { address, phase: files.length ? "complete" as const : "empty" as const, observation,
          issue: files.length ? undefined : `The run published no usable ${media} files.`, files };
      }
      return { address, phase: observation?.phase ?? "unconfirmed", observation, issue: observation?.failure?.message, files: [] };
    } catch (error) {
      return { address, phase: "unavailable" as const, issue: errorMessage(error), files: [] };
    }
  }

  async reconcile(service: CanvasService, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const { document } = await service.refresh();
    await Promise.all(document.nodes.map(async node => {
      if (!("recipe" in node)) return;
      const current = get(document.results, node.id)?.current;
      if (current?.kind !== "invocation") return;
      const state = await this.#observeRun(current.address, node.media);
      const selection = state.files[0]?.selection;
      if (!selection || signal?.aborted) return;
      try { await (await client(this.#context, selection.address.environment)).openResource(selection.address, selection.output, selection.resource); }
      catch { return; }
      if (!signal?.aborted) await service.reconcile(node.id, current.address, selection);
    }));
  }

  async isSettled(document: CanvasDocument, nodeId: string, address: InvocationAddress) {
    const node = document.nodes.find(item => item.id === nodeId);
    const current = get(document.results, nodeId)?.current;
    if (!node || !("recipe" in node) || current?.kind !== "invocation" || !sameAddress(current.address, address)) return true;
    const observed = await this.#observeRun(address, node.media);
    return observed.phase === "failed" || observed.phase === "cancelled" || observed.phase === "empty";
  }

  async history(document: CanvasDocument, nodeId: string) {
    const node = recipe(document, nodeId);
    const result = get(document.results, node.id);
    const observed = await Promise.all((result?.invocations ?? []).map(address => this.#observeRun(address, node.media)));
    const current = result?.current;
    const files = observed.flatMap(run => run.files)
      .sort((first, second) => second.publishedAt.localeCompare(first.publishedAt))
      .map(file => ({ ...file, inUse: current?.kind === "resource" && sameAddress(current.address, file.selection.address)
        && current.output === file.selection.output && current.resource === file.selection.resource }));
    const runs = observed.map(({ files: _files, ...run }) => run);
    return { files, runs };
  }

  async cancel(document: CanvasDocument, node: string, address: InvocationAddress) {
    if (!attached(get(document.results, node), address)) throw new CanvasError("missing-attachment", "Invocation is not attached to this recipe.");
    return await (await client(this.#context, address.environment)).cancel(address);
  }

  async openOutput(document: CanvasDocument, node: string, selection: CanvasSelection) {
    if (!attached(get(document.results, node), selection.address)) throw new CanvasError("missing-attachment", "Invocation is not attached to this recipe.");
    const { execution } = await this.#output(selection);
    return await execution.openResource(selection.address, selection.output, selection.resource);
  }

  async adopt(document: CanvasDocument, value: unknown, signal?: AbortSignal) {
    const fields = record(value, "Canvas adoption", ["node", "selection", "target"]);
    const node = identity(fields.node, "Node ID");
    const selection = readSelection(fields.selection);
    const target = record(fields.target, "Canvas adoption target", ["kind", "path"]);
    if (!attached(get(document.results, node), selection.address)) throw new CanvasError("missing-attachment", "Invocation is not attached to this recipe.");
    const { resource, execution } = await this.#output(selection);
    if (target.kind !== "media") {
      throw new CanvasError("missing-resource", "Media adoption requires a named Publication resource.");
    }
    const extension = mediaFileExtension(resource.mediaType);
    if (extension === undefined) throw new CanvasError("incompatible-publication", "Unsupported Media type " + resource.mediaType + ".");
    const media = this.#context.media;
    if (!(media instanceof NodeProjectMediaService)) throw new CanvasError("unavailable-owner", "Project Media file adoption is unavailable.");
    const destination = target.path === undefined ? undefined : readMediaReference({ path: target.path });
    const dir = await mkdtemp(join(tmpdir(), "hypit-canvas-"));
    const name = node + "-" + selection.resource + "." + extension;
    const file = join(dir, "output." + extension);
    try {
      const source = await execution.openResource(selection.address, selection.output, selection.resource);
      await pipeline(source.bytes, createWriteStream(file, { flags: "wx" }), signal === undefined ? {} : { signal });
      const result = await media.adoptFile({ sourcePath: file, sourceName: name, mediaType: resource.mediaType,
        ...(destination === undefined ? {} : { target: destination }) }, {
        inspect: (path, context) => inspectMediaFileForAdoption(path, resource.mediaType, {
          ...this.#inspectOptions, ...(context.signal === undefined ? {} : { signal: context.signal }),
        }),
        select: inspection => defaultMediaSelection(inspection, resource.mediaType),
      }, signal === undefined ? {} : { signal });
      return { kind: "media" as const, reference: result.reference };
    } finally { await rm(dir, { recursive: true, force: true }); }
  }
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
        name, mediaType: resource.mediaType, size: resource.size, publishedAt: publication.publishedAt,
        selection: { address: publication.address, output, resource: name },
      }];
    });
  });
}

function readPrepare(value: unknown, invoke = false) {
  const fields = record(value, "Canvas action", ["node", "environment", "expectedRevision", "endpoint", ...(invoke ? ["invocation", "basis"] : [])]);
  return {
    node: identity(fields.node, "Node ID"),
    ...(fields.environment === undefined ? {} : { environment: identity(fields.environment, "Environment ID") }),
    ...(fields.expectedRevision === undefined ? {} : { expectedRevision: text(fields.expectedRevision, "Expected revision") }),
    ...(fields.endpoint === undefined ? {} : { endpoint: text(fields.endpoint, "Endpoint") }),
    ...(fields.invocation === undefined ? {} : { invocation: text(fields.invocation, "Invocation ID") }),
    ...(fields.basis === undefined ? {} : { basis: text(fields.basis, "Quote basis") }),
  };
}

function requireRevision(snapshot: CanvasSnapshot, expected?: string): void {
  if (expected !== undefined && snapshot.revision !== expected) {
    throw new CanvasError("revision-conflict", "Canvas changed. Inspect the current revision and retry.");
  }
}
