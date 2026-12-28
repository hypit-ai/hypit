import type { NleStudioCatalogEntry, NleStudioMediaEntry } from "@hypit/nle/session/protocol";

export type StudioCatalogTab =
  | "audio"
  | "component"
  | "text"
  | "effect"
  | "transition";

/** Deterministic `<project>/assets/packs/<packId>/<relPath>` destination written by `packs.adopt`. */
export function packAssetAdoptedPath(packId: string, relPath: string): string {
  const normalized = relPath.replaceAll("\\", "/").replace(/^\/+/u, "");
  return `assets/packs/${packId}/${normalized}`;
}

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
