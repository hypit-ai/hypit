import type { CompilationGraph } from "./types.js";

export type CompilationGraphChanges = {
  readonly previous: CompilationGraph;
  readonly nodes: ReadonlySet<string>;
  readonly occurrences: ReadonlySet<string>;
  readonly placements?: boolean;
};
const changes = new WeakMap<CompilationGraph, Omit<CompilationGraphChanges, "previous"> & { readonly previous: WeakRef<CompilationGraph> }>();
export function recordCompilationGraphChanges(graph: CompilationGraph, value: CompilationGraphChanges): void {
  changes.set(graph, { ...value, previous: new WeakRef(value.previous) });
}
export function compilationGraphChanges(graph: CompilationGraph): CompilationGraphChanges | undefined {
  const value = changes.get(graph), previous = value?.previous.deref();
  return previous === undefined || value === undefined ? undefined : { ...value, previous };
}
