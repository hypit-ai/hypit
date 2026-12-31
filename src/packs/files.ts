import { lstat, readdir } from "node:fs/promises";
import { extname, join } from "node:path";
import type { PackProblem } from "@hypit/application";
import { classifyProjectAssetFile, type ClassifiedProjectAssetKind } from "@hypit/media";
import { componentCodeExtensions } from "@hypit/project/node";
import type { PackMediaKind } from "./media.js";

export const packManifestFile = "pack.json";
export const packTimelineFile = "timeline.svml";
export const packCanvasFile = "canvas.json";
export const packSkillFile = "SKILL.md";

/** Extensions under `assets/` that the community storefront can preview directly (matches CDN `publicTypes`, excluding SVG). */
const shownAssetExtensions: ReadonlySet<string> = new Set([
  ".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif",
  ".mp4", ".m4v", ".webm", ".mov",
  ".mp3", ".m4a", ".aac", ".wav", ".ogg", ".opus", ".flac",
]);

export type PackFile = {
  /** Path in the Pack, with `/` between the names. */
  readonly path: string;
  readonly address: string;
  readonly bytes: number;
};

/** Left behind by systems and tools. On the author's computer they are not part of the Pack. */
const localOnlyNames = new Set(["node_modules", "__pycache__", "Thumbs.db", "desktop.ini"]);

export function isLocalOnlyName(name: string): boolean {
  return name.startsWith(".") || localOnlyNames.has(name);
}

/**
 * Every file of a Pack directory in a fixed order. `local` leaves out what belongs to the computer instead of the
 * Pack, such as `.DS_Store`. Links are not followed.
 */
export async function listPackFiles(directory: string, options: { readonly local: boolean; readonly workspaceRoot?: boolean }): Promise<{
  readonly files: readonly PackFile[];
  readonly problems: readonly PackProblem[];
}> {
  const files: PackFile[] = [];
  const problems: PackProblem[] = [];
  const walk = async (folder: string, prefix: string): Promise<void> => {
    for (const entry of await readdir(folder, { withFileTypes: true })) {
      if (options.local && (isLocalOnlyName(entry.name) || (options.workspaceRoot && prefix === "" &&
          (reservedRootFiles.has(entry.name) || reservedTopFolders.has(entry.name))))) continue;
      const path = `${prefix}${entry.name}`;
      const address = join(folder, entry.name);
      if (entry.isDirectory()) await walk(address, `${path}/`);
      else if (entry.isFile()) files.push({ path, address, bytes: (await lstat(address)).size });
      else problems.push({ file: path, path: "", message: "Only regular files are allowed. Replace the link with the file itself." });
    }
  };
  await walk(directory, "");
  return { files: files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)), problems };
}

/** Longest path the community stores, in bytes. */
const maxPathBytes = 900;

/** Whether a path means the same file on every system and in an address. */
export function isPortablePackPath(path: string): boolean {
  return Buffer.byteLength(path) <= maxPathBytes && path === path.normalize("NFC") && !/[<>:"|?*#%\\\u0000-\u001f\u007f-\u009f]/u.test(path)
    && path.split("/").every(name => !/^\s|[. ]$/u.test(name) && !/^(?:con|prn|aux|nul|com\d|lpt\d)(?:\.|$)/iu.test(name));
}

export type PackFileKind = "text" | "code" | ClassifiedProjectAssetKind;

export function isPackMediaKind(kind: string | undefined): kind is PackMediaKind {
  return kind === "image" || kind === "video" || kind === "audio";
}

export function isShownAsset(path: string, kind: PackFileKind | undefined): kind is PackMediaKind {
  return path.startsWith("assets/") && isPackMediaKind(kind) && shownAssetExtensions.has(extname(path).toLowerCase());
}

/** Text assets receive the same privacy checks and plain-text delivery as documents. */
export function isPackTextFile(path: string, kind: PackFileKind): boolean {
  return kind === "text" || kind === "code" || kind === "data" || kind === "lottie"
    || (kind === "model-3d" && /\.gltf$/iu.test(path)) || (kind === "image" && /\.svg$/iu.test(path));
}

const attachedText = /(?:\.(?:txt|md|json)|(?:^|\/|-)LICENSE)$/u;
/** Files and folders that belong only to a local project workspace, never to a Pack. */
const reservedRootFiles = new Set(["hypit.project.json", "comments.json"]);
const reservedTopFolders = new Set(["exports"]);

/** Formats of the picture and the short video of an Offering, which lie beside its JSON file. */
export const offeringCoverExtensions = { poster: [".webp", ".png", ".jpg", ".jpeg"], motion: [".mp4", ".webm"] } as const;
const offeringCover = /^components\/(?:[^/]+\/)+offerings\/[^/]+$/u;

/** Which cover of an Offering a file is, decided by its place and its format. */
export function offeringCoverKind(path: string): "poster" | "motion" | undefined {
  const extension = extname(path).toLowerCase();
  if (!offeringCover.test(path)) return undefined;
  if ((offeringCoverExtensions.poster as readonly string[]).includes(extension)) return "poster";
  return (offeringCoverExtensions.motion as readonly string[]).includes(extension) ? "motion" : undefined;
}

function attachmentKind(path: string): PackFileKind {
  // A .ts attachment is TypeScript. In assets/ it can be a transport stream.
  if (componentCodeExtensions.has(extname(path))) return "text";
  const kind = classifyProjectAssetFile(path)?.kind;
  return kind === "font" || kind === "lut" || isPackMediaKind(kind) ? kind : "text";
}

/**
 * Classifies a file in a Pack, or explains why it cannot be included.
 * Runtime-meaningful directories (`components/`, `assets/`) have strict rules;
 * any other author-chosen folder (such as `scripts/`, `agents/`, `references/`, `docs/`, `media/`)
 * is allowed as long as its files are valid media/fonts/LUTs or UTF-8 text.
 */
export function classifyPackFile(path: string): { readonly kind: PackFileKind } | { readonly refused: string } {
  const segments = path.split("/");
  if (segments.some(isLocalOnlyName)) return { refused: "Hidden files and files of the system or of tools are not allowed." };
  const [folder] = segments;
  if (segments.length === 1) {
    if (reservedRootFiles.has(path)) return { refused: "Exclude this local project file from the ZIP." };
    return { kind: attachmentKind(path) };
  }
  if (reservedTopFolders.has(folder!)) {
    return { refused: `The folder ${folder}/ holds local render exports and cannot be part of a Pack. Remove it.` };
  }
  switch (folder) {
    case "assets": {
      const asset = classifyProjectAssetFile(path);
      if (asset) return { kind: asset.kind };
      return attachedText.test(path) ? { kind: "text" }
        : { refused: "Use a supported Project asset format or a .txt, .md or LICENSE file in assets/." };
    }
    case "components": {
      if (attachedText.test(path)) return { kind: "text" };
      const cover = offeringCoverKind(path);
      if (cover !== undefined) return { kind: cover === "poster" ? "image" : "video" };
      return componentCodeExtensions.has(extname(path))
        ? { kind: "code" }
        : { refused: "Only source code and .txt, .md, .json or LICENSE files are allowed in components/, and WebP, PNG, JPG, MP4 or WebM files beside an Offering. Move other media to assets/." };
    }
    default:
      return { kind: attachmentKind(path) };
  }
}
