import { createHash } from "node:crypto";
import { extname } from "node:path";
import type { ProjectFiles } from "@hypit/project";
import type { ResolveNleFontAsset } from "./text.js";

const fontMediaTypes: Readonly<Record<string, string>> = {
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
};

/**
 * Resolve bound `<asset-input>` project font assets (`.ttf` / `.otf` / `.woff` / `.woff2`) into
 * cache-tracked `PictureVisualDependency` font faces.
 */
export function createProjectFontAssetResolver(files: ProjectFiles): ResolveNleFontAsset {
  const cache = new Map<string, ReturnType<ResolveNleFontAsset>>();
  return (asset, weight, style) => {
    if (asset.kind !== "font") {
      throw new Error(`Expected a font project asset, got "${asset.kind}" (${asset.reference.path}).`);
    }
    if (!Number.isSafeInteger(weight) || weight < 1 || weight > 1000
      || !["normal", "italic", "oblique"].includes(style)) {
      throw new Error(`Invalid font weight or style for ${asset.reference.path}.`);
    }
    const path = asset.reference.path;
    const key = JSON.stringify([path, weight, style]);
    const previous = cache.get(key);
    if (previous !== undefined) {
      files.resolve(path);
      return previous;
    }
    const { address, size } = files.resolve(path);
    const mediaType = fontMediaTypes[extname(address).toLowerCase()];
    if (mediaType === undefined) {
      throw new Error(`Font asset ${path} must be a WOFF, WOFF2, TTF, or OTF file.`);
    }
    const family = "hypit-font-" + createHash("sha256").update(key).digest("hex");
    const output: ReturnType<ResolveNleFontAsset> = {
      family,
      dependencies: [{
        kind: "font",
        id: `${family}-0`,
        resource: { address, mediaType, size },
        family,
        weight: String(weight),
        style,
      }],
    };
    cache.set(key, output);
    return output;
  };
}
