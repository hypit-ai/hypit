import type { PictureGraphNode } from '@hypit/picture-program';
import { compilationGraphChanges } from './graph-changes.js';
import { pictureInputs } from './picture.js';
import type { CompilationGraph } from './types.js';
export type CachedPictureSubgraph = {
  readonly root: string;
  readonly nodes: Readonly<Record<string, PictureGraphNode>>;
};
type Index = {
  graph: CompilationGraph;
  parents: Map<string, Set<string>>;
  uses: Map<string, Set<string>>;
};
type RecordValue = {
  readonly graph: string;
  readonly node: string;
  readonly clock: string;
  readonly context: string;
  readonly subgraph: CachedPictureSubgraph;
};
/** Retained sampled subtrees. A changed node invalidates its consumers; child context closes density and clock dependencies. */
export class NlePictureSamplingCache {
  readonly #indices = new Map<string, Index>();
  readonly #records = new Map<string, RecordValue>();
  readonly #dirty = new Map<string, Set<string>>();
  #index(graph: CompilationGraph): void {
    if (this.#indices.has(graph.id))
      return;
    const parents = new Map<string, Set<string>>(), uses = new Map<string, Set<string>>();
    for (const [id, node] of Object.entries(graph.picture?.nodes ?? {})) {
      for (const input of pictureInputs(node)) {
        const values = parents.get(input) ?? new Set();
        values.add(id);
        parents.set(input, values);
      }
      const occ = node.kind === 'use'
        ? node.occurrence
        : (node.kind === 'shader' || node.kind === 'canvas')
          ? node.sourceOccurrence
          : undefined;
      if (occ !== undefined) {
        const values = uses.get(occ) ?? new Set();
        values.add(id);
        uses.set(occ, values);
      }
      if (node.kind === 'composition')
        this.#index(node.child);
    }
    this.#indices.set(graph.id, { graph, parents, uses });
  }
  begin(graph: CompilationGraph): void {
    this.#dirty.clear();
    const update = (next: CompilationGraph): boolean => {
      const index = this.#indices.get(next.id);
      if (index === undefined)
        return false;
      if (index.graph === next)
        return true;
      const nodes = new Set<string>(), occurrences = new Set<string>();
      let cursor = next;
      for (let count = 0; cursor !== index.graph && count < 256; count++) {
        const delta = compilationGraphChanges(cursor);
        if (delta === undefined)
          return false;
        for (const id of delta.nodes)
          nodes.add(id);
        for (const id of delta.occurrences)
          occurrences.add(id);
        cursor = delta.previous;
      }
      if (cursor !== index.graph)
        return false;
      const dirty = new Set(nodes);
      for (const id of occurrences)
        for (const use of index.uses.get(id) ?? [])
          dirty.add(use);
      for (const id of dirty)
        for (const parent of index.parents.get(id) ?? [])
          dirty.add(parent);
      for (const id of nodes) {
        const old = index.graph.picture?.nodes[id], node = next.picture?.nodes[id];
        if (old !== undefined)
          for (const input of pictureInputs(old)) {
            const values = index.parents.get(input);
            values?.delete(id);
            if (values?.size === 0)
              index.parents.delete(input);
          }
        const oldOcc = old?.kind === 'use'
          ? old.occurrence
          : (old?.kind === 'shader' || old?.kind === 'canvas')
            ? old.sourceOccurrence
            : undefined;
        if (oldOcc !== undefined) {
          const values = index.uses.get(oldOcc);
          values?.delete(id);
          if (values?.size === 0)
            index.uses.delete(oldOcc);
        }
        if (node !== undefined)
          for (const input of pictureInputs(node)) {
            const values = index.parents.get(input) ?? new Set();
            values.add(id);
            index.parents.set(input, values);
          }
        const nextOcc = node?.kind === 'use'
          ? node.occurrence
          : (node?.kind === 'shader' || node?.kind === 'canvas')
            ? node.sourceOccurrence
            : undefined;
        if (nextOcc !== undefined) {
          const values = index.uses.get(nextOcc) ?? new Set();
          values.add(id);
          index.uses.set(nextOcc, values);
        }
        if (node?.kind === 'composition' && !update(node.child))
          return false;
      }
      for (const id of dirty)
        for (const parent of index.parents.get(id) ?? [])
          dirty.add(parent);
      for (const [key, record] of this.#records)
        if (record.graph === next.id && dirty.has(record.node))
          this.#records.delete(key);
      this.#dirty.set(next.id, dirty);
      index.graph = next;
      return true;
    };
    if (!update(graph)) {
      this.#indices.clear();
      this.#records.clear();
      this.#dirty.clear();
      this.#index(graph);
    }
  }
  retain(ids: ReadonlySet<string>): void {
    for (const key of this.#records.keys())
      if (!ids.has(key))
        this.#records.delete(key);
  }
  sample(
    graph: CompilationGraph,
    node: string,
    key: string,
    clock: string,
    context: string,
    create: () => CachedPictureSubgraph,
    isConsistent?: (value: CachedPictureSubgraph) => boolean,
  ): { readonly value: CachedPictureSubgraph; readonly cached: boolean } {
    const old = this.#records.get(key);
    if (old !== undefined && old.graph === graph.id && old.node === node && old.clock === clock
      && old.context === context && !this.#dirty.get(graph.id)?.has(node)
      && (isConsistent === undefined || isConsistent(old.subgraph))) {
      return { value: old.subgraph, cached: true };
    }
    const subgraph = create();
    this.#records.set(key, { graph: graph.id, node, clock, context, subgraph });
    return { value: subgraph, cached: false };
  }
}
