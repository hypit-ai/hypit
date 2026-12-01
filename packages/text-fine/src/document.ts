import type { NleTextNode } from "@hypit/nle-delivery";
import type { NleInspectorTextReplacement } from "@hypit/nle/surface";
import type { TextFineParameters } from "./types.js";

type TextRun = Extract<NleTextNode, { kind: "text" }>;
type Leaf = { readonly node: Exclude<NleTextNode, { kind: "group" }>; readonly start: number; readonly end: number };

const normalized = (text: string) => text.replace(/\r\n?/gu, "\n");

export function plainText(nodes: readonly NleTextNode[]): string {
  return nodes.map(node => node.kind === "text" ? normalized(node.text)
    : node.kind === "break" ? "\n" : plainText(node.children)).join("");
}

function textLeaves(nodes: readonly NleTextNode[], ids?: Set<string>): Leaf[] {
  const leaves: Leaf[] = [];
  let offset = 0;
  const visit = (node: NleTextNode) => {
    ids?.add(node.id);
    if (node.kind === "group") { node.children.forEach(visit); return; }
    const length = node.kind === "break" ? 1 : normalized(node.text).length;
    leaves.push({ node, start: offset, end: offset + length });
    offset += length;
  };
  nodes.forEach(visit);
  return leaves;
}

function replacementNodes(text: string, makeId: () => string, original?: TextRun): NleTextNode[] {
  const nodes: NleTextNode[] = [];
  let id = original?.id;
  for (const [index, line] of text.split("\n").entries()) {
    if (index > 0) nodes.push({ kind: "break", id: makeId() });
    if (line !== "") {
      nodes.push({ kind: "text", id: id ?? makeId(), text: line,
        ...(original?.style === undefined ? {} : { style: original.style }) });
      id = undefined;
    }
  }
  return nodes;
}

function replace(parameters: TextFineParameters, leaves: readonly Leaf[], edit: NleInspectorTextReplacement, makeId: () => string): TextFineParameters {
  const { start, end, text } = edit;
  const at = leaves.findIndex(leaf => leaf.end > start || leaf.start === start);
  const right = leaves[at];
  const left = leaves[at < 0 ? leaves.length - 1 : at - 1];
  const anchor = right?.node.kind === "text" ? right
    : left?.node.kind === "text" && left.end === start ? left : right;
  const byId = new Map(leaves.map(leaf => [leaf.node.id, leaf] as const));
  const revised = new Map<string, string[]>();
  const rewrite = (node: NleTextNode): NleTextNode[] => {
    if (node.kind === "group") {
      const children = node.children.flatMap(rewrite);
      return children.length === 0 ? [] : [{ ...node, children }];
    }
    const leaf = byId.get(node.id)!;
    const inserted = leaf === anchor ? text : "";
    const touches = leaf.start < end && leaf.end > start;
    if (node.kind === "break") return [...replacementNodes(inserted, makeId), ...(touches ? [] : [node])];
    if (!touches && inserted === "") return [node];
    const value = normalized(node.text);
    const updated = value.slice(0, Math.max(0, start - leaf.start)) + inserted + value.slice(Math.max(0, end - leaf.start));
    if (updated === value) return [node];
    const nodes = replacementNodes(updated, makeId, node);
    revised.set(node.id, nodes.flatMap(child => child.kind === "text" ? [child.id] : []));
    return nodes;
  };
  const children = parameters.children.flatMap(rewrite);
  if (anchor === undefined) children.push(...replacementNodes(text, makeId));
  if (children.length === 0) children.push({ kind: "text", id: makeId(), text: "" });
  const sequences = parameters.sequences?.flatMap(sequence => {
    if (sequence.nodes === undefined) return [sequence];
    const nodes = sequence.nodes.flatMap(id => revised.get(id) ?? [id]);
    return nodes.length === 0 ? [] : [{ ...sequence, nodes }];
  });
  return { ...parameters, children, ...(sequences === undefined ? {} : { sequences }) };
}

export function editTextFineDocument(parameters: TextFineParameters, before: unknown, replacements: unknown): TextFineParameters {
  if (before !== plainText(parameters.children) || !Array.isArray(replacements) || replacements.length === 0) {
    throw new Error("Fine Text content changed or its replacement is invalid.");
  }
  const ids = new Set<string>();
  let leaves = textLeaves(parameters.children, ids);
  let count = 0;
  const makeId = () => {
    let id: string;
    do id = `text-${++count}`; while (ids.has(id));
    ids.add(id);
    return id;
  };
  let edited = parameters;
  for (const replacement of replacements) {
    const length = leaves.at(-1)?.end ?? 0;
    if (replacement === null || typeof replacement !== "object" || !Number.isSafeInteger(replacement.start)
      || !Number.isSafeInteger(replacement.end) || replacement.start < 0 || replacement.end < replacement.start
      || replacement.end > length || typeof replacement.text !== "string" || replacement.text.includes("\r")) {
      throw new Error("Fine Text replacement range is invalid.");
    }
    edited = replace(edited, leaves, replacement, makeId);
    leaves = textLeaves(edited.children);
  }
  return edited;
}
