import { randomUUID } from "node:crypto";
import {
  CanvasError,
  applyCanvasCommands,
  canvasActiveFields,
  canvasBindingValues,
  canvasDependsOn,
  canvasWires,
  identity,
  number,
  readInvocationId,
  readBinding,
  readMediaReference,
  readModelId,
  readNode,
  readPlacement,
  record,
  text,
  type CanvasBinding,
  type CanvasCommand,
  type CanvasDocument,
  type CanvasMedia,
  type CanvasNode,
  type CanvasRecipeNode,
  type CanvasSource,
  type CanvasValue,
  type CanvasWire,
  type CanvasWiringCatalog,
  type CanvasWiringModel,
} from "../index.js";
import type { CanvasModel } from "../node.js";
import {
  canvasInputCommand,
  connectCanvasNodes,
  disconnectCanvasWire,
  planCanvasReferenceReplacement,
} from "../wiring.js";
import type {
  CanvasNodeCreateConnection,
  CanvasNodeCreateSpec,
  CanvasReferenceReplacement,
  CanvasResourceMutation,
  CanvasStudioApplyStepResult,
  CanvasStudioOperation,
} from "./protocol.js";

export type CanvasOperateModel = CanvasWiringModel & {
  readonly constraints?: CanvasModel["constraints"];
};

export type CanvasOperateCatalog = CanvasWiringCatalog<CanvasOperateModel>;

export type PlannedCanvasOperation = {
  readonly commands: readonly CanvasCommand[];
  readonly ids?: readonly string[];
};

const roundCoord = (value: number) => Math.round(value * 100) / 100;

function nonNegativeInt(value: unknown, subject: string): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    throw new CanvasError("invalid-command", subject + " must be a non-negative integer.");
  }
  return value;
}

function readCanvasMedia(value: unknown): CanvasMedia {
  if (value !== "image" && value !== "video" && value !== "audio") {
    throw new CanvasError("invalid-command", "Recipe media must be image, video or audio.");
  }
  return value;
}

function readSingleValue(value: unknown): CanvasValue {
  const binding = readBinding(value);
  if ("items" in binding) {
    throw new CanvasError("invalid-command", "Expected a single Canvas value, not a list.");
  }
  return binding;
}

function readCreateSpec(value: unknown): CanvasNodeCreateSpec {
  const spec = record(value, "Canvas node spec");
  if (spec.kind === "media") {
    record(spec, "Canvas media node spec", ["kind", "media", "name"]);
    return {
      kind: "media",
      media: readMediaReference(spec.media),
      ...(spec.name === undefined ? {} : { name: text(spec.name, "Node name") }),
    };
  }
  if (spec.kind === "recipe") {
    record(spec, "Canvas recipe node spec", ["kind", "media", "model", "mode", "name"]);
    return {
      kind: "recipe",
      media: readCanvasMedia(spec.media),
      model: readModelId(spec.model),
      ...(spec.mode === undefined ? {} : { mode: text(spec.mode, "Model mode") }),
      ...(spec.name === undefined ? {} : { name: text(spec.name, "Node name") }),
    };
  }
  throw new CanvasError("invalid-command", "Unknown Canvas node spec kind.");
}

function readCreateConnection(value: unknown): CanvasNodeCreateConnection {
  const conn = record(value, "Canvas node connection");
  if (Object.hasOwn(conn, "source")) {
    record(conn, "Canvas node connection", ["source", "sourceHandle", "targetHandle"]);
    return {
      source: identity(conn.source, "Source node"),
      sourceHandle: identity(conn.sourceHandle, "Source handle"),
      targetHandle: identity(conn.targetHandle, "Target handle"),
    };
  }
  if (Object.hasOwn(conn, "target")) {
    record(conn, "Canvas node connection", ["target", "targetHandle", "sourceHandle"]);
    return {
      target: identity(conn.target, "Target node"),
      targetHandle: identity(conn.targetHandle, "Target handle"),
      sourceHandle: identity(conn.sourceHandle, "Source handle"),
    };
  }
  throw new CanvasError("invalid-command", "Canvas node connection requires source or target.");
}

function readSource(value: unknown): CanvasSource {
  const src = record(value, "Canvas source", ["node", "output"]);
  return {
    node: identity(src.node, "Source node"),
    output: identity(src.output, "Source output"),
  };
}

function readReplacement(value: unknown): CanvasReferenceReplacement {
  const rep = record(value, "Canvas reference replacement", ["from", "to"]);
  return { from: readSource(rep.from), to: readSource(rep.to) };
}

function readWire(value: unknown): CanvasWire {
  const wire = record(value, "Canvas wire", ["source", "target", "input", "index"]);
  return {
    source: readSource(wire.source),
    target: identity(wire.target, "Target node"),
    input: identity(wire.input, "Input name"),
    index: nonNegativeInt(wire.index, "Wire index"),
  };
}

function readResourceMutation(value: unknown): CanvasResourceMutation {
  const mutation = record(value, "Canvas resource mutation");
  switch (mutation.action) {
    case "set":
      record(mutation, "Canvas resource mutation", ["action", "value", "index"]);
      return {
        action: "set",
        value: readSingleValue(mutation.value),
        ...(mutation.index === undefined ? {} : { index: nonNegativeInt(mutation.index, "Resource index") }),
      };
    case "append":
    case "replace-all": {
      record(mutation, "Canvas resource mutation", ["action", "items"]);
      if (!Array.isArray(mutation.items)) {
        throw new CanvasError("invalid-command", "Resource items must be an array.");
      }
      return {
        action: mutation.action,
        items: mutation.items.map(readSingleValue),
      };
    }
    case "remove":
      record(mutation, "Canvas resource mutation", ["action", "index"]);
      return { action: "remove", index: nonNegativeInt(mutation.index, "Resource index") };
    case "reorder":
      record(mutation, "Canvas resource mutation", ["action", "from", "to"]);
      return {
        action: "reorder",
        from: nonNegativeInt(mutation.from, "Source index"),
        to: nonNegativeInt(mutation.to, "Target index"),
      };
    case "clear":
      record(mutation, "Canvas resource mutation", ["action"]);
      return { action: "clear" };
    default:
      throw new CanvasError("invalid-command", "Unknown Canvas resource mutation action.");
  }
}

function readUniqueNodeIds(value: unknown, subject: string): readonly string[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new CanvasError("invalid-command", subject + " must be a non-empty array of node IDs.");
  }
  const ids = value.map(item => identity(item, "Node ID"));
  const unique = [...new Set(ids)];
  if (unique.length !== ids.length) {
    throw new CanvasError("invalid-command", subject + " cannot contain duplicate node IDs.");
  }
  return unique;
}

export function readCanvasStudioOperation(value: unknown): CanvasStudioOperation {
  const op = record(value, "Canvas operation");
  const expectedRevision = op.expectedRevision === undefined
    ? undefined
    : text(op.expectedRevision, "Expected revision");
  const rev = expectedRevision === undefined ? {} : { expectedRevision };
  const exact = (...fields: string[]) => record(op, "Canvas operation", ["kind", "expectedRevision", ...fields]);

  switch (op.kind) {
    case "node.create": {
      exact("node", "placement", "connect");
      return {
        ...rev,
        kind: "node.create",
        node: readCreateSpec(op.node),
        placement: readPlacement(op.placement),
        ...(op.connect === undefined ? {} : { connect: readCreateConnection(op.connect) }),
      };
    }
    case "node.create-batch": {
      exact("items");
      if (!Array.isArray(op.items) || op.items.length === 0) {
        throw new CanvasError("invalid-command", "node.create-batch requires at least one item.");
      }
      return {
        ...rev,
        kind: "node.create-batch",
        items: op.items.map(entry => {
          const item = record(entry, "Canvas batch node item", ["node", "placement"]);
          return { node: readCreateSpec(item.node), placement: readPlacement(item.placement) };
        }),
      };
    }
    case "node.duplicate": {
      exact("nodes", "offset");
      const offset = record(op.offset, "Duplicate offset", ["x", "y"]);
      return {
        ...rev,
        kind: "node.duplicate",
        nodes: readUniqueNodeIds(op.nodes, "Duplicate nodes"),
        offset: { x: number(offset.x, "Offset x"), y: number(offset.y, "Offset y") },
      };
    }
    case "node.remove": {
      exact("nodes", "replacements", "onlyReplace");
      if (op.onlyReplace !== undefined && typeof op.onlyReplace !== "boolean") {
        throw new CanvasError("invalid-command", "onlyReplace must be a boolean.");
      }
      if (op.replacements !== undefined && !Array.isArray(op.replacements)) {
        throw new CanvasError("invalid-command", "replacements must be an array.");
      }
      return {
        ...rev,
        kind: "node.remove",
        nodes: readUniqueNodeIds(op.nodes, "Remove nodes"),
        ...(op.replacements === undefined ? {} : { replacements: op.replacements.map(readReplacement) }),
        ...(op.onlyReplace === undefined ? {} : { onlyReplace: op.onlyReplace }),
      };
    }
    case "node.rename": {
      exact("node", "name");
      return {
        ...rev,
        kind: "node.rename",
        node: identity(op.node, "Node ID"),
        ...(op.name === undefined ? {} : { name: text(op.name, "Node name") }),
      };
    }
    case "node.move-batch": {
      exact("moves");
      if (!Array.isArray(op.moves) || op.moves.length === 0) {
        throw new CanvasError("invalid-command", "node.move-batch requires at least one move.");
      }
      return {
        ...rev,
        kind: "node.move-batch",
        moves: op.moves.map(entry => {
          const move = record(entry, "Canvas node move", ["node", "x", "y"]);
          return {
            node: identity(move.node, "Node ID"),
            x: number(move.x, "Position x"),
            y: number(move.y, "Position y"),
          };
        }),
      };
    }
    case "node.resize": {
      exact("node", "width", "height");
      if ((op.width === undefined) !== (op.height === undefined)) {
        throw new CanvasError("invalid-command", "Resize names both width and height, or neither.");
      }
      return op.width === undefined
        ? { ...rev, kind: "node.resize", node: identity(op.node, "Node ID") }
        : {
            ...rev,
            kind: "node.resize",
            node: identity(op.node, "Node ID"),
            width: number(op.width, "Width"),
            height: number(op.height, "Height"),
          };
    }
    case "node.set-model": {
      exact("node", "model");
      return {
        ...rev,
        kind: "node.set-model",
        node: identity(op.node, "Node ID"),
        model: readModelId(op.model),
      };
    }
    case "node.set-media": {
      exact("node", "media");
      return {
        ...rev,
        kind: "node.set-media",
        node: identity(op.node, "Node ID"),
        media: readMediaReference(op.media),
      };
    }
    case "wire.connect": {
      exact("source", "sourceHandle", "target", "targetHandle");
      return {
        ...rev,
        kind: "wire.connect",
        source: identity(op.source, "Source node"),
        sourceHandle: identity(op.sourceHandle, "Source handle"),
        target: identity(op.target, "Target node"),
        targetHandle: identity(op.targetHandle, "Target handle"),
      };
    }
    case "wire.disconnect": {
      exact("wire");
      return { ...rev, kind: "wire.disconnect", wire: readWire(op.wire) };
    }
    case "input.set-value": {
      exact("node", "input", "value");
      const node = identity(op.node, "Node ID");
      const input = identity(op.input, "Input name");
      if (op.value === undefined) return { ...rev, kind: "input.set-value", node, input };
      const validated = readBinding({ value: op.value });
      if (!("value" in validated)) throw new CanvasError("invalid-command", "Invalid literal input value.");
      return { ...rev, kind: "input.set-value", node, input, value: validated.value };
    }
    case "input.set-resource": {
      exact("node", "input", "mutation");
      return {
        ...rev,
        kind: "input.set-resource",
        node: identity(op.node, "Node ID"),
        input: identity(op.input, "Input name"),
        mutation: readResourceMutation(op.mutation),
      };
    }
    case "result.select": {
      exact("node", "media");
      return {
        ...rev,
        kind: "result.select",
        node: identity(op.node, "Node ID"),
        media: readMediaReference(op.media),
      };
    }
    case "result.remove": {
      exact("node", "media");
      return {
        ...rev,
        kind: "result.remove",
        node: identity(op.node, "Node ID"),
        media: readMediaReference(op.media),
      };
    }
    case "result.follow":
    case "result.detach": {
      exact("node", "invocation");
      return {
        ...rev,
        kind: op.kind,
        node: identity(op.node, "Node ID"),
        invocation: readInvocationId(op.invocation),
      };
    }
    case "result.clear": {
      exact("node");
      return { ...rev, kind: "result.clear", node: identity(op.node, "Node ID") };
    }
    default:
      throw new CanvasError("invalid-command", "Unknown Canvas operation.");
  }
}

export function needsCatalogForCanvasOperation(operation: CanvasStudioOperation): boolean {
  return (operation.kind === "node.create" && operation.connect !== undefined)
    || (operation.kind === "node.remove" && (operation.replacements?.length ?? 0) > 0)
    || operation.kind === "wire.connect"
    || operation.kind === "input.set-resource";
}

function buildCreatedNode(id: string, spec: CanvasNodeCreateSpec): CanvasNode {
  const name = spec.name === undefined ? {} : { name: spec.name };
  if (spec.kind === "media") return readNode({ id, ...name, media: spec.media });
  return readNode({
    id,
    ...name,
    media: spec.media,
    recipe: {
      model: spec.model,
      inputs: spec.mode === undefined ? {} : { mode: { value: spec.mode } },
    },
  });
}

function clampMaxSumPartnerCommands(
  node: CanvasRecipeNode,
  model: CanvasOperateModel | undefined,
  inputName: string,
  nextCount: number,
): CanvasCommand[] {
  const commands: CanvasCommand[] = [];
  for (const rule of model?.constraints?.maxSum ?? []) {
    if (!rule.fields.includes(inputName)) continue;
    for (const partnerName of rule.fields) {
      if (partnerName === inputName) continue;
      const partnerField = model?.authoring.find(item => item.name === partnerName);
      if (partnerField?.kind !== "number") continue;
      const binding = node.recipe.inputs[partnerName];
      const current = binding && "value" in binding && typeof binding.value === "number"
        ? binding.value
        : typeof partnerField.default === "number" ? partnerField.default : 1;
      const maxAllowed = Math.max(partnerField.range?.[0] ?? 1, rule.limit - nextCount);
      if (current > maxAllowed) {
        commands.push(canvasInputCommand(node.id, partnerName, { value: maxAllowed }));
      }
    }
  }
  return commands;
}

export function planCanvasStudioOperation(
  document: CanvasDocument,
  operation: CanvasStudioOperation,
  catalog?: CanvasOperateCatalog,
  allocateId: () => string = () => "card-" + randomUUID(),
): PlannedCanvasOperation {
  switch (operation.kind) {
    case "node.create": {
      const id = allocateId();
      const node = buildCreatedNode(id, operation.node);
      const addCommand: CanvasCommand = { kind: "node.add", node, placement: operation.placement };
      if (operation.connect === undefined) {
        return { commands: [addCommand], ids: [id] };
      }
      if (catalog === undefined) {
        throw new CanvasError("invalid-command", "Catalog is required to connect a created node.");
      }
      const nextDocument = applyCanvasCommands(document, [addCommand]);
      const link = "source" in operation.connect
        ? {
            source: operation.connect.source,
            sourceHandle: operation.connect.sourceHandle,
            target: id,
            targetHandle: operation.connect.targetHandle,
          }
        : {
            source: id,
            sourceHandle: operation.connect.sourceHandle,
            target: operation.connect.target,
            targetHandle: operation.connect.targetHandle,
          };
      const connectCommand = connectCanvasNodes(nextDocument, catalog, link);
      if (connectCommand === undefined) {
        throw new CanvasError("invalid-binding", "Cannot connect created node to the specified port.");
      }
      const commands: CanvasCommand[] = [addCommand, connectCommand];
      if (connectCommand.kind === "input.set" && "items" in connectCommand.binding) {
        const targetNode = nextDocument.nodes.find(candidate => candidate.id === connectCommand.node);
        if (targetNode !== undefined && "recipe" in targetNode) {
          const model = catalog.models.find(candidate => candidate.id === targetNode.recipe.model);
          commands.push(...clampMaxSumPartnerCommands(targetNode, model, connectCommand.input, connectCommand.binding.items.length));
        }
      }
      return { commands, ids: [id] };
    }
    case "node.create-batch": {
      const ids: string[] = [];
      const commands: CanvasCommand[] = [];
      for (const item of operation.items) {
        const id = allocateId();
        ids.push(id);
        commands.push({
          kind: "node.add",
          node: buildCreatedNode(id, item.node),
          placement: item.placement,
        });
      }
      return { commands, ids };
    }
    case "node.duplicate": {
      const byId = new Map(document.nodes.map(node => [node.id, node]));
      const sources: CanvasNode[] = [];
      for (const id of operation.nodes) {
        const node = byId.get(id);
        if (node === undefined) {
          throw new CanvasError("missing-node", "Node " + id + " does not exist.", { node: id });
        }
        sources.push(node);
      }
      const copies = new Map(sources.map(node => [node.id, allocateId()]));
      const commands: CanvasCommand[] = sources.map(node => {
        const id = copies.get(node.id)!;
        const placement = document.layout[node.id]!;
        const copyNode: CanvasNode = !("recipe" in node)
          ? { ...node, id }
          : {
              ...node,
              id,
              recipe: {
                ...node.recipe,
                inputs: Object.fromEntries(Object.entries(node.recipe.inputs).map(([field, binding]) => {
                  const remap = (value: CanvasValue): CanvasValue =>
                    "from" in value
                      ? { ...value, from: { ...value.from, node: copies.get(value.from.node) ?? value.from.node } }
                      : value;
                  const nextBinding: CanvasBinding = "items" in binding
                    ? { items: binding.items.map(remap) }
                    : remap(binding);
                  return [field, nextBinding];
                })),
              },
            };
        return {
          kind: "node.add",
          node: copyNode,
          placement: {
            ...placement,
            x: roundCoord(placement.x + operation.offset.x),
            y: roundCoord(placement.y + operation.offset.y),
          },
        };
      });
      return { commands, ids: [...copies.values()] };
    }
    case "node.remove": {
      const existingIds = new Set(document.nodes.map(node => node.id));
      for (const id of operation.nodes) {
        if (!existingIds.has(id)) {
          throw new CanvasError("missing-node", "Node " + id + " does not exist.", { node: id });
        }
      }
      const replacementCommands = operation.replacements && operation.replacements.length > 0
        ? planCanvasReferenceReplacement(document, catalog!, operation.nodes, operation.replacements)
        : [];
      if (operation.onlyReplace === true) {
        if (replacementCommands.length === 0) {
          throw new CanvasError("invalid-command", "No downstream references matched for replacement.");
        }
        return { commands: replacementCommands };
      }
      return {
        commands: [
          ...replacementCommands,
          ...operation.nodes.map(node => ({ kind: "node.remove" as const, node })),
        ],
      };
    }
    case "node.rename":
      return {
        commands: [{
          kind: "node.rename",
          node: operation.node,
          ...(operation.name === undefined ? {} : { name: operation.name }),
        }],
      };
    case "node.move-batch":
      return {
        commands: operation.moves.map(move => ({
          kind: "node.move" as const,
          node: move.node,
          x: move.x,
          y: move.y,
        })),
      };
    case "node.resize":
      return {
        commands: [operation.width === undefined
          ? { kind: "node.resize", node: operation.node }
          : { kind: "node.resize", node: operation.node, width: operation.width, height: operation.height! }],
      };
    case "node.set-model":
      return { commands: [{ kind: "node.set-model", node: operation.node, model: operation.model }] };
    case "node.set-media":
      return { commands: [{ kind: "node.set-media", node: operation.node, media: operation.media }] };
    case "wire.connect": {
      if (catalog === undefined) {
        throw new CanvasError("invalid-command", "Catalog is required to connect ports.");
      }
      if (canvasDependsOn(canvasWires(document), operation.source, operation.target)) {
        throw new CanvasError("link-cycle", "Canvas links cannot form a cycle.", { node: operation.target });
      }
      const connectCommand = connectCanvasNodes(document, catalog, {
        source: operation.source,
        sourceHandle: operation.sourceHandle,
        target: operation.target,
        targetHandle: operation.targetHandle,
      });
      if (connectCommand === undefined) {
        throw new CanvasError("invalid-binding", "Cannot connect the specified ports.");
      }
      const commands: CanvasCommand[] = [connectCommand];
      if (connectCommand.kind === "input.set" && "items" in connectCommand.binding) {
        const targetNode = document.nodes.find(candidate => candidate.id === connectCommand.node);
        if (targetNode !== undefined && "recipe" in targetNode) {
          const model = catalog.models.find(candidate => candidate.id === targetNode.recipe.model);
          commands.push(...clampMaxSumPartnerCommands(targetNode, model, connectCommand.input, connectCommand.binding.items.length));
        }
      }
      return { commands };
    }
    case "wire.disconnect": {
      const disconnectCommand = disconnectCanvasWire(document, operation.wire);
      if (disconnectCommand === undefined) {
        throw new CanvasError("invalid-binding", "Wire does not exist on target node.");
      }
      return { commands: [disconnectCommand] };
    }
    case "input.set-value":
      return {
        commands: [operation.value === undefined
          ? { kind: "input.clear", node: operation.node, input: operation.input }
          : { kind: "input.set", node: operation.node, input: operation.input, binding: { value: operation.value } }],
      };
    case "input.set-resource": {
      const target = document.nodes.find(candidate => candidate.id === operation.node);
      if (target === undefined) {
        throw new CanvasError("missing-node", "Node " + operation.node + " does not exist.", { node: operation.node });
      }
      if (!("recipe" in target)) {
        throw new CanvasError("invalid-node", "Resource inputs belong to a recipe node.", { node: operation.node });
      }
      const model = catalog?.models.find(candidate => candidate.id === target.recipe.model);
      const field = model === undefined ? undefined : canvasActiveFields(target, model).find(candidate => candidate.name === operation.input);
      const existing = target.recipe.inputs[operation.input];
      const previous = canvasBindingValues(existing);
      const isList = field !== undefined ? field.kind === "resources" : (existing !== undefined && "items" in existing);
      const maxItems = field?.kind === "resources" ? field.maxItems : undefined;
      const mutation = operation.mutation;

      let primary: CanvasCommand;
      let nextCount = 0;

      switch (mutation.action) {
        case "set": {
          if (isList) {
            const next = [...previous];
            const index = mutation.index ?? next.length;
            if (index > next.length) {
              throw new CanvasError("invalid-command", "Resource index is out of range.", { node: target.id, input: operation.input });
            }
            next[index] = mutation.value;
            if (maxItems !== undefined && next.length > maxItems) {
              throw new CanvasError("invalid-binding", "Too many resource references.", { node: target.id, input: operation.input });
            }
            nextCount = next.length;
            primary = canvasInputCommand(target.id, operation.input, { items: next });
          } else {
            nextCount = 1;
            primary = canvasInputCommand(target.id, operation.input, mutation.value);
          }
          break;
        }
        case "append": {
          if (mutation.items.length === 0) {
            throw new CanvasError("invalid-command", "Append requires at least one resource.", { node: target.id, input: operation.input });
          }
          if (isList) {
            const next = [...previous, ...mutation.items];
            if (maxItems !== undefined && next.length > maxItems) {
              throw new CanvasError("invalid-binding", "Too many resource references.", { node: target.id, input: operation.input });
            }
            nextCount = next.length;
            primary = canvasInputCommand(target.id, operation.input, { items: next });
          } else {
            if (mutation.items.length > 1) {
              throw new CanvasError("invalid-binding", "Single resource field accepts only one item.", { node: target.id, input: operation.input });
            }
            nextCount = 1;
            primary = canvasInputCommand(target.id, operation.input, mutation.items[0]!);
          }
          break;
        }
        case "replace-all": {
          if (isList) {
            if (maxItems !== undefined && mutation.items.length > maxItems) {
              throw new CanvasError("invalid-binding", "Too many resource references.", { node: target.id, input: operation.input });
            }
            nextCount = mutation.items.length;
            primary = canvasInputCommand(target.id, operation.input, mutation.items.length > 0 ? { items: mutation.items } : undefined);
          } else {
            if (mutation.items.length > 1) {
              throw new CanvasError("invalid-binding", "Single resource field accepts at most one item.", { node: target.id, input: operation.input });
            }
            nextCount = mutation.items.length;
            primary = canvasInputCommand(target.id, operation.input, mutation.items[0]);
          }
          break;
        }
        case "remove": {
          if (isList) {
            if (mutation.index >= previous.length) {
              throw new CanvasError("invalid-command", "Resource index is out of range.", { node: target.id, input: operation.input });
            }
            const next = previous.filter((_, index) => index !== mutation.index);
            nextCount = next.length;
            primary = canvasInputCommand(target.id, operation.input, next.length > 0 ? { items: next } : undefined);
          } else {
            nextCount = 0;
            primary = canvasInputCommand(target.id, operation.input, undefined);
          }
          break;
        }
        case "reorder": {
          if (!isList) {
            throw new CanvasError("invalid-command", "Reorder requires a multi-resource input.", { node: target.id, input: operation.input });
          }
          if (mutation.from >= previous.length || mutation.to >= previous.length) {
            throw new CanvasError("invalid-command", "Reorder index is out of range.", { node: target.id, input: operation.input });
          }
          const next = [...previous];
          const [moved] = next.splice(mutation.from, 1);
          next.splice(mutation.to, 0, moved!);
          nextCount = next.length;
          primary = canvasInputCommand(target.id, operation.input, { items: next });
          break;
        }
        case "clear": {
          nextCount = 0;
          primary = canvasInputCommand(target.id, operation.input, undefined);
          break;
        }
      }

      const clamps = clampMaxSumPartnerCommands(target, model, operation.input, nextCount);
      return { commands: [primary, ...clamps] };
    }
    case "result.select":
      return { commands: [{ kind: "result.select", node: operation.node, media: operation.media }] };
    case "result.remove":
      return { commands: [{ kind: "result.remove", node: operation.node, media: operation.media }] };
    case "result.follow":
      return { commands: [{ kind: "result.follow", node: operation.node, invocation: operation.invocation }] };
    case "result.detach":
      return { commands: [{ kind: "result.detach", node: operation.node, invocation: operation.invocation }] };
    case "result.clear":
      return { commands: [{ kind: "result.clear", node: operation.node }] };
  }
}

export type ParsedCanvasApplyRequest = {
  readonly expectedRevision?: string;
  readonly operations: readonly CanvasStudioOperation[];
};

export function readCanvasStudioApplyRequest(value: unknown): ParsedCanvasApplyRequest {
  if (Array.isArray(value)) {
    if (value.length === 0) {
      throw new CanvasError("invalid-command", "Canvas apply requires at least one operation.");
    }
    return { operations: value.map(readCanvasStudioOperation) };
  }
  const envelope = record(value, "Canvas apply request");
  if (Object.hasOwn(envelope, "operations")) {
    record(envelope, "Canvas apply request", ["expectedRevision", "operations"]);
    if (!Array.isArray(envelope.operations) || envelope.operations.length === 0) {
      throw new CanvasError("invalid-command", "Canvas apply requires a non-empty operations array.");
    }
    const expectedRevision = envelope.expectedRevision === undefined
      ? undefined
      : text(envelope.expectedRevision, "Expected revision");
    return {
      ...(expectedRevision === undefined ? {} : { expectedRevision }),
      operations: envelope.operations.map(readCanvasStudioOperation),
    };
  }
  const single = readCanvasStudioOperation(envelope);
  return {
    ...(single.expectedRevision === undefined ? {} : { expectedRevision: single.expectedRevision }),
    operations: [single],
  };
}

export type PlannedCanvasBatch = {
  readonly commands: readonly CanvasCommand[];
  readonly steps: readonly CanvasStudioApplyStepResult[];
  readonly ids: readonly string[];
};

export function planCanvasStudioBatch(
  document: CanvasDocument,
  operations: readonly CanvasStudioOperation[],
  catalog?: CanvasOperateCatalog,
  allocateId: () => string = () => "card-" + randomUUID(),
): PlannedCanvasBatch {
  let working = document;
  const commands: CanvasCommand[] = [];
  const steps: CanvasStudioApplyStepResult[] = [];
  const ids: string[] = [];

  for (let index = 0; index < operations.length; index++) {
    const operation = operations[index]!;
    const planned = planCanvasStudioOperation(working, operation, catalog, allocateId);
    working = applyCanvasCommands(working, planned.commands);
    commands.push(...planned.commands);
    if (planned.ids !== undefined) ids.push(...planned.ids);
    steps.push({
      index,
      kind: operation.kind,
      commands: planned.commands.length,
      ...(planned.ids === undefined ? {} : { ids: planned.ids }),
    });
  }

  return { commands, steps, ids };
}
