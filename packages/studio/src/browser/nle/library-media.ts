import type { ProjectMediaLibraryFolder } from "@hypit/media/asset/service";
import type { NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import {
  arrangeLibraryItemsBySort,
  filterLibraryFoldersByType,
  type LibraryEntryAccessors,
  type SharedLibraryListItem,
  type SharedLibrarySort,
} from "../shared/library-media.js";

export type LibraryMediaType = "image" | "video" | "audio" | "lut" | "font" | "lottie" | "model-3d" | "data";
export type LibraryFilter = "all" | LibraryMediaType;
export type LibrarySort = SharedLibrarySort;

export function libraryMediaType(entry: NleStudioMediaEntry): LibraryMediaType | undefined {
  if (entry.pictureKind === "constant") return "image";
  if (entry.pictureKind === "signal") return "video";
  if (entry.kind === "audio") return "audio";
  if (entry.kind === "lut" || entry.kind === "font" || entry.kind === "lottie" || entry.kind === "model-3d" || entry.kind === "data") {
    return entry.kind;
  }
  return undefined;
}

const nleAccessors: LibraryEntryAccessors<NleStudioMediaEntry, LibraryMediaType> = {
  id: entry => entry.id,
  name: entry => entry.name,
  adoptedAt: entry => entry.adoptedAt,
  duration: entry => entry.duration,
  mediaType: libraryMediaType,
};

export function filterLibraryFolders(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly NleStudioMediaEntry[],
  filter: LibraryFilter,
): readonly ProjectMediaLibraryFolder[] {
  return filterLibraryFoldersByType(folders, entries, filter, nleAccessors);
}

export function arrangeLibraryItems(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly NleStudioMediaEntry[],
  filter: LibraryFilter,
  sort: LibrarySort,
): SharedLibraryListItem<NleStudioMediaEntry>[] {
  return arrangeLibraryItemsBySort(folders, entries, filter, sort, nleAccessors);
}
