import type { InvocationAddress } from "@hypit/execution";
import {
  CanvasError, bindingValues, identity, number, readAddress, readBinding, readCanvas, readFailureRecord, readMediaReference, readModelId, readNode, readOutputRecord, readPlacement,
  readRecipe, record, sameAddress, sameMedia, text,
  type CanvasBinding, type CanvasDocument, type CanvasFailureRecord, type CanvasNode, type CanvasOutputRecord, type CanvasPlacement, type CanvasRecipe, type CanvasResults,
  type MediaReference,
} from "./document.js";

type Subject = { readonly node: string };
type Input = Subject & { readonly input: string };
type Address = Subject & { readonly address: InvocationAddress };

export type CanvasCommand =
  | { readonly kind: "node.add"; readonly node: CanvasNode; readonly placement: CanvasPlacement }
  | (Subject & { readonly kind: "node.remove" })
  | (Subject & { readonly kind: "node.rename"; readonly name?: string })
  | (Subject & { readonly kind: "node.move"; readonly x: number; readonly y: number })
  | (Subject & { readonly kind: "node.resize"; readonly width?: number; readonly height?: number })
  | (Subject & { readonly kind: "node.set-recipe"; readonly recipe: CanvasRecipe })
  | (Subject & { readonly kind: "node.set-model"; readonly model: string })
  | (Subject & { readonly kind: "node.set-media"; readonly media: MediaReference })
  | (Input & { readonly kind: "input.set"; readonly binding: CanvasBinding })
  | (Input & { readonly kind: "input.clear" })
  | (Address & { readonly kind: "result.attach" | "result.detach" | "result.follow" })
  | (Subject & { readonly kind: "result.record"; readonly output: CanvasOutputRecord })
  | (Subject & { readonly kind: "result.remove"; readonly media: MediaReference })
  | (Subject & { readonly kind: "result.select"; readonly media: MediaReference })
  | (Subject & { readonly kind: "result.fail"; readonly failure: CanvasFailureRecord })
  | (Subject & { readonly kind: "result.clear" });

export type CanvasTransaction = { readonly expectedRevision: string; readonly commands: readonly CanvasCommand[] };

function readCommand(value: unknown): CanvasCommand {
  const command = record(value, "Canvas command");
  const kind = command.kind;
  const exact = (...fields: string[]) => record(command, "Canvas command", ["kind", "node", ...fields]);
  if (kind === "node.add") {
    exact("placement");
    return { kind, node: readNode(command.node), placement: readPlacement(command.placement) };
  }
  const node = identity(command.node, "Node id");
  switch (kind) {
    case "node.remove": exact(); return { kind, node };
    case "node.rename":
      exact("name");
      return { kind, node, ...(command.name === undefined ? {} : { name: text(command.name, "Node name") }) };
    case "node.move": exact("x", "y"); return { kind, node, x: number(command.x, "Position x"), y: number(command.y, "Position y") };
    case "node.resize":
      exact("width", "height");
      if ((command.width === undefined) !== (command.height === undefined)) throw new CanvasError("invalid-command", "Resize names both width and height, or neither.");
      return command.width === undefined ? { kind, node }
        : { kind, node, width: number(command.width, "Width"), height: number(command.height, "Height") };
    case "node.set-media": exact("media"); return { kind, node, media: readMediaReference(command.media) };
    case "node.set-model": exact("model"); return { kind, node, model: readModelId(command.model) };
    case "node.set-recipe": exact("recipe"); return { kind, node, recipe: readRecipe(command.recipe) };
    case "input.set":
      exact("input", "binding");
      return { kind, node, input: identity(command.input, "Input name"), binding: readBinding(command.binding) };
    case "input.clear": exact("input"); return { kind, node, input: identity(command.input, "Input name") };
    case "result.attach":
    case "result.follow":
    case "result.detach":
      exact("address"); return { kind, node, address: readAddress(command.address) };
    case "result.record":
      exact("output");
      return { kind, node, output: readOutputRecord(command.output) };
    case "result.remove":
      exact("media");
      return { kind, node, media: readMediaReference(command.media) };
    case "result.select":
      exact("media");
      return { kind, node, media: readMediaReference(command.media) };
    case "result.fail":
      exact("failure");
      return { kind, node, failure: readFailureRecord(command.failure) };
    case "result.clear": exact(); return { kind, node };
    default: throw new CanvasError("invalid-command", "Unknown Canvas command.");
  }
}

export function readCanvasTransaction(value: unknown): CanvasTransaction {
  const transaction = record(value, "Canvas transaction", ["expectedRevision", "commands"]);
  if (!Array.isArray(transaction.commands) || transaction.commands.length === 0) {
    throw new CanvasError("invalid-command", "A Canvas transaction requires commands.");
  }
  return { expectedRevision: text(transaction.expectedRevision, "Expected revision"), commands: transaction.commands.map(readCommand) };
}

function unlink(binding: CanvasBinding, node: string): CanvasBinding | undefined {
  const values = bindingValues(binding).filter(value => !("from" in value) || value.from.node !== node);
  return "items" in binding ? { items: values } : values[0];
}

export function applyCanvasCommands(document: CanvasDocument, commands: readonly CanvasCommand[]): CanvasDocument {
  const nodes = new Map(document.nodes.map(node => [node.id, node]));
  const layout = new Map(Object.entries(document.layout));
  const results = new Map(Object.entries(document.results));
  for (const command of commands) {
    if (command.kind === "node.add") {
      const node = command.node;
      if (nodes.has(node.id)) throw new CanvasError("duplicate-node", "Node " + node.id + " already exists.", { node: node.id });
      nodes.set(node.id, node);
      layout.set(node.id, command.placement);
      continue;
    }
    const id = command.node;
    const node = nodes.get(id);
    if (node === undefined) throw new CanvasError("missing-node", "Node " + id + " does not exist.", { node: id });
    switch (command.kind) {
      case "node.remove":
        nodes.delete(id);
        layout.delete(id);
        results.delete(id);
        for (const [key, item] of nodes) {
          if (!("recipe" in item)) continue;
          const inputs = Object.fromEntries(Object.entries(item.recipe.inputs).flatMap(([name, binding]) => {
            const next = unlink(binding, id);
            return next === undefined ? [] : [[name, next]];
          }));
          nodes.set(key, { ...item, recipe: { ...item.recipe, inputs } });
        }
        break;
      case "node.rename": {
        const { name: _name, ...rest } = node;
        nodes.set(id, command.name === undefined ? rest : { ...rest, name: command.name });
        break;
      }
      case "node.move": layout.set(id, { ...layout.get(id)!, x: command.x, y: command.y }); break;
      case "node.resize": {
        const { x, y } = layout.get(id)!;
        layout.set(id, command.width === undefined ? { x, y } : { x, y, width: command.width, height: command.height! });
        break;
      }
      case "node.set-media":
        if ("recipe" in node) throw new CanvasError("invalid-node", "This command needs a Media node.", { node: id });
        nodes.set(id, { ...node, media: command.media });
        break;
      case "node.set-recipe":
      case "node.set-model":
      case "input.set":
      case "input.clear": {
        if (!("recipe" in node)) throw new CanvasError("invalid-node", "This command needs a recipe node.", { node: id });
        if (command.kind === "node.set-recipe") nodes.set(id, { ...node, recipe: command.recipe });
        else if (command.kind === "node.set-model") nodes.set(id, { ...node, recipe: { ...node.recipe, model: command.model } });
        else {
          const inputs = new Map(Object.entries(node.recipe.inputs));
          if (command.kind === "input.set") inputs.set(command.input, command.binding);
          else inputs.delete(command.input);
          nodes.set(id, { ...node, recipe: { ...node.recipe, inputs: Object.fromEntries(inputs) } });
        }
        break;
      }
      default: {
        if (!("recipe" in node)) throw new CanvasError("invalid-node", "Results belong to a recipe node.", { node: id });
        const previous: CanvasResults = results.get(id) ?? {};
        let pending = previous.pending ?? [];
        let outputs = previous.outputs ?? [];
        let current = previous.current;
        let lastFailure = previous.lastFailure;
        if (command.kind === "result.attach") {
          if (!pending.some(address => sameAddress(command.address, address))) {
            pending = [...pending, command.address];
          }
          lastFailure = undefined;
        }
        if (command.kind === "result.detach") {
          pending = pending.filter(address => !sameAddress(command.address, address));
          if (current?.kind === "invocation" && sameAddress(command.address, current.address)) current = undefined;
        }
        if (command.kind === "result.follow") {
          current = { kind: "invocation", address: command.address };
          if (!pending.some(address => sameAddress(address, command.address))) pending = [...pending, command.address];
          lastFailure = undefined;
        }
        if (command.kind === "result.record") {
          const existingIndex = outputs.findIndex(item => sameMedia(item.media, command.output.media));
          if (existingIndex < 0) outputs = [...outputs, command.output];
          else outputs = outputs.map((item, idx) => idx === existingIndex ? { ...item, ...command.output } : item);
          lastFailure = undefined;
        }
        if (command.kind === "result.remove") {
          outputs = outputs.filter(item => !sameMedia(item.media, command.media));
          if (current?.kind === "media" && sameMedia(current.media, command.media)) current = undefined;
        }
        if (command.kind === "result.select") {
          current = { kind: "media", media: command.media };
          if (!outputs.some(item => sameMedia(item.media, command.media))) outputs = [...outputs, { media: command.media }];
          lastFailure = undefined;
        }
        if (command.kind === "result.fail") {
          lastFailure = command.failure;
        }
        if (command.kind === "result.clear") {
          current = undefined;
          lastFailure = undefined;
        }
        if (pending.length === 0 && outputs.length === 0 && current === undefined && lastFailure === undefined) results.delete(id);
        else results.set(id, {
          ...(pending.length === 0 ? {} : { pending }),
          ...(outputs.length === 0 ? {} : { outputs }),
          ...(current === undefined ? {} : { current }),
          ...(lastFailure === undefined ? {} : { lastFailure }),
        });
      }
    }
  }
  return readCanvas({ ...document, nodes: [...nodes.values()], layout: Object.fromEntries(layout), results: Object.fromEntries(results) });
}
