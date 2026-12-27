import type { ProjectAssetFolder } from "@hypit/media/asset/service";
import type { NleStudioMediaEntry } from "@hypit/nle/session/protocol";
import {
  arrangeLibraryItemsBySort,
  filterLibraryFoldersByType,
  type LibraryEntryAccessors,
  type SharedLibraryListItem,
  type SharedLibrarySort,
} from "../shared/library-media.js";

/** NLE Media Library hosts strictly audiovisual assets (`image` / `video` / `audio`). */
export type LibraryMediaType = "image" | "video" | "audio";
export type LibraryFilter = "all" | LibraryMediaType;
export type LibrarySort = SharedLibrarySort;

export function libraryMediaType(entry: NleStudioMediaEntry): LibraryMediaType | undefined {
  if (entry.pictureKind === "constant") return "image";
  if (entry.pictureKind === "signal") return "video";
  if (entry.kind === "audio") return "audio";
  return undefined;
}

const nleAccessors: LibraryEntryAccessors<NleStudioMediaEntry, LibraryMediaType> = {
  id: entry => entry.id,
  name: entry => entry.name,
  adoptedAt: entry => entry.adoptedAt,
  duration: entry => entry.duration,
  mediaType: libraryMediaType,
};

function folderHasAnyAsset(folder: ProjectAssetFolder): boolean {
  return folder.assets.length > 0 || folder.folders.some(folderHasAnyAsset);
}

function folderHasAudiovisualAsset(folder: ProjectAssetFolder, avIds: ReadonlySet<string>): boolean {
  return folder.assets.some(asset => avIds.has(asset.path))
    || folder.folders.some(child => folderHasAudiovisualAsset(child, avIds));
}

export function filterLibraryFolders(
  folders: readonly ProjectAssetFolder[],
  entries: readonly NleStudioMediaEntry[],
  filter: LibraryFilter,
): readonly ProjectAssetFolder[] {
  const avEntries = entries.filter(entry => libraryMediaType(entry) !== undefined);
  if (filter !== "all") {
    return filterLibraryFoldersByType(folders, avEntries, filter, nleAccessors);
  }
  const avIds = new Set(avEntries.map(entry => entry.id));
  // Keep genuinely empty user folders and folders containing audiovisual media; hide pure production-asset folders (e.g. fonts/, packs/*/luts/).
  return folders.filter(folder => !folderHasAnyAsset(folder) || folderHasAudiovisualAsset(folder, avIds));
}

export function arrangeLibraryItems(
  folders: readonly ProjectAssetFolder[],
  entries: readonly NleStudioMediaEntry[],
  filter: LibraryFilter,
  sort: LibrarySort,
): SharedLibraryListItem<NleStudioMediaEntry>[] {
  const avEntries = entries.filter(entry => libraryMediaType(entry) !== undefined);
  return arrangeLibraryItemsBySort(folders, avEntries, filter, sort, nleAccessors);
}
