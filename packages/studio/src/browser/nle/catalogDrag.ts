import type { NleStudioCatalogEntry, NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import { packAssetAdoptedPath } from "@hypit/project";

export { packAssetAdoptedPath };

export type StudioCatalogTab =
  | "audio"
  | "component"
  | "text"
  | "effect"
  | "transition";

export function findAdoptedPackAsset(
  entries: readonly NleStudioMediaEntry[],
  packId: string,
  relPath: string,
): NleStudioMediaEntry | undefined {
  const expected = packAssetAdoptedPath(packId, relPath);
  return entries.find(entry => entry.state === "available" && entry.id === expected);
}

export const catalogDragId = ({ kind, package: packageName, offering }: NleStudioCatalogEntry) =>
  `catalog:${kind}:${packageName}:${offering}`;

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
