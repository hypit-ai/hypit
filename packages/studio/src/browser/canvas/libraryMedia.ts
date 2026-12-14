import { compareExactTemporalValues } from "@hypit/temporal/algebra";
import type { CanvasDocument } from "@hypit/canvas";
import type { ProjectMediaCatalogEntry, ProjectMediaLibraryFolder } from "@hypit/media/asset/service";
import {
  arrangeLibraryItemsBySort,
  filterLibraryFoldersByType,
  type LibraryEntryAccessors,
  type SharedLibraryListItem,
  type SharedLibrarySort,
} from "../shared/library-media.js";
import { canvasT } from "./i18n.js";
import { values } from "@hypit/canvas/board";

export type PresentMediaEntry = Extract<ProjectMediaCatalogEntry, { readonly state: "available" | "missing"; readonly family: string }>;
export type AvailableMediaEntry = PresentMediaEntry;

export type LibraryMediaType = "image" | "video" | "audio";
export type LibraryFilter = "all" | LibraryMediaType;
export type LibrarySort = SharedLibrarySort;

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
  return compareExactTemporalValues(left, right);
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

const canvasAccessors: LibraryEntryAccessors<PresentMediaEntry, LibraryMediaType> = {
  id: entry => entry.reference.path,
  name: entry => entry.displayName,
  adoptedAt: entry => entry.adoptedAt,
  duration: entry => entry.duration,
  mediaType: libraryMediaType,
};

export function filterLibraryFolders(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly PresentMediaEntry[],
  filter: LibraryFilter,
): readonly ProjectMediaLibraryFolder[] {
  return filterLibraryFoldersByType(folders, entries, filter, canvasAccessors);
}

export type LibraryListItem = SharedLibraryListItem<PresentMediaEntry>;

export function arrangeLibraryItems(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly PresentMediaEntry[],
  filter: LibraryFilter,
  sort: LibrarySort,
): LibraryListItem[] {
  return arrangeLibraryItemsBySort(folders, entries, filter, sort, canvasAccessors);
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
