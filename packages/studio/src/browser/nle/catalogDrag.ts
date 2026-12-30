import type { NleStudioCatalogEntry } from "@hypit/nle/session/protocol";

export const catalogDragId = ({ kind, component, offering }: NleStudioCatalogEntry) =>
  `catalog:${kind}:${component}:${offering}`;

/**
 * Single frontend truth matching backend `process.materialize` (`target.kind === "stack"`):
 * edge-anchored animations cannot target an isolated `<stack>` without an explicit `activeRange`.
 */
export function isEdgeTimedProcessBlockedForStack(
  entry: Extract<NleStudioCatalogEntry, { readonly kind: "process" }>,
): boolean {
  return entry.edgeTimed === true;
}

export function canApplyCatalogProcessToStack(entry: NleStudioCatalogEntry | undefined): boolean {
  return entry !== undefined
    && entry.kind === "process"
    && entry.medium === "picture"
    && entry.scopes.includes("item")
    && !isEdgeTimedProcessBlockedForStack(entry);
}
