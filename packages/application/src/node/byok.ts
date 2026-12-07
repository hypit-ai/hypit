import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync } from "node:fs";
import { mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type {
  ApplicationByokOverride,
  ApplicationByokProvider,
  ApplicationByokStore,
  ApplicationByokUpsertInput,
} from "../types.js";

const byokFormat = "hypit.application-byok";
const byokSecretsFormat = "hypit.application-byok-secrets";
const validProviders = new Set<ApplicationByokProvider>(["hypihub", "openai-compatible", "fal", "replicate", "custom"]);

type PersistedByokRule = {
  readonly id: string;
  readonly label: string;
  readonly provider: ApplicationByokProvider;
  readonly baseUrl: string;
  readonly enabled: boolean;
  readonly models: readonly string[];
  readonly updatedAt: string;
};

type ByokFile = {
  readonly format: typeof byokFormat;
  readonly rules: readonly PersistedByokRule[];
};

type ByokSecretsFile = {
  readonly format: typeof byokSecretsFormat;
  readonly keys: Readonly<Record<string, string>>;
};

function readJsonSync<T>(path: string): T | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return undefined;
  }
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

function keyHint(secret: string | undefined): string | undefined {
  if (!secret || secret.length === 0) return undefined;
  if (secret.length <= 8) return `${secret.slice(0, 2)}••••`;
  return `${secret.slice(0, 4)}…${secret.slice(-4)}`;
}

function normalizeProvider(value: unknown): ApplicationByokProvider {
  if (typeof value === "string" && validProviders.has(value as ApplicationByokProvider)) {
    return value as ApplicationByokProvider;
  }
  throw new Error("Unsupported BYOK provider type.");
}

function normalizeBaseUrl(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed.length === 0) throw new Error("Provider base URL is required.");
  const url = new URL(trimmed);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname))) {
    throw new Error("Provider base URL must use https:// (or localhost http://).");
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new Error("Provider base URL must not contain credentials, query, or hash.");
  }
  return url.href.replace(/\/+$/u, "");
}

function normalizeModels(models: readonly string[] | undefined): readonly string[] {
  if (!Array.isArray(models)) return [];
  const seen = new Set<string>();
  const normalized: string[] = [];
  for (const item of models) {
    if (typeof item !== "string") continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || seen.has(trimmed)) continue;
    seen.add(trimmed);
    normalized.push(trimmed);
  }
  return normalized;
}

function slugifyId(label: string): string {
  const stem = label.trim().toLowerCase().replace(/[^a-z0-9]+/gu, "-").replace(/^-+|-+$/gu, "").slice(0, 32);
  return stem.length > 0 ? stem : `byok-${randomUUID().slice(0, 8)}`;
}

export function openNodeApplicationByokStore(options: { readonly dataRoot: string }): ApplicationByokStore {
  const rulesPath = join(options.dataRoot, "application", "byok.json");
  const secretsPath = join(options.dataRoot, "credentials", "byok.secrets.json");

  const rules = new Map<string, PersistedByokRule>();
  const secrets = new Map<string, string>();

  const rawRules = readJsonSync<ByokFile>(rulesPath);
  if (rawRules?.format === byokFormat && Array.isArray(rawRules.rules)) {
    for (const rule of rawRules.rules) {
      if (
        typeof rule?.id === "string" && rule.id.length > 0
        && typeof rule.label === "string" && rule.label.trim().length > 0
        && validProviders.has(rule.provider)
        && typeof rule.baseUrl === "string" && rule.baseUrl.length > 0
        && typeof rule.enabled === "boolean"
      ) {
        rules.set(rule.id, {
          id: rule.id,
          label: rule.label.trim(),
          provider: rule.provider,
          baseUrl: rule.baseUrl,
          enabled: rule.enabled,
          models: normalizeModels(rule.models),
          updatedAt: typeof rule.updatedAt === "string" ? rule.updatedAt : new Date().toISOString(),
        });
      }
    }
  }

  const rawSecrets = readJsonSync<ByokSecretsFile>(secretsPath);
  if (rawSecrets?.format === byokSecretsFormat && rawSecrets.keys !== null && typeof rawSecrets.keys === "object") {
    for (const [id, secret] of Object.entries(rawSecrets.keys)) {
      if (typeof secret === "string" && secret.trim().length > 0) secrets.set(id, secret.trim());
    }
  }

  let writeQueue: Promise<void> = Promise.resolve();
  const enqueue = <T>(action: () => Promise<T>): Promise<T> => {
    const run = writeQueue.then(action, action);
    writeQueue = run.then(() => undefined, () => undefined);
    return run;
  };

  function toProjection(rule: PersistedByokRule): ApplicationByokOverride {
    const secret = secrets.get(rule.id);
    const hint = keyHint(secret);
    return {
      ...rule,
      hasApiKey: secret !== undefined && secret.length > 0,
      ...(hint === undefined ? {} : { keyHint: hint }),
    };
  }

  async function persist(): Promise<void> {
    mkdirSync(dirname(rulesPath), { recursive: true, mode: 0o700 });
    mkdirSync(dirname(secretsPath), { recursive: true, mode: 0o700 });
    await writeJsonAtomic(rulesPath, {
      format: byokFormat,
      rules: [...rules.values()],
    } satisfies ByokFile);
    await writeJsonAtomic(secretsPath, {
      format: byokSecretsFormat,
      keys: Object.fromEntries(secrets.entries()),
    } satisfies ByokSecretsFile);
  }

  function allocateId(label: string): string {
    const base = slugifyId(label);
    if (!rules.has(base)) return base;
    for (let index = 2; index < 10_000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!rules.has(candidate)) return candidate;
    }
    return `${base}-${randomUUID().slice(0, 8)}`;
  }

  return {
    list: () => [...rules.values()].map(toProjection),
    readApiKey: (id) => secrets.get(id),
    async upsert(input: ApplicationByokUpsertInput): Promise<ApplicationByokOverride> {
      return await enqueue(async () => {
        const label = input.label.trim();
        if (label.length === 0) throw new Error("BYOK rule label must be non-empty.");
        const provider = normalizeProvider(input.provider);
        const baseUrl = normalizeBaseUrl(input.baseUrl);
        const existingId = input.id?.trim();
        const id = existingId && existingId.length > 0 ? existingId : allocateId(label);
        const prev = rules.get(id);
        const next: PersistedByokRule = {
          id,
          label,
          provider,
          baseUrl,
          enabled: input.enabled ?? prev?.enabled ?? true,
          models: input.models === undefined ? (prev?.models ?? []) : normalizeModels(input.models),
          updatedAt: new Date().toISOString(),
        };
        rules.set(id, next);
        if (input.clearApiKey === true) {
          secrets.delete(id);
        } else if (typeof input.apiKey === "string" && input.apiKey.trim().length > 0) {
          secrets.set(id, input.apiKey.trim());
        }
        await persist();
        return toProjection(next);
      });
    },
    async remove(id: string): Promise<void> {
      await enqueue(async () => {
        if (!rules.has(id) && !secrets.has(id)) return;
        rules.delete(id);
        secrets.delete(id);
        await persist();
      });
    },
  };
}
