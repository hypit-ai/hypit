import { HypiHubClient, record } from "./client.js";
import { HypiHubServiceError } from "./errors.js";

export type Operation = "images" | "image_edits" | "videos" | "audio_speech" | "transcriptions";
export type Offering = { readonly model: string; readonly operation: Operation };
const paths: Record<Operation, string> = {
  images: "/images/generations", image_edits: "/images/edits", videos: "/videos",
  audio_speech: "/audio/speech", transcriptions: "/audio/transcriptions",
};
export const operationPath = (operation: Operation): string => paths[operation];

export type Selection = Offering & {
  readonly variant?: {
    readonly operation: string;
    readonly roles: readonly string[];
    readonly images: number;
    readonly videos: number;
    readonly audios: number;
    readonly mask?: boolean;
    readonly resolution?: string;
    readonly aspectRatio?: string;
    readonly duration?: number;
    readonly generateAudio?: boolean;
    readonly background?: string;
    readonly quality?: string;
    readonly outputFormat?: string;
    readonly n?: number;
    readonly seed?: number;
  };
};

function inList(value: string | undefined, allowed: unknown): boolean {
  return value === undefined || Array.isArray(allowed) && allowed.some(item =>
    typeof item === "string" && item.toLowerCase() === value.toLowerCase());
}

function inRange(value: number | undefined, min: unknown, max: unknown): boolean {
  return value === undefined || (typeof min !== "number" || value >= min) && (typeof max !== "number" || value <= max);
}

function fitsVariant(raw: unknown, selected: NonNullable<Selection["variant"]>): boolean {
  const candidate = record(raw, "catalogue variant");
  if (candidate.operation !== selected.operation || !selected.roles.some(role => role === candidate.reference_role)
    || !inRange(selected.images, candidate.images_min, candidate.images_max)
    || selected.videos > (typeof candidate.videos_max === "number" ? candidate.videos_max : 0)
    || selected.audios > (typeof candidate.audios_max === "number" ? candidate.audios_max : 0)
    || !inRange(selected.images + selected.videos + selected.audios, undefined, candidate.references_max)
    || !inRange(selected.images + (selected.n ?? 1), undefined, candidate.images_and_outputs_max)
    || (selected.mask && candidate.mask !== true)) return false;
  const params = record(candidate.parameters, "catalogue parameters");
  const controls = params.controls === undefined ? {} : record(params.controls, "catalogue controls");
  return inList(selected.resolution, params.resolutions ?? (params.resolution ? [params.resolution] : []))
    && inList(selected.aspectRatio, params.aspect_ratios)
    && inList(selected.background, params.backgrounds)
    && inList(selected.quality === "auto" ? undefined : selected.quality, params.quality ? [params.quality] : [])
    && inList(selected.outputFormat, params.output_formats)
    && inRange(selected.duration, params.seconds_min, params.seconds_max)
    && inRange(selected.n, params.n_min, params.n_max)
    && (selected.generateAudio !== true || params.generate_audio === true)
    && (selected.seed === undefined || controls.seed === "supported" || controls.seed === "forwarded_unreviewed");
}

/** One model card from HypiHub's own `/models` catalogue. */
export type HypiHubCard = {
  readonly id: string;
  readonly names: ReadonlySet<string>;
  readonly operations: ReadonlySet<string>;
  readonly specification: Readonly<Record<string, unknown>> | undefined;
  /** The card's published retail rates, in USD and in HypiHub credits. */
  readonly pricing: Readonly<Record<string, unknown>> | undefined;
  /** Optional upload policies declared by the card (e.g. `{ person_reference: true }`). */
  readonly uploads: Readonly<Record<string, unknown>> | undefined;
};

function readCard(value: unknown): HypiHubCard | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const card = value as Record<string, unknown>;
  if (typeof card.id !== "string") return undefined;
  const names = [card.id, card.public_id, card.canonical_name, ...(Array.isArray(card.aliases) ? card.aliases : [])]
    .filter((name): name is string => typeof name === "string" && name !== "");
  const specification = card.specification !== null && typeof card.specification === "object" && !Array.isArray(card.specification)
    ? card.specification as Record<string, unknown> : undefined;
  const pricing = card.pricing !== null && typeof card.pricing === "object" && !Array.isArray(card.pricing)
    ? card.pricing as Record<string, unknown> : undefined;
  const uploads = card.uploads !== null && typeof card.uploads === "object" && !Array.isArray(card.uploads)
    ? card.uploads as Record<string, unknown> : undefined;
  return { id: card.id, names: new Set(names), specification, pricing, uploads,
    operations: new Set(Array.isArray(card.endpoints) ? card.endpoints.filter(item => typeof item === "string") : []) };
}

function waitFor<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener("abort", abort));
  });
}

/**
 * HypiHub's account catalogue, read through the selected credential and cached briefly. A model is offered by
 * HypiHub exactly when a card lists its canonical id among the card's names.
 */
export class HypiHubModels {
  readonly #client: HypiHubClient;
  readonly #ttl: number;
  #read: { readonly at: number; readonly cards: Promise<readonly HypiHubCard[]> } | undefined;

  constructor(client: HypiHubClient, ttlMs = 5 * 60_000) {
    this.#client = client;
    this.#ttl = ttlMs;
  }

  /** Drop cached model cards (e.g. when the Hypit account signs in or out so allowance updates immediately). */
  invalidate(): void {
    this.#read = undefined;
  }

  /** One shared read serves every caller, so it runs on its own timeout; each caller stops waiting on its own signal. */
  async cards(signal: AbortSignal): Promise<readonly HypiHubCard[]> {
    signal.throwIfAborted();
    const current = this.#read;
    if (current !== undefined && Date.now() - current.at < this.#ttl) return await waitFor(current.cards, signal);
    const cards = this.#client.optionalJson("/models", AbortSignal.timeout(15_000)).then(catalogue => {
      if (!Array.isArray(catalogue.data)) throw new HypiHubServiceError("hypihub-catalogue-invalid", "HypiHub returned an invalid model catalogue.");
      return catalogue.data.flatMap(item => readCard(item) ?? []);
    });
    const read = { at: Date.now(), cards };
    this.#read = read;
    cards.catch(() => { if (this.#read === read) this.#read = { at: Date.now() - this.#ttl + 15_000, cards }; });
    return await waitFor(cards, signal);
  }

  async card(capability: string, signal: AbortSignal): Promise<HypiHubCard | undefined> {
    return (await this.cards(signal)).find(card => card.names.has(capability));
  }

  async require(capability: string, operation: Operation, signal: AbortSignal): Promise<HypiHubCard> {
    const card = await this.card(capability, signal);
    if (card === undefined) {
      throw new HypiHubServiceError("hypihub-model-unlisted", `The HypiHub catalogue does not list ${capability}.`);
    }
    if (!card.operations.has(operation)) {
      throw new HypiHubServiceError("hypihub-model-operation-unavailable", `HypiHub does not offer ${operation} for ${capability}.`);
    }
    return card;
  }
}

export async function verifyOffering(client: HypiHubClient, selection: Selection, signal: AbortSignal): Promise<void> {
  const modelPath = selection.model.split("/").map(encodeURIComponent).join("/");
  const card = await client.json(`/models/${modelPath}`, signal);
  if (!Array.isArray(card.endpoints) || !card.endpoints.includes(selection.operation)) {
    throw new HypiHubServiceError("hypihub-model-operation-unavailable",
      `The selected HypiHub account does not list ${selection.operation} for ${selection.model}.`);
  }
  if (selection.variant === undefined || card.specification === undefined) return;
  const spec = record(card.specification, "catalogue specification");
  const variants = selection.operation === "videos" ? spec.video_variants : spec.image_variants;
  if (Array.isArray(variants) && !variants.some(candidate => fitsVariant(candidate, selection.variant!))) {
    throw new HypiHubServiceError("hypihub-input-unsupported",
      `${selection.model} does not list a matching ${selection.variant.operation} variant for this request on the selected account.`);
  }
}
