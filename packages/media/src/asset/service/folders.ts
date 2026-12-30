import type { ProjectAssetReference } from "../index.js";

/** One real subdirectory inside `<project>/assets/`. */
export type ProjectAssetFolder = {
  /** Project-relative folder path (for example `"assets/canvas"` or `"assets/b-roll/day1"`). */
  readonly path: string;
  readonly name: string;
  readonly createdAt: string;
  readonly folders: readonly ProjectAssetFolder[];
  readonly assets: readonly ProjectAssetReference[];
};

/** Real filesystem directory tree projected from `<project>/assets/`. */
export type ProjectAssetFolderTree = {
  /** Project-relative path of the collection root (for example `"assets"`). */
  readonly path: string;
  readonly folders: readonly ProjectAssetFolder[];
  readonly assets: readonly ProjectAssetReference[];
};
