import type { ProjectAssetReference } from "../index.js";

/** One real subdirectory inside `<project>/assets/`. */
export type ProjectAssetFolder = {
  /** Portable folder path relative to `assets/` (for example `"canvas"` or `"b-roll/day1"`). */
  readonly id: string;
  readonly name: string;
  readonly createdAt: string;
  readonly folders: readonly ProjectAssetFolder[];
  readonly assets: readonly ProjectAssetReference[];
};

/** Real filesystem directory tree projected from `<project>/assets/`. */
export type ProjectAssetFolderTree = {
  readonly folders: readonly ProjectAssetFolder[];
  readonly assets: readonly ProjectAssetReference[];
};
