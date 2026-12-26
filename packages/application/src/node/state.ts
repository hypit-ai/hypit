import { randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { mkdir, readdir, readFile, realpath, rename, stat, unlink, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  applySettingsPatch,
  DEFAULT_EXECUTION_CONCURRENCY,
  isValidExecutionConcurrency,
  readAgentModelPreferences,
} from "../settings.js";
import { isValidPackId, parseLocalePreference, parseProjectManifest } from "@hypit/project";
import { projectManifestFile, readNodeProjectManifest, statProjectCoverSync } from "@hypit/project/node";
import { defaultApplicationPort } from "../host.js";
import type {
  ApplicationProjectId,
  ApplicationSettings,
  ApplicationStateStore,
  ListedApplicationProject,
  PersistedApplicationProject,
} from "../types.js";

const projectsFormat = "hypit.application-projects";
const settingsFormat = "hypit.application-settings";

type ProjectsFile = {
  readonly format: typeof projectsFormat;
  readonly projects: readonly PersistedApplicationProject[];
};

type SettingsFile = {
  readonly format: typeof settingsFormat;
  readonly settings: ApplicationSettings;
};

export type OpenNodeApplicationStateStoreOptions = {
  readonly dataRoot: string;
  readonly defaultProjectsDir: string;
  readonly preferredPort?: number;
};

function slugifyProjectId(name: string, root: string): string {
  const clean = (value: string) => value
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 40);
  const fromName = clean(name);
  if (/^[a-z]/u.test(fromName)) return fromName;
  const fromFolder = clean(basename(root));
  if (/^[a-z]/u.test(fromFolder)) return fromFolder;
  if (fromName.length > 0) return `project-${fromName}`.slice(0, 40);
  if (fromFolder.length > 0) return `project-${fromFolder}`.slice(0, 40);
  return "project";
}

async function writeJsonAtomic(path: string, value: unknown): Promise<void> {
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temp = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify(value, undefined, 2)}\n`, { mode: 0o600, encoding: "utf8" });
    await rename(temp, path);
  } finally {
    await unlink(temp).catch(() => undefined);
  }
}

function readJsonSync<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
}

function isValidProjectEntry(value: unknown): value is PersistedApplicationProject {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as Partial<PersistedApplicationProject>;
  return typeof candidate.id === "string" && candidate.id.trim().length > 0
    && typeof candidate.root === "string" && candidate.root.trim().length > 0
    && typeof candidate.pinned === "boolean"
    && (candidate.lastOpenedAt === undefined || typeof candidate.lastOpenedAt === "string");
}

function normalizeSettings(raw: Partial<ApplicationSettings> | undefined, defaults: ApplicationSettings): ApplicationSettings {
  const dir = typeof raw?.defaultProjectsDir === "string" && raw.defaultProjectsDir.trim().length > 0
    ? resolve(raw.defaultProjectsDir.trim())
    : defaults.defaultProjectsDir;
  const port = typeof raw?.preferredPort === "number" && Number.isSafeInteger(raw.preferredPort)
    && raw.preferredPort >= 0 && raw.preferredPort <= 65535
    ? raw.preferredPort
    : defaults.preferredPort;
  const theme = raw?.theme === "light" || raw?.theme === "dark" || raw?.theme === "system"
    ? raw.theme
    : defaults.theme;
  const locale = parseLocalePreference(raw?.locale) ?? defaults.locale;
  const prerender = typeof raw?.prerender === "boolean" ? raw.prerender : defaults.prerender;
  const previewQuality = raw?.previewQuality === "auto" || raw?.previewQuality === "full"
    || raw?.previewQuality === "half" || raw?.previewQuality === "quarter"
    ? raw.previewQuality
    : defaults.previewQuality;
  const previewTransport = raw?.previewTransport === "realtime" || raw?.previewTransport === "render-locked"
    ? raw.previewTransport
    : defaults.previewTransport;
  const executionConcurrency = isValidExecutionConcurrency(raw?.executionConcurrency)
    ? raw.executionConcurrency
    : defaults.executionConcurrency;
  const registryUrl = typeof raw?.registryUrl === "string" && raw.registryUrl.trim().length > 0
    ? raw.registryUrl.trim()
    : undefined;
  const pinnedPacks = Array.isArray(raw?.pinnedPacks)
    ? [...new Set(raw.pinnedPacks.filter((entry): entry is string => typeof entry === "string" && isValidPackId(entry.trim())).map(s => s.trim()))]
    : undefined;
  const defaultModels = readAgentModelPreferences(raw?.defaultModels);
  return {
    defaultProjectsDir: dir,
    preferredPort: port,
    theme,
    locale,
    prerender,
    previewQuality,
    previewTransport,
    executionConcurrency,
    ...(registryUrl === undefined ? {} : { registryUrl }),
    ...(pinnedPacks !== undefined && pinnedPacks.length > 0 ? { pinnedPacks } : {}),
    ...(Object.keys(defaultModels).length > 0 ? { defaultModels } : {}),
  };
}

function canonicalPathSync(target: string): string {
  const resolved = resolve(target);
  try {
    return realpathSync(resolved);
  } catch {
    return resolved;
  }
}

function isManagedProjectRoot(projectRoot: string, defaultProjectsDir: string): boolean {
  const trimmedBase = defaultProjectsDir.trim();
  if (trimmedBase.length === 0) return false;
  const base = canonicalPathSync(trimmedBase);
  const target = canonicalPathSync(projectRoot);
  const rel = relative(base, target);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

export function openNodeApplicationStateStore(options: OpenNodeApplicationStateStoreOptions): ApplicationStateStore {
  const applicationDir = join(options.dataRoot, "application");
  const projectsPath = join(applicationDir, "projects.json");
  const settingsPath = join(applicationDir, "settings.json");

  const defaults: ApplicationSettings = {
    defaultProjectsDir: resolve(options.defaultProjectsDir),
    preferredPort: options.preferredPort ?? defaultApplicationPort,
    theme: "system",
    locale: "system",
    prerender: true,
    previewQuality: "auto",
    previewTransport: "realtime",
    executionConcurrency: DEFAULT_EXECUTION_CONCURRENCY,
  };

  const rawSettings = readJsonSync<SettingsFile>(settingsPath);
  let currentSettings = rawSettings?.format === settingsFormat
    ? normalizeSettings(rawSettings.settings, defaults)
    : defaults;

  const projects = new Map<ApplicationProjectId, PersistedApplicationProject>();
  const byRoot = new Map<string, ApplicationProjectId>();
  const rawProjects = readJsonSync<ProjectsFile>(projectsPath);
  if (rawProjects?.format === projectsFormat && Array.isArray(rawProjects.projects)) {
    for (const entry of rawProjects.projects) {
      if (!isValidProjectEntry(entry)) continue;
      if (projects.has(entry.id) || byRoot.has(entry.root)) continue;
      projects.set(entry.id, entry);
      byRoot.set(entry.root, entry.id);
    }
  }

  let writeQueue: Promise<void> = Promise.resolve();
  const enqueue = <T>(action: () => Promise<T>): Promise<T> => {
    const run = writeQueue.then(action, action);
    writeQueue = run.then(() => undefined, () => undefined);
    return run;
  };

  /** Reads the display name from the boundary's own manifest; the registry does not copy it. */
  function listed(entry: PersistedApplicationProject): ListedApplicationProject {
    const managed = isManagedProjectRoot(entry.root, currentSettings.defaultProjectsDir);
    try {
      const manifest = parseProjectManifest(readFileSync(join(entry.root, projectManifestFile), "utf8"));
      const coverVersion = statProjectCoverSync(entry.root);
      return {
        ...entry,
        name: manifest.name,
        exists: true,
        managed,
        ...(coverVersion === undefined ? {} : { coverVersion }),
      };
    } catch {
      return { ...entry, name: basename(entry.root), exists: false, managed };
    }
  }

  function allocateId(name: string, root: string): string {
    const base = slugifyProjectId(name, root);
    if (!projects.has(base)) return base;
    for (let index = 2; index < 10_000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!projects.has(candidate)) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 8)}`;
  }

  async function saveProjects(): Promise<void> {
    await writeJsonAtomic(projectsPath, {
      format: projectsFormat,
      projects: [...projects.values()],
    } satisfies ProjectsFile);
  }

  async function saveSettings(settings: ApplicationSettings): Promise<void> {
    await writeJsonAtomic(settingsPath, {
      format: settingsFormat,
      settings,
    } satisfies SettingsFile);
  }

  async function refreshDiscoveredProjects(): Promise<boolean> {
    const dir = currentSettings.defaultProjectsDir;
    const info = await stat(dir).catch(() => undefined);
    if (info?.isDirectory() !== true) return false;
    const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
    let changed = false;
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
      const candidate = join(dir, entry.name);
      const manifestPath = join(candidate, projectManifestFile);
      const manifestStat = await stat(manifestPath).catch(() => undefined);
      if (manifestStat?.isFile() !== true) continue;
      const canonical = await realpath(candidate).catch(() => undefined);
      if (canonical === undefined) continue;
      const manifest = await readNodeProjectManifest(canonical).catch(() => undefined);
      if (manifest === undefined) continue;
      if (byRoot.has(canonical)) continue;
      const id = allocateId(manifest.name, canonical);
      projects.set(id, { id, root: canonical, pinned: false });
      byRoot.set(canonical, id);
      changed = true;
    }
    if (changed) await enqueue(saveProjects);
    return changed;
  }

  return {
    settings: () => structuredClone(currentSettings),
    async updateSettings(patch) {
      return await enqueue(async () => {
        const next = normalizeSettings(applySettingsPatch(currentSettings, patch), defaults);
        await saveSettings(next);
        currentSettings = next;
        return structuredClone(next);
      });
    },
    listProjects() {
      return [...projects.values()].map(listed);
    },
    projectById: (id) => {
      const entry = projects.get(id);
      return entry === undefined ? undefined : listed(entry);
    },
    projectByRoot: (root) => {
      const id = byRoot.get(root);
      const entry = id === undefined ? undefined : projects.get(id);
      return entry === undefined ? undefined : listed(entry);
    },
    async upsertProject({ root, name, lastOpenedAt }) {
      return await enqueue(async () => {
        const existingId = byRoot.get(root);
        if (existingId !== undefined) {
          const prev = projects.get(existingId)!;
          const updated: PersistedApplicationProject = {
            ...prev,
            ...(lastOpenedAt === undefined ? {} : { lastOpenedAt }),
          };
          projects.set(existingId, updated);
          await saveProjects();
          return listed(updated);
        }
        const id = allocateId(name, root);
        const created: PersistedApplicationProject = {
          id,
          root,
          pinned: false,
          ...(lastOpenedAt === undefined ? {} : { lastOpenedAt }),
        };
        projects.set(id, created);
        byRoot.set(root, id);
        await saveProjects();
        return listed(created);
      });
    },
    async updateProject(id, patch) {
      return await enqueue(async () => {
        const existing = projects.get(id);
        if (existing === undefined) throw new Error(`Project ${id} is not registered.`);
        const updated: PersistedApplicationProject = {
          ...existing,
          ...(patch.pinned === undefined ? {} : { pinned: patch.pinned }),
          ...(patch.lastOpenedAt === undefined ? {} : { lastOpenedAt: patch.lastOpenedAt }),
        };
        projects.set(id, updated);
        await saveProjects();
        return listed(updated);
      });
    },
    async removeProject(id) {
      await enqueue(async () => {
        const existing = projects.get(id);
        if (existing === undefined) return;
        projects.delete(id);
        byRoot.delete(existing.root);
        await saveProjects();
      });
    },
    refreshDiscoveredProjects,
  };
}
