import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import type { ReferencePrice } from "@hypit/execution";
import { quoteHypiHub, type HypiHubUsage } from "./pricing.js";
import { HypiHubClient, record } from "./client.js";
import { readOperations, visualVariants, type VisualVariant } from "./visual.js";
import { HypiHubServiceError } from "./errors.js";
import { legacyPersonReferenceModels, legacySplitModeCards } from "./legacy-routes.js";

export type ApiEndpoint = "images" | "image_edits" | "videos" | "audio_speech" | "audio_music" | "transcriptions";
const paths: Record<ApiEndpoint, string> = {
  images: "/images/generations", image_edits: "/images/edits", videos: "/videos",
  audio_speech: "/audio/speech", audio_music: "/audio/music", transcriptions: "/audio/transcriptions",
};
export const endpointPath = (endpoint: ApiEndpoint): string => paths[endpoint];

export type Selection = {
  readonly endpoint: ApiEndpoint;
  readonly variant?: {
    readonly mode: string;
    readonly taskType?: string;
    readonly roles: readonly string[];
    readonly images: number;
    readonly videos: number;
    readonly audios: number;
    readonly mask?: boolean;
    readonly resolution?: string;
    readonly aspectRatio?: string;
    readonly duration?: number;
    readonly generateAudio?: boolean;
    readonly watermark?: boolean;
    readonly background?: string;
    readonly quality?: string;
    readonly outputFormat?: string;
    readonly n?: number;
    readonly seed?: number;
  };
  /** Scalar wire parameters for tool protocols, validated against `specification.tool_variants`. */
  readonly toolParams?: Readonly<Record<string, unknown>>;
};

function inList(value: string | undefined, allowed: unknown): boolean {
  return value === undefined || Array.isArray(allowed) && allowed.some(item =>
    typeof item === "string" && item.toLowerCase() === value.toLowerCase());
}

function inOpenList(value: string | undefined, allowed: unknown): boolean {
  if (value === undefined || allowed === undefined || allowed === null) return true;
  return inList(value, allowed);
}

function inRange(value: number | undefined, min: unknown, max: unknown): boolean {
  return value === undefined || (typeof min !== "number" || value >= min) && (typeof max !== "number" || value <= max);
}

function fitsDuration(duration: number | undefined, params: Readonly<Record<string, unknown>>): boolean {
  if (duration === undefined) return true;
  if (Array.isArray(params.seconds_special) && params.seconds_special.includes(duration)) return true;
  return inRange(duration, params.seconds_min, params.seconds_max);
}

function fitsVariant(option: VisualVariant, selected: NonNullable<Selection["variant"]>): boolean {
  const { variant: candidate, member } = option;
  if (option.mode !== selected.mode || !selected.roles.some(role => role === candidate.reference_role)
    || (member?.quality !== undefined && member.quality !== selected.quality)
    || (typeof candidate.task_type === "string" && selected.taskType !== undefined && candidate.task_type !== selected.taskType)
    || !inRange(selected.images, candidate.images_min, candidate.images_max)
    || !inRange(selected.videos, candidate.videos_min, candidate.videos_max ?? 0)
    || !inRange(selected.audios, candidate.audios_min, candidate.audios_max ?? 0)
    || !inRange(selected.images + selected.videos + selected.audios, candidate.references_min, candidate.references_max)
    || !inRange(selected.images + (selected.n ?? 1), undefined, candidate.images_and_outputs_max)
    || (selected.mask && candidate.mask !== true)) return false;
  const params = record(candidate.parameters, "catalogue parameters");
  const controls = params.controls === undefined ? {} : record(params.controls, "catalogue controls");
  return inList(selected.resolution, params.resolutions ?? (params.resolution ? [params.resolution] : []))
    && inList(selected.aspectRatio, params.aspect_ratios)
    && inList(selected.background, params.backgrounds)
    && inList(selected.quality === "auto" ? undefined : selected.quality, params.quality ? [params.quality] : [])
    && inOpenList(selected.outputFormat, params.output_formats)
    && fitsDuration(selected.duration, params)
    && inRange(selected.n, params.n_min, params.n_max)
    && (selected.generateAudio !== true || params.generate_audio === true)
    && (selected.watermark !== true || controls.watermark === "supported" || controls.watermark === "forwarded_unreviewed")
    && (selected.seed === undefined || controls.seed === "supported" || controls.seed === "forwarded_unreviewed");
}

function readToolVariants(card: HypiHubCard): readonly Readonly<Record<string, unknown>>[] {
  const raw = card.specification?.tool_variants;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item));
}

function fitsToolVariant(
  variant: Readonly<Record<string, unknown>>,
  params: Readonly<Record<string, unknown>>,
): boolean {
  const declared = Array.isArray(variant.parameters)
    ? variant.parameters.filter((item): item is Record<string, unknown> => item !== null && typeof item === "object" && !Array.isArray(item))
    : undefined;
  if (declared === undefined) return true;
  const byName = new Map<string, Readonly<Record<string, unknown>>>();
  for (const param of declared) {
    if (typeof param.name === "string") byName.set(param.name, param);
  }
  for (const [name, value] of Object.entries(params)) {
    if (value === undefined) continue;
    const spec = byName.get(name);
    if (spec === undefined) return false;
    if (Array.isArray(spec.enum) && spec.enum.length > 0) {
      if (typeof value === "string") {
        if (!inList(value, spec.enum)) return false;
      } else if (Array.isArray(value)) {
        if (!value.every(item => typeof item === "string" && inList(item, spec.enum))) return false;
      }
    }
    if (Array.isArray(spec.numbers) && spec.numbers.length > 0 && typeof value === "number") {
      if (!spec.numbers.includes(value)) return false;
    }
    if (typeof value === "number" && !inRange(value, spec.minimum, spec.maximum)) {
      return false;
    }
  }
  return true;
}

function canonicalJson(value: unknown): unknown {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(canonicalJson);
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value as Record<string, unknown>).sort()) {
    const entry = (value as Record<string, unknown>)[key];
    if (entry !== undefined) out[key] = canonicalJson(entry);
  }
  return out;
}

/**
 * Normalize a HypiHub rate card into a stable signature for drift checks between quote and submit.
 * Preserves whether free allowance is available (`remaining > 0`) without false-rejecting concurrent
 * requests as `remaining` counts down from e.g. 5 to 4.
 */
function canonicalPricingSignature(pricing: Readonly<Record<string, unknown>> | undefined): string {
  if (pricing === undefined) return "none";
  const normalized: Record<string, unknown> = { ...pricing };
  delete normalized.unit;
  if (normalized.allowance !== null && typeof normalized.allowance === "object" && !Array.isArray(normalized.allowance)) {
    const allowance = { ...(normalized.allowance as Record<string, unknown>) };
    const remaining = typeof allowance.remaining === "number" && Number.isFinite(allowance.remaining) ? allowance.remaining : 0;
    delete allowance.remaining;
    allowance.has_remaining = remaining > 0;
    normalized.allowance = allowance;
  }
  return JSON.stringify(canonicalJson(normalized));
}

/** One model card from HypiHub's `/v1/models` or `/api/hub/public/models` catalogue. */
export type HypiHubCard = {
  readonly id: string;
  readonly names: ReadonlySet<string>;
  readonly endpoints: ReadonlySet<string>;
  readonly visual: readonly VisualVariant[];
  readonly specification: Readonly<Record<string, unknown>> | undefined;
  /** The card's published retail rates, in USD and in HypiHub credits. */
  readonly pricing: Readonly<Record<string, unknown>> | undefined;
  /** Optional upload policies declared by the card (e.g. `{ person_reference: true }`). */
  readonly uploads: Readonly<Record<string, unknown>> | undefined;
};

function readCard(value: unknown): HypiHubCard | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const card = value as Record<string, unknown>;
  const id = typeof card.id === "string" && card.id !== ""
    ? card.id
    : typeof card.public_id === "string" && card.public_id !== ""
      ? card.public_id
      : undefined;
  if (id === undefined) return undefined;
  const names = [id, card.id, card.public_id, card.canonical_name, ...(Array.isArray(card.aliases) ? card.aliases : [])]
    .filter((name): name is string => typeof name === "string" && name !== "");
  const specification = card.specification !== null && typeof card.specification === "object" && !Array.isArray(card.specification)
    ? card.specification as Record<string, unknown> : undefined;
  const pricing = card.pricing !== null && typeof card.pricing === "object" && !Array.isArray(card.pricing)
    ? card.pricing as Record<string, unknown> : undefined;
  const uploads = card.uploads !== null && typeof card.uploads === "object" && !Array.isArray(card.uploads)
    ? card.uploads as Record<string, unknown> : undefined;
  // Read member specifications only for the requested card, once per catalog response.
  let visual: readonly VisualVariant[] | undefined;
  return {
    id,
    names: new Set(names),
    specification,
    pricing,
    uploads,
    get visual() { return visual ??= visualVariants(specification, readOperations(card.operations, id)); },
    endpoints: new Set(Array.isArray(card.endpoints) ? card.endpoints.filter(item => typeof item === "string") : []),
  };
}

function findCard(cards: readonly HypiHubCard[], targetId: string): HypiHubCard | undefined {
  return cards.find(entry => entry.id === targetId) ?? cards.find(entry => entry.names.has(targetId));
}

function resolveCardForCapability(cards: readonly HypiHubCard[], capability: string, mode?: string): HypiHubCard | undefined {
  const unified = findCard(cards, capability);
  if (unified !== undefined) return unified;
  const split = legacySplitModeCards[capability];
  if (split === undefined || mode === undefined) return undefined;
  const targetId = split[mode];
  return targetId === undefined ? undefined : findCard(cards, targetId);
}

function applyLegacyUploads(capability: string, card: HypiHubCard): HypiHubCard {
  if (card.uploads?.person_reference !== undefined || !legacyPersonReferenceModels.has(capability)) {
    return card;
  }
  return { ...card, uploads: { ...card.uploads, person_reference: true } };
}

function parseUpdatedAt(raw: unknown, fallback: string): string {
  if (typeof raw === "number" && Number.isFinite(raw) && raw > 0) {
    const ms = raw < 1e12 ? raw * 1000 : raw;
    return new Date(ms).toISOString();
  }
  if (typeof raw === "string" && raw.trim() !== "") {
    const parsed = Date.parse(raw);
    if (Number.isFinite(parsed)) return new Date(parsed).toISOString();
  }
  return fallback;
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

type StoredPublicCatalog = {
  readonly format: "hypit.hypihub-public-catalog.v1";
  readonly origin: string;
  readonly etag?: string;
  readonly updatedAt: string;
  readonly fetchedAt: string;
  readonly data: readonly unknown[];
};

type PublicCatalogState = {
  readonly cards: readonly HypiHubCard[];
  readonly rawData: readonly unknown[];
  readonly updatedAt: string;
  readonly fetchedAt: string;
  readonly freshness: "live" | "cached";
  readonly etag?: string;
  readonly checkedAt: number;
};

async function readStoredPublicCatalog(filePath: string, expectedOrigin: string): Promise<PublicCatalogState | undefined> {
  try {
    const parsed = JSON.parse(await readFile(filePath, "utf8")) as Partial<StoredPublicCatalog>;
    if (
      parsed.format !== "hypit.hypihub-public-catalog.v1"
      || parsed.origin !== expectedOrigin
      || typeof parsed.updatedAt !== "string"
      || typeof parsed.fetchedAt !== "string"
      || !Array.isArray(parsed.data)
    ) {
      return undefined;
    }
    const cards = parsed.data.flatMap(item => readCard(item) ?? []);
    return {
      cards,
      rawData: parsed.data,
      updatedAt: parsed.updatedAt,
      fetchedAt: parsed.fetchedAt,
      freshness: "cached",
      ...(typeof parsed.etag === "string" && parsed.etag !== "" ? { etag: parsed.etag } : {}),
      checkedAt: 0,
    };
  } catch {
    return undefined;
  }
}

async function writeStoredPublicCatalog(filePath: string, payload: StoredPublicCatalog): Promise<void> {
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFile(tempPath, JSON.stringify(payload) + "\n", { encoding: "utf8", mode: 0o600 });
    await rename(tempPath, filePath);
  } catch {
    await rm(tempPath, { force: true }).catch(() => undefined);
  }
}

export type HypiHubModelsOptions = {
  readonly publicCachePath?: string;
  readonly ttlMs?: number;
};

/**
 * Resolves live HypiHub account cards (`/v1/models`) for authorized operations and
 * unauthenticated public reference prices (`/api/hub/public/models`) with explicit provenance.
 */
export class HypiHubModels {
  readonly #client: HypiHubClient;
  readonly #publicCachePath: string | undefined;
  readonly #ttl: number;
  #read: { readonly at: number; readonly cards: Promise<readonly HypiHubCard[]> } | undefined;
  readonly #detailInFlight = new Map<string, Promise<HypiHubCard | undefined>>();
  #publicState: PublicCatalogState | undefined;
  #publicDiskLoaded = false;
  #publicFailedAt = 0;
  #publicInFlight: Promise<PublicCatalogState | undefined> | undefined;

  constructor(client: HypiHubClient, options: HypiHubModelsOptions = {}) {
    this.#client = client;
    this.#publicCachePath = options.publicCachePath;
    this.#ttl = options.ttlMs ?? 5 * 60_000;
  }

  /** Drop cached model cards (e.g. when the Hypit account signs in or out so allowance updates immediately). */
  invalidate(): void {
    this.#read = undefined;
    this.#detailInFlight.clear();
    this.#publicFailedAt = 0;
    if (this.#publicState !== undefined) {
      this.#publicState = { ...this.#publicState, checkedAt: 0 };
    }
  }

  /**
   * Fetch live account detail for one model (`/v1/models/<model>`), coalescing concurrent
   * in-flight lookups for the same model without caching stale results across waves.
   */
  async modelDetail(model: string, signal: AbortSignal): Promise<HypiHubCard | undefined> {
    signal.throwIfAborted();
    const existing = this.#detailInFlight.get(model);
    if (existing !== undefined) return await waitFor(existing, signal);
    const modelPath = model.split("/").map(encodeURIComponent).join("/");
    const work = this.#client.json(`/models/${modelPath}`, AbortSignal.timeout(15_000))
      .then(raw => readCard(raw))
      .finally(() => {
        if (this.#detailInFlight.get(model) === work) this.#detailInFlight.delete(model);
      });
    this.#detailInFlight.set(model, work);
    void work.catch(() => undefined);
    return await waitFor(work, signal);
  }

  /** One shared read serves every caller, so it runs on its own timeout; each caller stops waiting on its own signal. */
  async cards(signal: AbortSignal): Promise<readonly HypiHubCard[]> {
    signal.throwIfAborted();
    const current = this.#read;
    if (current !== undefined && Date.now() - current.at < this.#ttl) return await waitFor(current.cards, signal);
    const cards = this.#client.json("/models", AbortSignal.timeout(15_000)).then(catalogue => {
      if (!Array.isArray(catalogue.data)) throw new HypiHubServiceError("hypihub-catalogue-invalid", "Hypit returned an invalid model catalogue.");
      return catalogue.data.flatMap(item => readCard(item) ?? []);
    });
    const read = { at: Date.now(), cards };
    this.#read = read;
    cards.catch(() => { if (this.#read === read) this.#read = { at: Date.now() - this.#ttl + 15_000, cards }; });
    return await waitFor(cards, signal);
  }

  /** Fetch or revalidate HypiHub's public reference catalogue with ETag and local disk fallback. */
  async publicCatalog(signal: AbortSignal): Promise<PublicCatalogState | undefined> {
    signal.throwIfAborted();
    const now = Date.now();
    if (this.#publicState !== undefined && now - this.#publicState.checkedAt < this.#ttl) {
      return this.#publicState;
    }
    if (this.#publicState === undefined && this.#publicFailedAt > 0 && now - this.#publicFailedAt < 15_000) {
      return undefined;
    }
    if (this.#publicInFlight !== undefined) {
      return await waitFor(this.#publicInFlight, signal);
    }
    const work = (async (): Promise<PublicCatalogState | undefined> => {
      if (!this.#publicDiskLoaded) {
        this.#publicDiskLoaded = true;
        if (this.#publicState === undefined && this.#publicCachePath !== undefined) {
          this.#publicState = await readStoredPublicCatalog(this.#publicCachePath, this.#client.origin);
        }
      }
      const baseline = this.#publicState;
      try {
        const result = await this.#client.publicModels(AbortSignal.timeout(15_000), baseline?.etag);
        const fetchedAt = new Date().toISOString();
        if (result.status === 304 && baseline !== undefined) {
          const nextEtag = result.etag ?? baseline.etag;
          const next: PublicCatalogState = {
            cards: baseline.cards,
            rawData: baseline.rawData,
            updatedAt: baseline.updatedAt,
            ...(nextEtag === undefined ? {} : { etag: nextEtag }),
            fetchedAt,
            freshness: "live",
            checkedAt: Date.now(),
          };
          this.#publicState = next;
          this.#publicFailedAt = 0;
          if (this.#publicCachePath !== undefined) {
            await writeStoredPublicCatalog(this.#publicCachePath, {
              format: "hypit.hypihub-public-catalog.v1",
              origin: this.#client.origin,
              ...(next.etag === undefined ? {} : { etag: next.etag }),
              updatedAt: next.updatedAt,
              fetchedAt: next.fetchedAt,
              data: next.rawData,
            });
          }
          return next;
        }
        if (result.status === 200 && Array.isArray(result.body.data)) {
          const rawData = result.body.data;
          const cards = rawData.flatMap(item => readCard(item) ?? []);
          const updatedAt = parseUpdatedAt(result.body.updated_at ?? result.body.updatedAt, fetchedAt);
          const next: PublicCatalogState = {
            cards,
            rawData,
            updatedAt,
            fetchedAt,
            freshness: "live",
            ...(result.etag === undefined ? {} : { etag: result.etag }),
            checkedAt: Date.now(),
          };
          this.#publicState = next;
          this.#publicFailedAt = 0;
          if (this.#publicCachePath !== undefined) {
            await writeStoredPublicCatalog(this.#publicCachePath, {
              format: "hypit.hypihub-public-catalog.v1",
              origin: this.#client.origin,
              ...(next.etag === undefined ? {} : { etag: next.etag }),
              updatedAt: next.updatedAt,
              fetchedAt: next.fetchedAt,
              data: rawData,
            });
          }
          return next;
        }
      } catch {
        // Fall through to cached disk/memory baseline when unreachable.
      }
      if (baseline !== undefined) {
        const cached: PublicCatalogState = {
          ...baseline,
          freshness: "cached",
          checkedAt: Date.now() - this.#ttl + 15_000,
        };
        this.#publicState = cached;
        return cached;
      }
      this.#publicFailedAt = Date.now();
      return undefined;
    })().finally(() => {
      if (this.#publicInFlight === work) this.#publicInFlight = undefined;
    });
    this.#publicInFlight = work;
    return await waitFor(work, signal);
  }

  async reference(
    capability: string,
    mode: string | undefined,
    usage: HypiHubUsage,
    selection: Selection | ((card: HypiHubCard) => Selection) | undefined,
    signal: AbortSignal,
  ): Promise<ReferencePrice | undefined> {
    const state = await this.publicCatalog(signal);
    if (!state) return undefined;
    const card = resolveCardForCapability(state.cards, capability, mode);
    if (!card) return undefined;
    const resolvedSelection = typeof selection === "function" ? selection(card) : selection;
    const offering = resolvedSelection ? resolveOffering(card, resolvedSelection) : card;
    if (!offering) return undefined;
    const price = quoteHypiHub(offering, usage);
    if (price.kind !== "estimate" && (price.kind !== "rates" || !price.rates.length)) return undefined;
    return {
      ...price,
      origin: this.#client.origin,
      scope: "public-reference",
      updatedAt: state.updatedAt,
      freshness: state.freshness,
      fetchedAt: state.fetchedAt,
    };
  }

  private async accountCard(capability: string, mode: string | undefined, signal: AbortSignal): Promise<HypiHubCard | undefined> {
    const cards = await this.cards(signal);
    const card = resolveCardForCapability(cards, capability, mode);
    return card === undefined ? undefined : applyLegacyUploads(capability, card);
  }

  async card(capability: string, signal: AbortSignal): Promise<HypiHubCard | undefined> {
    return await this.accountCard(capability, undefined, signal);
  }

  async modeCards(capability: string, signal: AbortSignal): Promise<ReadonlyMap<string, HypiHubCard> | undefined> {
    const cards = await this.cards(signal);
    if (findCard(cards, capability) !== undefined) return undefined;
    const mapping = legacySplitModeCards[capability];
    if (mapping === undefined) return undefined;
    const matched = new Map<string, HypiHubCard>();
    for (const [mode, cardId] of Object.entries(mapping)) {
      const card = findCard(cards, cardId);
      if (card !== undefined) matched.set(mode, applyLegacyUploads(capability, card));
    }
    return matched;
  }

  async require(capability: string, mode: string | undefined, endpoint: ApiEndpoint | readonly ApiEndpoint[],
    signal: AbortSignal): Promise<HypiHubCard> {
    const card = await this.accountCard(capability, mode, signal);
    if (!card) throw new HypiHubServiceError("hypihub-model-unlisted",
      `The Hypit catalogue does not list ${capability}${mode ? " in mode " + mode : ""}.`);
    const choices = typeof endpoint === "string" ? [endpoint] : endpoint;
    if (choices.some(op => card.endpoints.has(op))) return card;
    throw new HypiHubServiceError("hypihub-model-operation-unavailable",
      `Hypit does not offer ${choices.join(" or ")} for ${card.id}.`);
  }
}

/** Resolve a price and a wire operation together, including visual family members and tool variants. */
function resolveOffering(card: HypiHubCard, selection: Selection) {
  if (!card.endpoints.has(selection.endpoint)) return undefined;
  const { variant, toolParams } = selection;
  const matches = variant ? card.visual.filter(option => fitsVariant(option, variant)) : [];
  if (variant && !matches.length) return undefined;
  const chosen = matches.find(option => option.variant.reference_role === variant?.roles[0]) ?? matches[0];
  const member = chosen?.member;
  if (matches.some(option => option.member !== member)) return undefined;

  const toolVariants = variant === undefined ? readToolVariants(card) : [];
  let matchedToolVariants = toolVariants;
  if (variant === undefined && toolVariants.length > 0 && toolParams !== undefined) {
    matchedToolVariants = toolVariants.filter(item => fitsToolVariant(item, toolParams));
    if (matchedToolVariants.length === 0) return undefined;
  }
  const toolOperations = [...new Set(
    matchedToolVariants.map(item => typeof item.operation === "string" ? item.operation : "").filter(Boolean),
  )];
  return {
    id: card.id,
    pricing: member ? member.pricing : card.pricing,
    member,
    frameAsReference: variant?.mode === "frames" && chosen?.variant.reference_role === "reference_image",
    hasToolVariants: toolVariants.length > 0,
    toolOperations,
  };
}

export type ResolvedOffering = NonNullable<ReturnType<typeof resolveOffering>>;

export function requireOffering(card: HypiHubCard, selection: Selection): ResolvedOffering {
  const offering = resolveOffering(card, selection);
  if (!offering) throw new HypiHubServiceError("hypihub-input-unsupported",
    `${card.id} does not list a matching ${selection.variant?.mode ?? selection.endpoint} variant for this request.`);
  return offering;
}

export async function verifyOffering(models: HypiHubModels, model: string, selection: Selection, signal: AbortSignal,
  expected?: ResolvedOffering): Promise<void> {
  const card = await models.modelDetail(model, signal);
  if (!card || card.id !== model || !card.endpoints.has(selection.endpoint)) {
    models.invalidate();
    throw new HypiHubServiceError("hypihub-model-operation-unavailable",
      `The selected Hypit account does not list ${selection.endpoint} for ${model}.`);
  }
  const current = requireOffering(card, selection);
  if (expected !== undefined) {
    if (selection.variant) {
      if (current.member?.model !== expected.member?.model || current.member?.operation !== expected.member?.operation
        || current.member?.quality !== expected.member?.quality || current.frameAsReference !== expected.frameAsReference) {
        models.invalidate();
        throw new HypiHubServiceError("hypihub-model-operation-unavailable", `The selected operation changed for ${model}.`);
      }
    } else if (expected.hasToolVariants) {
      if (!current.hasToolVariants
        || (expected.toolOperations.length > 0 && !expected.toolOperations.some(op => current.toolOperations.includes(op)))) {
        models.invalidate();
        throw new HypiHubServiceError("hypihub-model-operation-unavailable", `The selected tool variant changed for ${model}.`);
      }
    }
    if (canonicalPricingSignature(current.pricing) !== canonicalPricingSignature(expected.pricing)) {
      models.invalidate();
      throw new HypiHubServiceError("hypihub-pricing-changed", `The published pricing changed for ${model}. Refresh the quote.`);
    }
  }
}
