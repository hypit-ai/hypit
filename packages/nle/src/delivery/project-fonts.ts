import { createHash } from "node:crypto";
import { readFileSync, statSync } from "node:fs";
import { extname, isAbsolute, relative, sep } from "node:path";
import { genericFontFamilies, type ProjectFiles } from "@hypit/project";
import type { MediaResource } from "@hypit/media";
import { createNodeProjectPackageResolver } from "@hypit/project/node";
import { readNleTextFontSource, type ResolveNleTextFont } from "./text.js";

const fontMediaTypes: Readonly<Record<string, string>> = {
  ".woff": "font/woff", ".woff2": "font/woff2", ".ttf": "font/ttf", ".otf": "font/otf",
};
const genericFamilies = new Set<string>(genericFontFamilies);

type FontFile = { readonly resource: MediaResource; readonly unicodeRange?: string };
type LoadedFace = { readonly files: readonly FontFile[]; readonly weight: string; readonly style: string };

function fontFile(address: string): MediaResource {
  const mediaType = fontMediaTypes[extname(address).toLowerCase()];
  const information = statSync(address);
  if (mediaType === undefined || !information.isFile()) throw new Error("Expected a WOFF, WOFF2, TTF or OTF file.");
  return { address, mediaType, size: information.size };
}

function matchStaticWeight(weights: readonly number[], requested: number): number | undefined {
  const ordered = [...weights].sort((left, right) => left - right);
  if (requested < 400) return ordered.findLast(weight => weight <= requested) ?? ordered[0];
  if (requested > 500) return ordered.find(weight => weight >= requested) ?? ordered.at(-1);
  // CSS checks upward through 500, then downward, then above 500.
  return ordered.find(weight => weight >= requested && weight <= 500)
    ?? ordered.findLast(weight => weight < requested) ?? ordered[0];
}

/** The package CSS supplies the selected face and its local Unicode subsets. */
function fontsourceFiles(
  installed: ReturnType<typeof createNodeProjectPackageResolver>,
  recordAddress: (address: string) => void,
  name: string,
  weight: number,
  style: string,
): LoadedFace {
  const asset = (path: string) => {
    const address = installed(name, path, `Font ${name}`);
    recordAddress(address);
    return address;
  };
  const metadata = JSON.parse(readFileSync(asset("metadata.json"), "utf8")) as {
    readonly styles: readonly string[];
    readonly weights: readonly number[];
    readonly variable: false | { readonly wght?: { readonly min: string; readonly max: string } };
  };
  const styleOrder = style === "normal" ? ["normal", "oblique", "italic"]
    : style === "italic" ? ["italic", "oblique", "normal"] : ["oblique", "italic", "normal"];
  const selectedStyle = Array.isArray(metadata.styles) ? styleOrder.find(candidate => metadata.styles.includes(candidate)) : undefined;
  if (selectedStyle === undefined) throw new Error("Package does not publish a supported font style.");
  let variant: string;
  let faceWeight: string;
  if (metadata.variable === false) {
    const selectedWeight = Array.isArray(metadata.weights) ? matchStaticWeight(metadata.weights, weight) : undefined;
    if (!Number.isSafeInteger(selectedWeight) || selectedWeight === undefined || selectedWeight < 1 || selectedWeight > 1000) {
      throw new Error("Package does not publish a supported font weight.");
    }
    faceWeight = variant = String(selectedWeight);
  } else {
    const axis = metadata.variable?.wght;
    const minimum = Number(axis?.min), maximum = Number(axis?.max);
    if (!Number.isSafeInteger(minimum) || !Number.isSafeInteger(maximum) || minimum < 1 || maximum < minimum || maximum > 1000) {
      throw new Error("Package does not publish a supported weight axis.");
    }
    variant = "wght";
    faceWeight = minimum === maximum ? String(minimum) : `${minimum} ${maximum}`;
  }
  const stylesheet = variant + (selectedStyle === "normal" ? "" : `-${selectedStyle}`) + ".css";
  const css = readFileSync(asset(stylesheet), "utf8");
  const faces = [...css.matchAll(/@font-face\s*\{([^}]*)\}/gu)].map(([, declaration]) => {
    const file = /src:\s*url\(\s*['"]?\.\/files\/([a-z0-9._-]+\.woff2)['"]?\s*\)/iu.exec(declaration!)?.[1];
    if (file === undefined) throw new Error(stylesheet + " has a face without a local WOFF2 source.");
    const unicodeRange = /unicode-range:\s*([^;]+)/u.exec(declaration!)?.[1]?.replace(/\s+/gu, "");
    return { resource: fontFile(asset("files/" + file)),
      ...(unicodeRange === undefined ? {} : { unicodeRange }) };
  });
  if (faces.length === 0) throw new Error(stylesheet + " declares no font faces.");
  return { files: faces, weight: faceWeight, style: selectedStyle };
}

/** File access and the cache live inside one prepared compilation. */
export function createProjectFontResolver(
  root: string,
  files: ProjectFiles,
  resolvePackageResource?: (packageName: string, path: string, mediaType?: string) => {
    readonly address: string;
    readonly mediaType: string;
    readonly size?: number;
  },
): ResolveNleTextFont {
  const installed = createNodeProjectPackageResolver(root);
  const cache = new Map<string, { readonly output: ReturnType<ResolveNleTextFont>; readonly trackedPaths: readonly string[] }>();
  const projectRelative = (address: string): string | undefined => {
    const rel = relative(root, address);
    if (!rel || rel.startsWith("..") || isAbsolute(rel)) return undefined;
    return sep === "/" ? rel : rel.split(sep).join("/");
  };
  function projectFile(path: string): FontFile {
    const { address, size } = files.resolve(path);
    const mediaType = fontMediaTypes[extname(address).toLowerCase()];
    if (mediaType === undefined) throw new Error("Expected a WOFF, WOFF2, TTF or OTF file.");
    return { resource: { address, mediaType, size } };
  }
  return (source, weight, style) => {
    const selected = readNleTextFontSource(source);
    if (!Number.isSafeInteger(weight) || weight < 1 || weight > 1000
      || !["normal", "italic", "oblique"].includes(style)) {
      throw new Error("Invalid font weight or style for " + source + ".");
    }
    if (selected.kind === "family") {
      return { family: genericFamilies.has(selected.name) ? selected.name : JSON.stringify(selected.name), dependencies: [] };
    }
    const key = JSON.stringify([source, weight, style]);
    const previous = cache.get(key);
    if (previous !== undefined) {
      for (const path of previous.trackedPaths) files.resolve(path);
      return previous.output;
    }
    try {
      const tracked = new Set<string>();
      const recordAddress = (address: string) => {
        const rel = projectRelative(address);
        if (rel !== undefined) {
          files.resolve(rel);
          tracked.add(rel);
        }
      };
      let face: LoadedFace;
      if (selected.kind === "asset") {
        throw new Error(`Font source ${source} requires a component <asset-input name="${selected.slot}" /> binding.`);
      } else if (selected.kind === "file") {
        tracked.add(selected.path);
        face = { files: [projectFile(selected.path)], weight: String(weight), style };
      } else if (selected.kind === "package") {
        if (resolvePackageResource === undefined) {
          throw new Error(`Bundled font ${selected.package}:${selected.path} requires package resource resolution.`);
        }
        const resolved = resolvePackageResource(selected.package, selected.path);
        recordAddress(resolved.address);
        face = { files: [{ resource: fontFile(resolved.address) }], weight: String(weight), style };
      } else {
        face = fontsourceFiles(installed, recordAddress, selected.package, weight, style);
      }
      const family = "hypit-font-" + createHash("sha256").update(key).digest("hex");
      const output: ReturnType<ResolveNleTextFont> = {
        family,
        dependencies: face.files.map(({ resource, unicodeRange }, index) => ({
          kind: "font", id: family + "-" + index, resource, family, weight: face.weight, style: face.style,
          ...(unicodeRange === undefined ? {} : { unicodeRange }),
        })),
      };
      cache.set(key, { output, trackedPaths: [...tracked] });
      return output;
    } catch (cause) {
      const diagnostic = cause instanceof Error ? cause.message : String(cause);
      throw new Error("Cannot resolve font " + source + " at " + weight + " " + style + ". " + diagnostic, { cause });
    }
  };
}
