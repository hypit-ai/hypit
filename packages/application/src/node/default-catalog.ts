import { readFileSync } from "node:fs";
import type { GlobalLibraryCatalogIndex } from "../types.js";

const defaultCatalogJsonUrl = new URL("../../catalog/index.json", import.meta.url);

/**
 * App-shipped default `catalog/index.json` snapshot covering the 5 pre-installed
 * baseline standard library packages for first-launch offline use.
 *
 * Remote CDN `catalog/index.json` and local disk `catalog-cache/index.json`
 * supersede this snapshot identically with zero bundled special-casing.
 */
export const defaultGlobalLibraryCatalogSnapshot: GlobalLibraryCatalogIndex = JSON.parse(
  readFileSync(defaultCatalogJsonUrl, "utf8"),
) as GlobalLibraryCatalogIndex;
