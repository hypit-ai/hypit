import { compareExactTemporalValues, type ExactTemporalValue } from "@hypit/temporal/algebra";
import type { ProjectMediaLibraryFolder } from "@hypit/media/asset/service";

export type SharedLibrarySort = {
  readonly field: "adoptedAt" | "name" | "duration";
  readonly direction: "ascending" | "descending";
};

export type SharedLibraryListItem<Entry> =
  | { readonly kind: "folder"; readonly value: ProjectMediaLibraryFolder }
  | { readonly kind: "media"; readonly value: Entry };

export type LibraryEntryAccessors<Entry, MediaType extends string> = {
  readonly id: (entry: Entry) => string;
  readonly name: (entry: Entry) => string;
  readonly adoptedAt: (entry: Entry) => string | undefined;
  readonly duration: (entry: Entry) => ExactTemporalValue | undefined;
  readonly mediaType: (entry: Entry) => MediaType | undefined;
};

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const compareText = (left: string, right: string) => left < right ? -1 : left > right ? 1 : 0;

function compareKnown<T>(left: T | undefined, right: T | undefined, compare: (a: T, b: T) => number, direction: number): number {
  if (left === undefined) return right === undefined ? 0 : 1;
  if (right === undefined) return -1;
  return direction * compare(left, right);
}

/** Recursively retain folders that contain at least one asset matching `filter`. */
export function filterLibraryFoldersByType<Entry, MediaType extends string>(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly Entry[],
  filter: "all" | MediaType,
  accessors: Pick<LibraryEntryAccessors<Entry, MediaType>, "id" | "mediaType">,
): readonly ProjectMediaLibraryFolder[] {
  if (filter === "all" || folders.length === 0) return folders;
  const matching = new Set(entries.filter(entry => accessors.mediaType(entry) === filter).map(accessors.id));
  function containsMatch(folder: ProjectMediaLibraryFolder): boolean {
    return folder.assets.some(asset => matching.has(asset.path)) || folder.folders.some(containsMatch);
  }
  return folders.filter(containsMatch);
}

/** Single-owner sorting & filtering for Media Library folders and entries across NLE and Canvas. */
export function arrangeLibraryItemsBySort<Entry, MediaType extends string>(
  folders: readonly ProjectMediaLibraryFolder[],
  entries: readonly Entry[],
  filter: "all" | MediaType,
  sort: SharedLibrarySort,
  accessors: LibraryEntryAccessors<Entry, MediaType>,
): SharedLibraryListItem<Entry>[] {
  const items: SharedLibraryListItem<Entry>[] = [
    ...folders.map(value => ({ kind: "folder" as const, value })),
    ...entries
      .filter(entry => filter === "all" || accessors.mediaType(entry) === filter)
      .map(value => ({ kind: "media" as const, value })),
  ];
  const direction = sort.direction === "ascending" ? 1 : -1;
  return items.sort((left, right) => {
    const leftName = left.kind === "folder" ? left.value.name : accessors.name(left.value);
    const rightName = right.kind === "folder" ? right.value.name : accessors.name(right.value);
    const leftId = left.kind === "folder" ? left.value.id : accessors.id(left.value);
    const rightId = right.kind === "folder" ? right.value.id : accessors.id(right.value);
    const byName = collator.compare(leftName, rightName) || compareText(leftId, rightId);
    switch (sort.field) {
      case "adoptedAt": {
        const leftTime = left.kind === "folder" ? left.value.createdAt : accessors.adoptedAt(left.value);
        const rightTime = right.kind === "folder" ? right.value.createdAt : accessors.adoptedAt(right.value);
        return compareKnown(leftTime, rightTime, compareText, direction) || byName;
      }
      case "name":
        return direction * byName;
      case "duration": {
        const leftDuration = left.kind === "media" ? accessors.duration(left.value) : undefined;
        const rightDuration = right.kind === "media" ? accessors.duration(right.value) : undefined;
        return compareKnown(leftDuration, rightDuration, compareExactTemporalValues, direction) || byName;
      }
    }
  });
}
