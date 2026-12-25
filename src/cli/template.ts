import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveGlobalLibraryText, type GlobalLibraryLocalizedText } from "@hypit/application";
import {
  isProtectedCdnUrl,
  openNodeApplicationLibrary,
  type BundledLibraryPackage,
  type LibraryContentGrantResolver,
} from "@hypit/application/node";
import { assertProjectRelativePath } from "@hypit/project";
import {
  copyLibraryPackageIntoProject,
  createCdnChannelSyncer,
  hashCasBlobMap,
  hydrateCasBlobs,
  normalizeCdnChannelUrl,
  parseCasBlobMap,
  type CasBlobMap,
  type HydrateCasBlobsResult,
} from "@hypit/project/node";
import { createNodeLibraryContentGrantResolver, requestNodeContentGrant } from "../content-grant-node.js";
import { nodeHypitCacheRoot, nodeHypitDataRoot } from "../node-data-root.js";
import { hypitRelease } from "../release.js";
import { CliUsageError, type CliResult } from "./io.js";

type Template = {
  readonly id: string;
  readonly category: string;
  readonly title: GlobalLibraryLocalizedText;
  readonly description: GlobalLibraryLocalizedText;
  readonly preview: { readonly poster?: string; readonly motion?: string };
  readonly readmeUrl?: string;
  readonly archiveUrl: string;
  readonly sha256: string;
  readonly bytes: number;
  readonly blobs?: CasBlobMap;
  readonly packages?: readonly string[];
  readonly project?: string;
  readonly entry?: string;
};

export type TemplateCommandOptions = {
  readonly refresh?: boolean;
  readonly includeMedia?: boolean;
  readonly signal?: AbortSignal;
};

function parseTemplates(raw: unknown, { baseUrl }: { baseUrl: string }): Template[] {
  const catalog = raw as { format: string; templates: Template[] };
  if (catalog?.format !== "hypit.templates.v1" || !Array.isArray(catalog.templates)) {
    throw new Error("Invalid Hypit template catalog.");
  }
  const base = isAbsolute(baseUrl) ? pathToFileURL(baseUrl) : new URL(baseUrl);
  const url = (path: string) => {
    const target = new URL(path, base);
    if (target.protocol !== base.protocol) throw new Error("Unexpected template URL protocol.");
    return target.href;
  };
  return catalog.templates.map(item => {
    if (!item.id || !item.archiveUrl || !/^[a-f0-9]{64}$/u.test(item.sha256) || !(item.project || item.entry)) {
      throw new Error("Invalid template catalog entry.");
    }
    if (item.project) assertProjectRelativePath(item.project);
    if (item.entry) assertProjectRelativePath(item.entry);
    const blobs = parseCasBlobMap(item.blobs, baseUrl, `Template ${item.id}.blobs`);
    let packages: readonly string[] | undefined;
    if (item.packages !== undefined) {
      if (!Array.isArray(item.packages) || !item.packages.every(pkg => typeof pkg === "string" && pkg.trim().length > 0)) {
        throw new Error(`Template ${item.id} has invalid packages list.`);
      }
      packages = item.packages.map(pkg => pkg.trim());
    }
    return {
      ...item,
      archiveUrl: url(item.archiveUrl),
      ...(item.readmeUrl && { readmeUrl: url(item.readmeUrl) }),
      ...(blobs === undefined ? {} : { blobs }),
      ...(packages === undefined ? {} : { packages }),
      preview: {
        ...(item.preview.poster && { poster: url(item.preview.poster) }),
        ...(item.preview.motion && { motion: url(item.preview.motion) }),
      },
    };
  });
}

function resolveBundledLibraryPackages(): readonly BundledLibraryPackage[] {
  const packages: BundledLibraryPackage[] = [];
  for (const [pkg, specifier] of [
    ["@hypit/text-fine", "@hypit/text-fine/hypit"],
    ["@hypit/picture-elements", "@hypit/picture-elements/hypit"],
    ["@hypit/color-fine", "@hypit/color-fine/hypit"],
    ["@hypit/motion-fine", "@hypit/motion-fine/hypit"],
    ["@hypit/audio-fine", "@hypit/audio-fine/hypit"],
  ] as const) {
    try {
      const directory = dirname(dirname(fileURLToPath(import.meta.resolve(specifier))));
      packages.push({ package: pkg, directory });
    } catch {
      // Optional bundled package resolution fallback.
    }
  }
  return packages;
}

function templateInstallKey(item: Template, includeMedia: boolean): string {
  const hasBlobs = item.blobs !== undefined;
  const hasPackages = item.packages !== undefined && item.packages.length > 0;
  if (!hasBlobs && !hasPackages) return item.sha256;
  const hash = createHash("sha256").update(item.sha256, "utf8");
  if (hasBlobs) {
    hash.update(includeMedia ? `\0blobs\0${hashCasBlobMap(item.blobs!)}` : "\0nomedia", "utf8");
  }
  if (hasPackages) {
    hash.update(`\0packages\0${[...item.packages!].sort().join("\0")}`, "utf8");
  }
  return hash.digest("hex");
}

async function install(
  item: Template,
  root: string,
  blobCacheDir: string,
  options: { readonly includeMedia: boolean; readonly revision?: string; readonly signal?: AbortSignal },
): Promise<CliResult> {
  const { includeMedia, revision, signal } = options;
  signal?.throwIfAborted();
  const installKey = templateInstallKey(item, includeMedia);
  const directory = join(root, installKey);
  const paths = {
    directory,
    skill: join(directory, "SKILL.md"),
    ...(item.project && { project: join(directory, item.project) }),
    ...(item.entry && { entry: join(directory, item.entry) }),
  };

  let hydration: HydrateCasBlobsResult | undefined;
  const reused = existsSync(directory);
  if (!reused) {
    let archiveUrlStr = item.archiveUrl;
    let blobsToHydrate = item.blobs;
    const baseLibraryGrant = createNodeLibraryContentGrantResolver();
    let libraryGrantResolver: LibraryContentGrantResolver = baseLibraryGrant;

    const needsGrant = isProtectedCdnUrl(archiveUrlStr)
      || (includeMedia && blobsToHydrate !== undefined && Object.values(blobsToHydrate).some(b => isProtectedCdnUrl(b.url)));
    if (needsGrant) {
      const grant = await requestNodeContentGrant({
        kind: "template",
        id: item.id,
        ...(revision === undefined ? {} : { revision }),
        includeExample: includeMedia,
      });
      if (grant.objects.archive === undefined) {
        throw new Error(`Content grant for template "${item.id}" did not include a signed archive URL.`);
      }
      archiveUrlStr = grant.objects.archive.url;
      if (includeMedia && blobsToHydrate !== undefined) {
        const signedBlobs: Record<string, { readonly url: string; readonly sha256: string; readonly bytes: number }> = {};
        for (const [relPath, entry] of Object.entries(blobsToHydrate)) {
          const signed = grant.objects.blobs?.[relPath];
          if (signed === undefined) {
            throw new Error(`Content grant for template "${item.id}" omitted required blob "${relPath}".`);
          }
          signedBlobs[relPath] = { url: signed.url, sha256: entry.sha256, bytes: entry.bytes };
        }
        blobsToHydrate = signedBlobs;
      }
      const pregrantedPackages = grant.objects.packages;
      if (pregrantedPackages !== undefined) {
        libraryGrantResolver = {
          async resolvePackage(req) {
            const pre = pregrantedPackages[req.packageName];
            if (pre !== undefined) return pre;
            return await baseLibraryGrant.resolvePackage(req);
          },
          resolveAsset: req => baseLibraryGrant.resolveAsset(req),
        };
      }
    }

    const url = new URL(archiveUrlStr);
    const bytes = url.protocol === "file:"
      ? await readFile(url, signal === undefined ? undefined : { signal })
      : await download(url, signal);
    signal?.throwIfAborted();
    if (bytes.length !== item.bytes || createHash("sha256").update(bytes).digest("hex") !== item.sha256) {
      throw new Error(`Template archive verification failed for ${item.id}.`);
    }
    const { unzipSync } = await import("fflate");
    const files = unzipSync(bytes);
    await mkdir(root, { recursive: true });
    const stage = await mkdtemp(join(root, ".install-"));
    try {
      for (const [name, data] of Object.entries(files)) {
        assertProjectRelativePath(name, "Template file");
        const path = join(stage, name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, data, { flag: "wx" });
      }
      if (includeMedia && blobsToHydrate !== undefined) {
        hydration = await hydrateCasBlobs({
          blobs: blobsToHydrate,
          blobCacheDir,
          targetDir: stage,
          ...(signal === undefined ? {} : { signal }),
        });
      }
      if (item.packages !== undefined && item.packages.length > 0) {
        const packageTargetRoot = item.project ? dirname(join(stage, item.project)) : stage;
        const library = openNodeApplicationLibrary({
          dataRoot: nodeHypitDataRoot(),
          blobCacheDir,
          bundledPackages: resolveBundledLibraryPackages(),
          engineVersion: hypitRelease,
          resolveGrant: libraryGrantResolver,
        });
        try {
          for (const packageName of item.packages) {
            signal?.throwIfAborted();
            const ensured = await library.components.ensure(packageName);
            await copyLibraryPackageIntoProject({
              projectRoot: packageTargetRoot,
              packageName,
              version: ensured.version,
              sourceDir: ensured.directory,
            });
          }
        } finally {
          library.close?.();
        }
      }
      for (const name of ["SKILL.md", item.project, item.entry]) {
        if (name && !existsSync(join(stage, name))) {
          throw new Error(`Template ${item.id} is missing ${name}.`);
        }
      }
      try {
        await rename(stage, directory);
      } catch (error) {
        if (!existsSync(directory)) throw error;
      }
    } finally {
      await rm(stage, { recursive: true, force: true });
    }
  }

  for (const path of Object.values(paths)) {
    if (!existsSync(path)) throw new Error(`Missing cached template file: ${path}`);
  }

  const blobEntries = item.blobs === undefined ? [] : Object.values(item.blobs);
  const mediaTotalBytes = blobEntries.reduce((sum, entry) => sum + entry.bytes, 0);
  const mediaInfo = blobEntries.length === 0
    ? undefined
    : {
        hydrated: includeMedia,
        files: blobEntries.length,
        bytes: mediaTotalBytes,
        ...(hydration === undefined
          ? {}
          : {
              downloaded: hydration.downloaded,
              reused: hydration.reused,
              bytesDownloaded: hydration.bytesDownloaded,
            }),
      };

  const lines = Object.entries(paths).map(([key, path]) => `${key}: ${path}`);
  if (item.packages !== undefined && item.packages.length > 0) {
    lines.push(`packages: ${item.packages.join(", ")}`);
  }
  if (mediaInfo !== undefined) {
    const mb = (mediaInfo.bytes / (1024 * 1024)).toFixed(1);
    if (!mediaInfo.hydrated) {
      lines.push(`media: skipped (${mediaInfo.files} files, ${mb} MB; re-run without --no-include-media to hydrate)`);
    } else if (hydration !== undefined) {
      lines.push(`media: ${mediaInfo.files} files (${mb} MB · ${hydration.downloaded} downloaded, ${hydration.reused} cached)`);
    } else {
      lines.push(`media: ${mediaInfo.files} files (${mb} MB · cached)`);
    }
  }

  return {
    value: {
      id: item.id,
      ...paths,
      reused,
      ...(item.packages === undefined || item.packages.length === 0 ? {} : { packages: item.packages }),
      ...(mediaInfo === undefined ? {} : { media: mediaInfo }),
    },
    text: lines.join("\n"),
  };
}

async function download(url: URL, signal?: AbortSignal) {
  signal?.throwIfAborted();
  const fetchSignal = signal === undefined
    ? AbortSignal.timeout(120_000)
    : AbortSignal.any([signal, AbortSignal.timeout(120_000)]);
  const response = await fetch(url, { signal: fetchSignal });
  if (!response.ok) throw new Error(`Template download failed (HTTP ${response.status}).`);
  return new Uint8Array(await response.arrayBuffer());
}

export async function templateCommand(
  action: string,
  subject: string | undefined,
  category: string | undefined,
  optionsOrRefresh: boolean | TemplateCommandOptions = false,
  signalArg?: AbortSignal,
): Promise<CliResult> {
  const options: TemplateCommandOptions = typeof optionsOrRefresh === "boolean"
    ? { refresh: optionsOrRefresh, ...(signalArg === undefined ? {} : { signal: signalArg }) }
    : (signalArg === undefined || optionsOrRefresh.signal !== undefined ? optionsOrRefresh : { ...optionsOrRefresh, signal: signalArg });
  const refresh = options.refresh === true;
  const includeMedia = options.includeMedia !== false;
  const signal = options.signal;
  signal?.throwIfAborted();
  if (action !== "list" && !subject) throw new CliUsageError(`template ${action} requires a template id.`);
  const cacheRoot = nodeHypitCacheRoot();
  const root = join(cacheRoot, "templates");
  const blobCacheDir = join(cacheRoot, "blobs");
  const syncer = createCdnChannelSyncer({
    channel: "templates/v1",
    cacheDir: join(root, "catalog"),
    resolveUrl: () => normalizeCdnChannelUrl(process.env.HYPIT_TEMPLATES_CATALOG_URL ?? "", "templates/v1"),
    parse: parseTemplates,
    loadBundled: async () => { throw new Error("Template catalog unavailable. Check the connection and try again."); },
  });
  try {
    const { value: templates, source, revision } = await syncer.load({
      refresh: true,
      ...(signal === undefined ? {} : { signal }),
    });
    if (refresh && source === "cache") throw new Error("Could not refresh the template catalog.");
    if (action === "list") {
      const query = subject?.toLowerCase();
      const matches = templates.filter(t => {
        if (category && category !== t.category) return false;
        if (!query) return true;
        const fields = [t.id, t.category, t.title, t.description];
        return fields.flatMap(v => typeof v === "string" ? [v] : Object.values(v))
          .some(text => text.toLowerCase().includes(query));
      });
      return {
        value: { source, templates: matches },
        text: matches.map(t => `${t.id}  ${t.category}  ${resolveGlobalLibraryText(t.title)}`).join("\n") || "No matching templates.",
      };
    }
    const item = templates.find(t => t.id === subject);
    if (!item) throw new CliUsageError(`Unknown template "${subject}". Run hypit template list.`);
    if (action === "inspect") return { value: item };
    return await install(item, root, blobCacheDir, {
      includeMedia,
      revision,
      ...(signal === undefined ? {} : { signal }),
    });
  } finally {
    syncer.close();
  }
}
