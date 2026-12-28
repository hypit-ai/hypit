import type { CapabilityQuote, Money, PriceRate } from "@hypit/execution";
import type { HypiHubCard } from "./catalog.js";

/**
 * HypiHub quotes computed locally from the retail rate card its `/models` catalogue publishes. The arithmetic
 * follows HypiHub's billing formula for the card fields it publishes; HypiHub's admission remains the authority
 * that reserves and settles the charge.
 */

export const creditCurrency = "hypihub.credit";

type Table = Readonly<Record<string, unknown>>;
type Rate = {
  readonly resolution?: string;
  readonly quality?: string;
  readonly seconds?: number;
  readonly flags?: Readonly<Record<string, boolean>>;
  readonly unit: number;
  readonly input: number;
};
type Rates = {
  readonly media: readonly Rate[];
  readonly base: number;
  readonly perSecond: number;
  readonly perInputSecond: number;
  readonly perInputImage: number;
  readonly freeInputImages: number;
  readonly perKChar: number;
  readonly perAudioSecond: number;
  readonly perSecondByFlag: Readonly<Record<string, Readonly<Record<string, number>>>>;
};
type Dims = { resolution: string; quality: string; size: string; flags: Set<string> };
type Units = {
  requests: number;
  images: number;
  inputImages: number;
  seconds: number;
  inputSeconds: number;
  characters: number;
  textBytes: number;
  audioSeconds: number;
};

export type HypiHubSourceVideo = {
  readonly durationSeconds?: number;
  readonly width?: number;
  readonly height?: number;
  readonly frameRate?: number;
};

/** What a request meters, as the HypiHub wire request states it. */
export type HypiHubUsage = {
  /** Scalar fields of the request body, read through the card's media selectors and flag ratios. */
  readonly selectors: Readonly<Record<string, unknown>>;
  /** Video operation label (`generate`, `edit`, `extend`) matched against card estimate policies. */
  readonly videoOperation?: string;
  /** Requested output seconds; -1 asks the model to choose. */
  readonly seconds?: number;
  /** Number of requested outputs/requests (e.g. music variations `n`), defaults to 1. */
  readonly requests?: number;
  readonly images?: number;
  readonly inputImages?: number;
  /** Duration of each reference video, undefined when unknown. */
  readonly referenceVideos?: readonly (number | undefined)[];
  readonly text?: string;
  /** Duration of the audio a request transcribes or separates, undefined when unknown. */
  readonly audioSeconds?: number;
  /** True when the protocol preserves source video duration (explicit instead of relying on own undefined keys). */
  readonly preservesSourceDuration?: boolean;
  /** Caller-supplied source video metadata used for source duration, short-edge resolution tiers, and fps multipliers. */
  readonly sourceVideo?: HypiHubSourceVideo;
  /** Additional billing flags explicitly asserted by a route. */
  readonly flags?: readonly string[];
  /** Metering dimensions unknown prior to remote execution (forces `rates` quote when billable). */
  readonly missing?: readonly string[];
  /** Protocol-specific user-facing billing notes appended to the quote. */
  readonly notes?: readonly string[];
  /** Request fields the amount may depend on; filtered to fields that actually affect this card's pricing. */
  readonly depends: readonly string[];
};

const ladder = ["480p", "720p", "1080p", "2k", "4k", "6k", "8k"];
const builtinFlags = new Set(["audio", "reference_video"]);

function table(value: unknown): Table {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Table : {};
}
function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}
function positiveNum(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}
function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}
function ratios(value: unknown): Readonly<Record<string, number>> {
  return Object.fromEntries(Object.entries(table(value)).flatMap(([key, item]) =>
    typeof item === "number" && Number.isFinite(item) ? [[key.trim().toLowerCase(), item]] : []));
}

function normalizeResolution(value: string): string {
  const label = value.trim().toLowerCase();
  const size = /^(\d+)\s*[x×*]\s*(\d+)$/u.exec(label);
  if (size !== null) {
    const longest = Math.max(Number(size[1]), Number(size[2]));
    return longest >= 7680 ? "8k" : longest >= 5760 ? "6k" : longest >= 3840 ? "4k" : longest >= 2560 ? "2k" : longest >= 1920 ? "1080p" : longest >= 1280 ? "720p" : "480p";
  }
  switch (label) {
    case "4320p": case "8192p": return "8k";
    case "3240p": case "6144p": return "6k";
    case "2160p": case "uhd": case "4096p": return "4k";
    case "1440p": case "qhd": case "wqhd": return "2k";
    case "fhd": return "1080p";
    case "hd": return "720p";
    case "sd": return "480p";
    default: return label;
  }
}

function lookup(map: Readonly<Record<string, number>>, key: string): number | undefined {
  const label = key.trim().toLowerCase();
  return label === "" || !Object.hasOwn(map, label) ? undefined : map[label];
}
function ratio(map: Readonly<Record<string, number>>, key: string): number {
  return lookup(map, key) ?? 1;
}
/** A resolution priced at its own rung, or the nearest lower rung the card prices. */
function byResolution(map: Readonly<Record<string, number>>, key: string): number | undefined {
  if (Object.keys(map).length === 0) return undefined;
  if (key.trim() === "") return lookup(map, "default");
  const exact = lookup(map, key);
  if (exact !== undefined) return exact;
  const rung = ladder.indexOf(normalizeResolution(key));
  for (let index = rung - 1; index >= 0; index -= 1) {
    const lower = lookup(map, ladder[index]!);
    if (lower !== undefined) return lower;
  }
  return undefined;
}
function flagRatio(map: Readonly<Record<string, number>>, flags: ReadonlySet<string>, except = ""): number {
  let product = 1;
  for (const flag of flags) if (flag !== except) product *= lookup(map, flag) ?? 1;
  return product;
}

function readRates(card: Table, money: "usd" | "credits"): Rates {
  const usd = money === "usd";
  const source = usd ? card : table(card.credits);
  const key = (name: string) => usd ? `${name}_usd` : name;
  return {
    media: (Array.isArray(source.media_rates) ? source.media_rates : []).map(table).map(row => ({
      ...(str(row.resolution) === "" ? {} : { resolution: str(row.resolution) }),
      ...(str(row.quality) === "" ? {} : { quality: str(row.quality) }),
      ...(num(row.seconds) === 0 ? {} : { seconds: num(row.seconds) }),
      flags: Object.fromEntries(Object.entries(table(row.flags)).flatMap(([name, on]) => typeof on === "boolean" ? [[name.toLowerCase(), on]] : [])),
      unit: num(usd ? row.unit_usd : row.unit), input: num(usd ? row.input_unit_usd : row.input_unit),
    })),
    base: num(source[key("base")]), perSecond: num(source[key("per_second")]),
    perInputSecond: num(source[key("per_input_second")]), perInputImage: num(source[key("per_input_image")]),
    freeInputImages: num(source.free_input_images ?? card.free_input_images), perKChar: num(source[key("per_k_char")]),
    perAudioSecond: num(source[key("per_audio_second")]),
    perSecondByFlag: Object.fromEntries(Object.entries(table(source[key("per_second_by_flag")])).map(([flag, rows]) => [flag.toLowerCase(), ratios(rows)])),
  };
}

function specificity(rate: Rate): number {
  return Object.keys(rate.flags ?? {}).length + (rate.resolution ? 1 : 0) + (rate.quality ? 1 : 0) + (rate.seconds ? 1 : 0);
}
function mediaRate(rates: Rates, units: Units, dims: Dims): Rate | undefined {
  let best: Rate | undefined;
  for (const rate of rates.media) {
    if (rate.resolution && normalizeResolution(rate.resolution) !== dims.resolution) continue;
    if (rate.quality && rate.quality.toLowerCase() !== dims.quality) continue;
    if (rate.seconds && Math.abs(rate.seconds - units.seconds) > 1e-6) continue;
    if (Object.entries(rate.flags ?? {}).some(([flag, on]) => dims.flags.has(flag) !== on)) continue;
    if (best === undefined || specificity(rate) > specificity(best)) best = rate;
  }
  return best;
}

type Card = {
  readonly mode: string;
  readonly free: boolean;
  readonly media: Table | undefined;
  readonly estimate: Table | undefined;
  readonly ratios: {
    readonly size: Readonly<Record<string, number>>;
    readonly quality: Readonly<Record<string, number>>;
    readonly resolution: Readonly<Record<string, number>>;
    readonly flag: Readonly<Record<string, number>>;
  };
  readonly characterUnit: string;
  readonly allowance: Table | undefined;
};

/** One amount under one currency's rates, following HypiHub's cost formula. Undefined when the mode is not metered here. */
function cost(card: Card, rates: Rates, units: Units, dims: Dims): number | undefined {
  if (card.free) return 0;
  const inputImages = Math.max(0, units.inputImages - rates.freeInputImages) * rates.perInputImage;
  const images = Math.max(1, units.images);
  const matched = mediaRate(rates, units, dims);
  if (matched !== undefined) {
    switch (card.mode) {
      case "per_image": return matched.unit * images + inputImages;
      case "per_request": return matched.unit * Math.max(1, units.requests) + inputImages;
      case "per_second": return matched.unit * units.seconds + matched.input * units.inputSeconds + rates.base + inputImages;
    }
  }
  const { size, quality, resolution, flag } = card.ratios;
  switch (card.mode) {
    case "per_image":
      return rates.base * ratio(size, dims.size) * ratio(quality, dims.quality) * (byResolution(resolution, dims.resolution) ?? 1)
        * flagRatio(flag, dims.flags) * images + inputImages;
    case "per_request":
      return rates.base * ratio(size, dims.size) * ratio(quality, dims.quality) * (byResolution(resolution, dims.resolution) ?? 1)
        * flagRatio(flag, dims.flags) * Math.max(1, units.requests) + inputImages;
    case "per_second": {
      let perSecond = rates.perSecond * (byResolution(resolution, dims.resolution) ?? 1);
      let direct = "";
      const flags = Object.entries(rates.perSecondByFlag);
      if (flags.length === 1 && dims.flags.has(flags[0]![0])) {
        const value = byResolution(flags[0]![1], dims.resolution);
        if (value !== undefined) { perSecond = value; direct = flags[0]![0]; }
      }
      return perSecond * flagRatio(flag, dims.flags, direct) * units.seconds + rates.base + rates.perInputSecond * units.inputSeconds + inputImages;
    }
    case "per_character":
      return rates.perKChar * (card.characterUnit === "utf8_byte" ? units.textBytes : units.characters) / 1000 + rates.base + inputImages;
    case "per_audio_second":
      return rates.perAudioSecond * units.audioSeconds + rates.base + inputImages;
    default:
      return undefined;
  }
}

function readCard(pricing: Table): Card {
  const media = pricing.media === undefined ? undefined : table(pricing.media);
  const estimate = pricing.estimate === undefined ? undefined : table(pricing.estimate);
  return {
    mode: str(pricing.mode), free: pricing.free === true, media, estimate,
    ratios: {
      size: ratios(pricing.size_ratio), quality: ratios(pricing.quality_ratio),
      resolution: ratios(pricing.resolution_ratio), flag: ratios(pricing.flag_ratio),
    },
    characterUnit: str(pricing.character_unit).toLowerCase(),
    allowance: pricing.allowance === undefined ? undefined : table(pricing.allowance),
  };
}

/** Resolve resolution, quality and audio from the request through the card's published media selectors and defaults. */
function selectDims(card: Card, selectors: Readonly<Record<string, unknown>>, flags: Set<string>): { readonly dims: Dims; readonly qualityAuto: boolean } | string {
  const media = card.media ?? {};
  const dims: Dims = { resolution: "", quality: "", size: "", flags };
  const read = (field: unknown) => typeof field === "string" && field !== "" && Object.hasOwn(selectors, field) ? selectors[field] : undefined;
  const resolution = read(str(media.resolution_field) || "resolution");
  const quality = read(str(media.quality_field) || "quality");
  if (resolution !== undefined) dims.resolution = String(resolution);
  if (quality !== undefined) dims.quality = String(quality);
  const aliases = table(media.quality_aliases);
  const alias = aliases[dims.quality.toLowerCase()];
  if (typeof alias === "string" && alias !== "") dims.quality = alias;
  const mapped = table(media.resolution_quality)[normalizeResolution(dims.resolution)];
  const qualityAuto = typeof quality === "string" && quality.trim().toLowerCase() === "auto"
    && !(typeof mapped === "string" && mapped !== "");
  if (typeof mapped === "string" && mapped !== "") {
    if (dims.quality !== "" && dims.quality !== "auto" && dims.quality.toLowerCase() !== mapped.toLowerCase()) {
      return "The request states conflicting resolution and quality.";
    }
    dims.quality = mapped;
  }
  if (dims.resolution === "") dims.resolution = str(media.resolution);
  if (dims.quality === "" || dims.quality.toLowerCase() === "auto") dims.quality = str(media.quality);
  if (dims.resolution === "" && dims.quality !== "") {
    const candidates = new Set(Object.entries(table(media.resolution_quality))
      .filter(([, value]) => typeof value === "string" && value.toLowerCase() === dims.quality.toLowerCase())
      .map(([key]) => normalizeResolution(key)));
    if (candidates.size === 1) dims.resolution = [...candidates][0]!;
  }
  let audio: boolean | undefined;
  for (const key of [str(media.audio_field), "generate_audio", "audio", "sound"]) {
    const value = read(key);
    if (typeof value === "boolean") audio ??= value;
  }
  audio ??= typeof media.audio === "boolean" ? media.audio : undefined;
  if (audio === true) dims.flags.add("audio");
  dims.resolution = normalizeResolution(dims.resolution);
  dims.quality = dims.quality.trim().toLowerCase();
  dims.size = dims.size.trim().toLowerCase();
  return { dims, qualityAuto };
}

/** Derive card-declared flag ratios (`fps_<N>` thresholds and scalar selector matches) without vendor hardcoding. */
function deriveCardFlags(
  cardFlagKeys: ReadonlySet<string>,
  selectors: Readonly<Record<string, unknown>>,
  sourceVideo: HypiHubSourceVideo | undefined,
  flags: Set<string>,
): { readonly fpsThresholds: readonly number[]; readonly missingSourceFrameRate: boolean; readonly hasSelectorFlags: boolean } {
  const fpsThresholds: number[] = [];
  let hasSelectorFlags = false;
  for (const key of cardFlagKeys) {
    const fpsMatch = /^fps_(\d+)$/u.exec(key);
    if (fpsMatch !== null) {
      fpsThresholds.push(Number(fpsMatch[1]));
    } else if (!builtinFlags.has(key)) {
      hasSelectorFlags = true;
    }
  }
  fpsThresholds.sort((a, b) => a - b);

  let missingSourceFrameRate = false;
  if (fpsThresholds.length > 0) {
    const explicitFps = positiveNum(selectors.fps);
    const fpsMultiplier = positiveNum(selectors.fps_multiplier);
    const sourceFrameRate = positiveNum(sourceVideo?.frameRate);
    let effectiveFps: number | undefined = explicitFps;
    if (effectiveFps === undefined && fpsMultiplier !== undefined) {
      if (sourceFrameRate !== undefined) effectiveFps = fpsMultiplier * sourceFrameRate;
      else missingSourceFrameRate = true;
    }
    if (effectiveFps !== undefined) {
      const baseCeiling = fpsThresholds[0]! > 30 ? 30 : 0;
      if (effectiveFps > baseCeiling) {
        const matched = fpsThresholds.find(limit => effectiveFps <= limit) ?? fpsThresholds.at(-1)!;
        flags.add(`fps_${matched}`);
      }
    }
  }

  for (const [key, value] of Object.entries(selectors)) {
    if (typeof value === "string") {
      const candidate = value.trim().toLowerCase();
      if (candidate !== "" && !builtinFlags.has(candidate) && !/^fps_\d+$/u.test(candidate) && cardFlagKeys.has(candidate)) {
        flags.add(candidate);
      }
    } else if (value === true) {
      const candidate = key.trim().toLowerCase();
      if (!builtinFlags.has(candidate) && !/^fps_\d+$/u.test(candidate) && cardFlagKeys.has(candidate)) {
        flags.add(candidate);
      }
    }
  }
  return { fpsThresholds, missingSourceFrameRate, hasSelectorFlags };
}

/** Whether a model's price actually differs across quality tiers at the current resolution/flags. */
function qualityVariesPrice(card: Card, rates: Rates, dims: Dims): boolean {
  const ratioValues = new Set(Object.values(card.ratios.quality).filter(value => value > 0));
  if (ratioValues.size > 1) return true;
  if (rates.media.length > 0) {
    const units = new Set<number>();
    for (const rate of rates.media) {
      if (rate.quality === undefined) continue;
      if (rate.resolution && normalizeResolution(rate.resolution) !== dims.resolution) continue;
      if (Object.entries(rate.flags ?? {}).some(([flag, on]) => dims.flags.has(flag) !== on)) continue;
      units.add(rate.unit);
    }
    if (units.size > 1) return true;
  }
  return false;
}

const round6 = (value: number) => Math.round(value * 1e6) / 1e6;
const round4 = (value: number) => Math.round(value * 1e4) / 1e4;

const meteredUnit: Readonly<Record<string, readonly [keyof Units, string]>> = {
  per_second: ["seconds", "second"], per_audio_second: ["audioSeconds", "audio-second"],
  per_image: ["images", "image"], per_request: ["requests", "request"],
};

/** Each currency's rate for one more metered unit at these settings. */
function unitRates(card: Card, prices: Table, units: Units, dims: Dims): PriceRate[] {
  if (card.mode === "per_character") {
    const per = card.characterUnit === "utf8_byte" ? "1000 utf8-bytes" : "1000 characters";
    return [
      { amount: card.free ? 0 : readRates(prices, "credits").perKChar, currency: creditCurrency, per },
      { amount: card.free ? 0 : readRates(prices, "usd").perKChar, currency: "USD", per },
    ];
  }
  const metered = meteredUnit[card.mode];
  if (metered === undefined) return [];
  const [field, per] = metered;
  const rates: PriceRate[] = [];
  for (const [money, currency] of [["credits", creditCurrency], ["usd", "USD"]] as const) {
    const table = readRates(prices, money);
    const one = cost(card, table, { ...units, [field]: 1, inputSeconds: 0, inputImages: 0 }, dims);
    const none = field === "images" || field === "requests" ? 0 : cost(card, table, { ...units, [field]: 0, inputSeconds: 0, inputImages: 0 }, dims);
    if (one !== undefined && none !== undefined) rates.push({ amount: (money === "credits" ? round4 : round6)(one - none), currency, per });
  }
  return rates;
}

function allowanceInfo(card: Card): { readonly wholeOrderFree: boolean; readonly notes: string[] } {
  const allowance = card.allowance;
  if (allowance === undefined) return { wholeOrderFree: false, notes: [] };
  const remaining = num(allowance.remaining);
  const dailyLimit = num(allowance.daily_limit);
  const restriction = table(allowance.restriction);
  if (str(restriction.message) !== "") {
    return { wholeOrderFree: false, notes: [`Free allowance unavailable: ${str(restriction.message)}`] };
  }
  if (remaining <= 0) return { wholeOrderFree: false, notes: [] };
  const unit = str(allowance.unit) || "uses";
  const deduction = str(allowance.deduction || allowance.mode || allowance.scope).toLowerCase();
  const wholeOrderFree = deduction === "per_request" || deduction === "whole_order" || deduction === "order"
    || unit === "request" || unit === "requests" || unit === "run" || unit === "runs" || unit === "uses";
  const quota = dailyLimit > 0 ? `${remaining}/${dailyLimit}` : `${remaining}`;
  return {
    wholeOrderFree,
    notes: [
      wholeOrderFree
        ? `Free allowance: ${quota} free ${unit} left today (covers this request at submission).`
        : `Free allowance: ${quota} free ${unit} left today (deducted at submission).`,
    ],
  };
}

type SourceResolutionTier = {
  readonly resolution: string;
  readonly maxShortEdgePx?: number;
};

function readSourceResolutionTiers(sourceVideoEstimate: Table): readonly SourceResolutionTier[] {
  if (!Array.isArray(sourceVideoEstimate.resolution_tiers)) return [];
  return sourceVideoEstimate.resolution_tiers.flatMap(raw => {
    const row = table(raw);
    const resolution = str(row.resolution);
    if (resolution === "") return [];
    const maxShortEdgePx = positiveNum(row.max_short_edge_px);
    return [{ resolution, ...(maxShortEdgePx === undefined ? {} : { maxShortEdgePx }) }];
  });
}

function matchSourceResolutionTier(
  tiers: readonly SourceResolutionTier[],
  sourceVideo: HypiHubSourceVideo | undefined,
): { readonly resolution?: string; readonly exceededMaxPx?: number } {
  const width = positiveNum(sourceVideo?.width);
  const height = positiveNum(sourceVideo?.height);
  if (width === undefined || height === undefined) return {};
  const priced = tiers
    .filter((tier): tier is { readonly resolution: string; readonly maxShortEdgePx: number } => tier.maxShortEdgePx !== undefined)
    .sort((first, second) => first.maxShortEdgePx - second.maxShortEdgePx);
  if (priced.length === 0) return {};
  const shortEdge = Math.min(width, height);
  const matched = priced.find(tier => shortEdge <= tier.maxShortEdgePx);
  if (matched !== undefined) return { resolution: normalizeResolution(matched.resolution) };
  return { exceededMaxPx: shortEdge };
}

/** Quote one HypiHub request from its card's published retail rates. */
export function quoteHypiHub(card: Pick<HypiHubCard, "id" | "pricing">, usage: HypiHubUsage): CapabilityQuote {
  const prices = card.pricing;
  if (prices === undefined || str(prices.mode) === "") {
    return { kind: "unavailable", reason: `Hypit publishes no price for ${card.id}.` };
  }
  const pricing = readCard(prices);
  const allowance = allowanceInfo(pricing);
  const notes = [...allowance.notes, ...(usage.notes ?? [])];
  const missing: string[] = [];
  const videos = usage.referenceVideos ?? [];
  const flags = new Set<string>([
    ...(videos.length > 0 ? ["reference_video"] : []),
    ...(usage.flags ?? []).map(flag => flag.trim().toLowerCase()).filter(Boolean),
  ]);
  const usdRates = readRates(prices, "usd");
  const cardFlagKeys = new Set<string>([
    ...Object.keys(pricing.ratios.flag),
    ...Object.keys(usdRates.perSecondByFlag),
  ]);
  const derivedFlags = deriveCardFlags(cardFlagKeys, usage.selectors, usage.sourceVideo, flags);
  const selected = selectDims(pricing, usage.selectors, flags);
  if (typeof selected === "string") return { kind: "unavailable", reason: selected };
  const { dims, qualityAuto } = selected;
  const isFree = pricing.free || allowance.wholeOrderFree;
  if (!isFree && usage.missing !== undefined) {
    for (const item of usage.missing) {
      if (item !== "" && !missing.includes(item)) missing.push(item);
    }
  }
  if (!isFree && derivedFlags.missingSourceFrameRate && !missing.includes("source frame rate")) {
    missing.push("source frame rate");
  }

  const media = pricing.media ?? {};
  const sourceVideoEstimate = table(pricing.estimate?.source_video);
  const sourceResolutionTiers = readSourceResolutionTiers(sourceVideoEstimate);
  const autoRefEstimate = table(pricing.estimate?.automatic_output_from_reference);
  const autoRefCount = num(autoRefEstimate.reference_video_count);
  const autoRefOps = Array.isArray(autoRefEstimate.video_operations)
    ? autoRefEstimate.video_operations.filter((item): item is string => typeof item === "string")
    : [];
  const autoRefMatches = autoRefCount > 0
    && videos.length === autoRefCount
    && (autoRefOps.length === 0 || autoRefOps.includes(usage.videoOperation ?? ""));
  const outputMatchesSource = media.output_matches_input === true
    || sourceVideoEstimate.output_seconds_from_source === true
    || usage.preservesSourceDuration === true;

  const hasResolutionPricing = Object.keys(pricing.ratios.resolution).length > 0
    || usdRates.media.some(rate => rate.resolution !== undefined)
    || Object.values(usdRates.perSecondByFlag).some(rows => Object.keys(rows).length > 0);

  const scale = positiveNum(usage.selectors.scale);
  if (dims.resolution === "" && scale !== undefined && hasResolutionPricing) {
    const width = positiveNum(usage.sourceVideo?.width);
    const height = positiveNum(usage.sourceVideo?.height);
    if (width !== undefined && height !== undefined) {
      dims.resolution = normalizeResolution(`${Math.round(width * scale)}x${Math.round(height * scale)}`);
    } else if (!isFree && !missing.includes("source resolution")) {
      missing.push("source resolution");
    }
  }

  let seconds = usage.seconds ?? 0;
  if (pricing.mode === "per_second") {
    if (outputMatchesSource) {
      const sourceDuration = positiveNum(usage.sourceVideo?.durationSeconds);
      if (sourceDuration === undefined) {
        if (!isFree && !missing.includes("source duration")) missing.push("source duration");
      } else {
        seconds = sourceDuration;
      }
      if (sourceResolutionTiers.length > 0 && dims.resolution === "") {
        const tierMatch = matchSourceResolutionTier(sourceResolutionTiers, usage.sourceVideo);
        if (tierMatch.resolution !== undefined) {
          dims.resolution = tierMatch.resolution;
        } else if (!isFree) {
          if (!missing.includes("source resolution")) missing.push("source resolution");
          const range = sourceResolutionTiers.length > 1
            ? `${sourceResolutionTiers[0]!.resolution}–${sourceResolutionTiers.at(-1)!.resolution}`
            : sourceResolutionTiers[0]!.resolution;
          notes.push(
            tierMatch.exceededMaxPx !== undefined
              ? `Source short edge (${tierMatch.exceededMaxPx}px) exceeds published resolution tiers (${range}); final charge follows measured server tier.`
              : `Rate shown is the base tier; final charge scales by measured source resolution (${range}) and duration.`,
          );
        }
      }
    } else if (seconds === -1 || (seconds <= 0 && usage.videoOperation === "edit")) {
      if (autoRefMatches) {
        if (videos.some(duration => duration === undefined)) {
          seconds = 0;
          if (!isFree) missing.push("reference video duration");
        } else {
          seconds = videos.reduce<number>((sum, duration) => sum + duration!, 0);
          notes.push("Automatic output duration follows the reference video; the final charge follows the measured output.");
        }
      } else {
        seconds = 0;
        const reserved = num(media.auto_seconds);
        if (reserved > 0) {
          notes.push(`Automatic duration reserves ${reserved} seconds; the final charge follows the measured output.`);
        }
        if (!isFree) missing.push("output duration");
      }
    } else if (seconds <= 0) {
      seconds = num(media.seconds);
      if (seconds <= 0 && !isFree && (usage.missing === undefined || usage.missing.length === 0)) {
        missing.push("output duration");
      }
    }
    const minSeconds = num(media.min_seconds);
    if (minSeconds > 0 && seconds > 0 && seconds < minSeconds) {
      seconds = minSeconds;
      notes.push(`Minimum billed duration is ${minSeconds} seconds.`);
    }
    if (media.round_output_seconds === true && seconds > 0) seconds = Math.ceil(seconds);
  }
  const chargesInputVideo = usdRates.media.some(rate => rate.input > 0) || usdRates.perInputSecond > 0;
  const chargesInputImage = usdRates.perInputImage > 0;
  let inputSeconds = 0;
  if (videos.length > 0 && chargesInputVideo) {
    if (videos.some(duration => duration === undefined)) {
      if (!isFree && !missing.includes("reference video duration")) missing.push("reference video duration");
    } else {
      inputSeconds = videos.reduce<number>((sum, duration) => sum + duration!, 0);
    }
  }
  if (qualityAuto && !isFree && qualityVariesPrice(pricing, usdRates, dims)) {
    missing.push("quality");
  }
  const text = usage.text ?? "";
  if (pricing.mode === "per_character" && usage.text === undefined && !isFree) missing.push("text length");
  if (pricing.mode === "per_audio_second" && usage.audioSeconds === undefined && !isFree) missing.push("audio duration");
  if (pricing.mode === "per_token" && !isFree) missing.push("billed tokens");
  if (pricing.mode === "per_megapixel" && !isFree) missing.push("billed megapixels");
  const units: Units = {
    requests: usage.requests ?? 1, images: usage.images ?? 1, inputImages: usage.inputImages ?? 0, seconds, inputSeconds,
    characters: Array.from(text).length, textBytes: new TextEncoder().encode(text).byteLength, audioSeconds: usage.audioSeconds ?? 0,
  };
  if (!pricing.free && usdRates.media.length > 0 && mediaRate(usdRates, units, dims) === undefined && missing.length === 0) {
    return { kind: "unavailable", reason: `Hypit publishes no ${card.id} rate for ${[dims.resolution, dims.quality].filter(Boolean).join(" ") || "these settings"}.` };
  }
  const rates = unitRates(pricing, prices, units, dims);
  if (missing.length > 0) return { kind: "rates", rates, depends: missing, notes };
  const usd = isFree ? 0 : cost(pricing, usdRates, units, dims);
  const credits = isFree ? 0 : cost(pricing, readRates(prices, "credits"), units, dims);
  if (usd === undefined || credits === undefined || !(usd >= 0) || !(credits >= 0)) {
    return { kind: "rates", rates, depends: ["metering units for this pricing mode"], notes };
  }

  const qualityBilled = qualityVariesPrice(pricing, usdRates, dims) || derivedFlags.hasSelectorFlags;
  const resolutionBilled = hasResolutionPricing || (Object.keys(table(media.resolution_quality)).length > 0 && qualityBilled);
  const fpsBilled = derivedFlags.fpsThresholds.length > 0
    || usdRates.media.some(rate => Object.keys(rate.flags ?? {}).some(flag => /^fps_\d+$/u.test(flag)));
  const audioFlagBilled = cardFlagKeys.has("audio")
    || usdRates.media.some(rate => rate.flags !== undefined && Object.hasOwn(rate.flags, "audio"));

  // Only report fields that actually affect the computed amount so draft placeholders or unbilled tool options
  // never degrade a known total into rates or misstate billing dependencies.
  const actualDepends = isFree ? [] : usage.depends.filter(field => {
    if (["images", "mask", "firstFrame", "lastFrame", "referenceImages"].includes(field)) return chargesInputImage;
    if (field === "referenceVideos") return chargesInputVideo;
    if (field === "duration") return pricing.mode === "per_second" || pricing.mode === "per_audio_second";
    if (field === "text") return pricing.mode === "per_character";
    if (field === "resolution") return resolutionBilled && sourceResolutionTiers.length === 0;
    if (field === "scale") return resolutionBilled && sourceResolutionTiers.length === 0 && scale !== undefined;
    if (field === "fps") return fpsBilled && positiveNum(usage.selectors.fps) !== undefined;
    if (field === "fpsMultiplier") return fpsBilled && positiveNum(usage.selectors.fps_multiplier) !== undefined;
    if (field === "quality") return qualityBilled;
    if (field === "source") return outputMatchesSource || pricing.mode === "per_audio_second";
    if (field === "generateAudio") return audioFlagBilled;
    if (field === "n") return pricing.mode === "per_image" || pricing.mode === "per_request" || pricing.mode === "per_audio_second";
    return true;
  });
  const amounts: Money[] = [{ amount: round4(credits), currency: creditCurrency }, { amount: round6(usd), currency: "USD" }];
  return { kind: "estimate", cost: amounts, rates, depends: actualDepends, notes };
}
