import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { pathToFileURL } from "node:url";
import { resolveGlobalLibraryText, type GlobalLibraryLocalizedText } from "@hypit/application";
import { assertProjectRelativePath } from "@hypit/project";
import { createCdnChannelSyncer, normalizeCdnChannelUrl } from "@hypit/project/node";
import { nodeHypitCacheRoot } from "../node-data-root.js";
import { CliUsageError, type CliResult } from "./io.js";

type Template = {
  id: string;
  category: string;
  title: GlobalLibraryLocalizedText;
  description: GlobalLibraryLocalizedText;
  preview: { poster?: string; motion?: string };
  readmeUrl?: string;
  archiveUrl: string;
  sha256: string;
  bytes: number;
  project?: string;
  entry?: string;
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
    return {
      ...item,
      archiveUrl: url(item.archiveUrl),
      ...(item.readmeUrl && { readmeUrl: url(item.readmeUrl) }),
      preview: {
        ...(item.preview.poster && { poster: url(item.preview.poster) }),
        ...(item.preview.motion && { motion: url(item.preview.motion) }),
      },
    };
  });
}

async function install(item: Template, root: string, signal?: AbortSignal): Promise<CliResult> {
  signal?.throwIfAborted();
  const directory = join(root, item.sha256);
  const paths = {
    directory,
    skill: join(directory, "SKILL.md"),
    ...(item.project && { project: join(directory, item.project) }),
    ...(item.entry && { entry: join(directory, item.entry) }),
  };
  const reused = existsSync(directory);
  if (!reused) {
    const url = new URL(item.archiveUrl);
    const bytes = url.protocol === "file:"
      ? await readFile(url, signal === undefined ? undefined : { signal })
      : await download(url, signal);
    signal?.throwIfAborted();
    if (bytes.length !== item.bytes || createHash("sha256").update(bytes).digest("hex") !== item.sha256) {
      throw new Error(`Template archive verification failed for ${item.id}.`);
    }
    const { unzipSync } = await import("fflate");
    const files = unzipSync(bytes);
    for (const name of ["SKILL.md", item.project, item.entry]) {
      if (name && !Object.hasOwn(files, name)) throw new Error(`Template ${item.id} is missing ${name}.`);
    }
    const stage = await mkdtemp(join(root, ".install-"));
    try {
      for (const [name, data] of Object.entries(files)) {
        assertProjectRelativePath(name, "Template file");
        const path = join(stage, name);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, data, { flag: "wx" });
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
  return {
    value: { id: item.id, ...paths, reused },
    text: Object.entries(paths).map(([key, path]) => `${key}: ${path}`).join("\n"),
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
  refresh: boolean,
  signal?: AbortSignal,
): Promise<CliResult> {
  signal?.throwIfAborted();
  if (action !== "list" && !subject) throw new CliUsageError(`template ${action} requires a template id.`);
  const root = join(nodeHypitCacheRoot(), "templates");
  const syncer = createCdnChannelSyncer({
    channel: "templates/v1",
    cacheDir: join(root, "catalog"),
    resolveUrl: () => normalizeCdnChannelUrl(process.env.HYPIT_TEMPLATES_CATALOG_URL ?? "", "templates/v1"),
    parse: parseTemplates,
    loadBundled: async () => { throw new Error("Template catalog unavailable. Check the connection and try again."); },
  });
  try {
    const { value: templates, source } = await syncer.load({ refresh: true, ...(signal === undefined ? {} : { signal }) });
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
    return await install(item, root, signal);
  } finally {
    syncer.close();
  }
}
