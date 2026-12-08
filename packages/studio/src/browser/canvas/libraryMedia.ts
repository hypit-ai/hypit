import type { CanvasDocument } from "@hypit/canvas";
import type { ProjectMediaCatalogEntry, ProjectMediaLibraryFolder } from "@hypit/media/asset/service";
import { canvasT } from "./i18n.js";
import { values } from "./wiring.js";

export type PresentMediaEntry = Extract<ProjectMediaCatalogEntry, { readonly state: "available" | "missing"; readonly family: string }>;
export type AvailableMediaEntry = PresentMediaEntry;

export type LibraryMediaType = "image" | "video" | "audio";
export type LibraryFilter = "all" | LibraryMediaType;
export type LibrarySort = {
  readonly field: "adoptedAt" | "name" | "duration";
  readonly direction: "ascending" | "descending";
};

export type ExactTime = {
  readonly ticks: string;
  readonly timeBase: { readonly numerator: number; readonly denominator: number };
};

export function mediaSeconds(time: ExactTime): number {
  return Number(time.ticks) * time.timeBase.numerator / time.timeBase.denominator;
}

export function sampleTime(seconds: number): ExactTime {
  return { ticks: String(Math.round(seconds * 1_000_000)), timeBase: { numerator: 1, denominator: 1_000_000 } };
}

export function formatMediaDuration(time: ExactTime): string {
  const num = BigInt(time.ticks) * BigInt(time.timeBase.numerator);
  const den = BigInt(time.timeBase.denominator);
  const seconds = num < 0n ? 0n : (num + den / 2n) / den;
  const minutes = seconds / 60n;
  const parts = minutes < 60n ? [minutes, seconds % 60n] : [minutes / 60n, minutes % 60n, seconds % 60n];
  return parts.map(part => String(part).padStart(2, "0")).join(":");
}

export function compareExactTime(left: ExactTime, right: ExactTime): number {
  const a = BigInt(left.ticks) * BigInt(left.timeBase.numerator) * BigInt(right.timeBase.denominator);
  const b = BigInt(right.ticks) * BigInt(right.timeBase.numerator) * BigInt(left.timeBase.denominator);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function mediaFileLabel(entry: { readonly displayName: string; readonly fileExtension?: string }): string {
  const { displayName, fileExtension } = entry;
  return fileExtension === undefined || displayName.toLowerCase().endsWith(fileExtension.toLowerCase())
    ? displayName : displayName + fileExtension;
}

export function libraryMediaType(entry: PresentMediaEntry): LibraryMediaType | undefined {
  if (entry.picture?.kind === "constant") return "image";
  if (entry.picture?.kind === "signal") return "video";
  if (entry.mediaType.startsWith("image/")) return "image";
  if (entry.mediaType.startsWith("video/")) return "video";
  if (entry.audio || entry.mediaType.startsWith("audio/")) return "audio";
  return undefined;
}

export function libraryTypeLabel(type: LibraryMediaType): string {
  if (type === "image") return canvasT("media.images");
  if (type === "video") return canvasT("media.videos");
  return canvasT("media.audio");
}

export type FolderLocation = {
  readonly folder: ProjectMediaLibraryFolder;
  readonly trail: readonly ProjectMediaLibraryFolder[];
};

export function folderLocations(
  folders: readonly ProjectMediaLibraryFolder[],
  parents: readonly ProjectMediaLibraryFolder[] = [],
): FolderLocation[] {
  return folders.flatMap(folder => {
    const trail = [...parents, folder];
    return [{ folder, trail }, ...folderLocations(folder.folders, trail)];
  });
}

export function filterLibraryFolders(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly PresentMediaEntry[],
  filter: LibraryFilter,
): readonly ProjectMediaLibraryFolder[] {
  if (filter === "all" || folders.length === 0) return folders;
  const matching = new Set(entries.filter(entry => libraryMediaType(entry) === filter).map(entry => entry.reference.path));
  function containsMatch(folder: ProjectMediaLibraryFolder): boolean {
    return folder.assets.some(asset => matching.has(asset.path)) || folder.folders.some(containsMatch);
  }
  return folders.filter(containsMatch);
}

export type LibraryListItem =
  | { readonly kind: "folder"; readonly value: ProjectMediaLibraryFolder }
  | { readonly kind: "media"; readonly value: PresentMediaEntry };

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

function compareKnown<T>(left: T | undefined, right: T | undefined, compare: (a: T, b: T) => number, direction: number): number {
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  return direction * compare(left, right);
}

export function arrangeLibraryItems(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly PresentMediaEntry[],
  filter: LibraryFilter,
  sort: LibrarySort,
): LibraryListItem[] {
  const items: LibraryListItem[] = [
    ...folders.map(value => ({ kind: "folder" as const, value })),
    ...entries
      .filter(entry => filter === "all" || libraryMediaType(entry) === filter)
      .map(value => ({ kind: "media" as const, value })),
  ];
  const direction = sort.direction === "ascending" ? 1 : -1;
  return items.sort((left, right) => {
    const leftName = left.kind === "folder" ? left.value.name : left.value.displayName;
    const rightName = right.kind === "folder" ? right.value.name : right.value.displayName;
    const leftId = left.kind === "folder" ? left.value.id : left.value.reference.path;
    const rightId = right.kind === "folder" ? right.value.id : right.value.reference.path;
    const byName = collator.compare(leftName, rightName) || compareText(leftId, rightId);
    switch (sort.field) {
      case "adoptedAt": {
        const leftTime = left.kind === "folder" ? left.value.createdAt : left.value.adoptedAt;
        const rightTime = right.kind === "folder" ? right.value.createdAt : right.value.adoptedAt;
        return compareKnown(leftTime, rightTime, compareText, direction) || byName;
      }
      case "name":
        return direction * byName;
      case "duration": {
        const leftDuration = left.kind === "media" ? left.value.duration : undefined;
        const rightDuration = right.kind === "media" ? right.value.duration : undefined;
        return compareKnown(leftDuration, rightDuration, compareExactTime, direction) || byName;
      }
    }
  });
}

export function mediaUsedOnCanvas(board: CanvasDocument | undefined): Set<string> {
  const used = new Set<string>();
  if (!board) return used;
  for (const node of board.nodes) {
    if (!("recipe" in node)) {
      used.add(node.media.path);
    } else {
      for (const binding of Object.values(node.recipe.inputs)) {
        for (const item of values(binding)) {
          if ("media" in item) used.add(item.media.path);
        }
      }
    }
  }
  return used;
}
