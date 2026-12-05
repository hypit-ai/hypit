import { readFileSync } from "node:fs";

/** The Hypit distribution release this module belongs to, from the root package manifest. */
export const hypitRelease: string = (JSON.parse(
  readFileSync(new URL("../package.json", import.meta.url), "utf8"),
) as { readonly version: string }).version;
