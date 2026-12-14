import type { EndpointSupport, FieldRestriction } from "@hypit/execution";
import type { Capability, ModelField } from "@hypit/execution/model";
import type { HypiHubCard, ApiEndpoint } from "./catalog.js";

type Variant = Readonly<Record<string, unknown>>;
type Parameters = Readonly<Record<string, unknown>>;

function object(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string" && item !== "")
    ? value as string[] : undefined;
}
function finite(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}
function variants(card: HypiHubCard, key: string): readonly Variant[] | undefined {
  const value = card.specification?.[key];
  return Array.isArray(value) ? value.map(object) : undefined;
}

/** Union of one listed dimension, or undefined when any variant leaves it open. */
function listed(items: readonly Variant[], read: (variant: Variant) => readonly string[] | undefined): readonly string[] | undefined {
  const values = new Set<string>();
  for (const item of items) {
    const list = read(item);
    if (list === undefined) return undefined;
    for (const value of list) values.add(value);
  }
  return values.size === 0 ? undefined : [...values];
}

function single(value: unknown): readonly string[] | undefined {
  return typeof value === "string" && value !== "" ? [value] : strings(value);
}

function fieldOf(capability: Capability, name: string): ModelField | undefined {
  return capability.authoring.find(field => field.name === name);
}

function durationRestriction(field: ModelField, items: readonly Variant[], when: FieldRestriction["when"]): FieldRestriction | undefined {
  const params = items.map(item => object(item.parameters));
  const mins = params.map(item => finite(item.seconds_min));
  const maxes = params.map(item => finite(item.seconds_max));
  if (mins.some(value => value === undefined) || maxes.some(value => value === undefined)) return undefined;
  const min = Math.min(...mins as number[]);
  const max = Math.max(...maxes as number[]);
  const special = new Set(params.flatMap(item => Array.isArray(item.seconds_special) ? item.seconds_special.filter(value => typeof value === "number") : []));
  const base = { field: "duration", ...(when === undefined ? {} : { when }) };
  if (min === 0 && max === 0) return { ...base, unavailable: true };
  if (field.numberChoices !== undefined) {
    const allowed = new Set([...field.numberChoices, ...(field.overrides ?? []).flatMap(item => item.numberChoices ?? [])]);
    return { ...base, numberChoices: [...allowed].filter(value => value >= min && value <= max || special.has(value)) };
  }
  return { ...base, range: [min, max] };
}

function videoRestrictions(capability: Capability, card: HypiHubCard): EndpointSupport {
  const restrictions: FieldRestriction[] = [];
  const byMode = new Map<string, Variant[]>();
  for (const { mode, variant } of card.visual) {
    byMode.set(mode, [...byMode.get(mode) ?? [], variant]);
  }
  if (byMode.size === 0) return { status: "unavailable", reason: `Hypit lists no video variants for ${capability.title}.` };
  restrictions.push({ field: "mode", choices: [...byMode.keys()] });
  const optional = (name: string) => fieldOf(capability, name) !== undefined;
  for (const [mode, items] of byMode) {
    const when = { field: "mode", equals: mode } as const;
    const params = items.map(item => object(item.parameters));
    const resolutions = listed(params, item => strings(item.resolutions));
    if (resolutions !== undefined) restrictions.push({ field: "resolution", when, choices: resolutions });
    const ratios = listed(params, item => strings(item.aspect_ratios));
    if (ratios !== undefined) restrictions.push({ field: "aspectRatio", when, choices: ratios });
    else if (optional("aspectRatio") && params.every(item => item.aspect_ratios === null)) {
      restrictions.push({ field: "aspectRatio", when, unavailable: true });
    }
    if (optional("outputFormat")) {
      const formats = listed(params, item => strings(item.output_formats));
      if (formats !== undefined) restrictions.push({ field: "outputFormat", when, choices: formats });
    }
    const duration = fieldOf(capability, "duration");
    const seconds = duration === undefined ? undefined : durationRestriction(duration, items, when);
    if (seconds !== undefined) restrictions.push(seconds);
    if (optional("generateAudio") && !params.some(item => item.generate_audio === true)) {
      restrictions.push({ field: "generateAudio", when, unavailable: true });
    }
    if (optional("watermark") && !params.some(item => ["supported", "forwarded_unreviewed"].includes(String(object(item.controls).watermark)))) {
      restrictions.push({ field: "watermark", when, unavailable: true });
    }
    if (optional("seed") && !params.some(item => ["supported", "forwarded_unreviewed"].includes(String(object(item.controls).seed)))) {
      restrictions.push({ field: "seed", when, unavailable: true });
    }
    if (mode === "frames" && optional("lastFrame")
      && !items.some(item => item.reference_role === "first_last_images" || item.reference_role === "last_image")) {
      restrictions.push({ field: "lastFrame", when, unavailable: true });
    }
    if (mode === "references" || mode === "edit" || mode === "extend") {
      for (const [field, key] of [["referenceImages", "images_max"], ["referenceVideos", "videos_max"], ["referenceAudios", "audios_max"]] as const) {
        if (!optional(field)) continue;
        restrictions.push({ field, when, maxItems: Math.max(0, ...items.map(item => finite(item[key]) ?? 0)) });
      }
    }
  }
  return { status: "available", restrictions };
}

function imageRestrictions(capability: Capability, card: HypiHubCard): EndpointSupport {
  const restrictions: FieldRestriction[] = [];
  const byMode = new Map<string, Variant[]>();
  for (const { mode, variant } of card.visual) {
    const endpoint: ApiEndpoint = mode === "text" ? "images" : "image_edits";
    if (card.endpoints.has(endpoint)) byMode.set(mode, [...byMode.get(mode) ?? [], variant]);
  }
  if (byMode.size === 0) return { status: "unavailable", reason: `Hypit lists no image variants for ${capability.title}.` };
  restrictions.push({ field: "mode", choices: [...byMode.keys()] });
  const optional = (name: string) => fieldOf(capability, name) !== undefined;
  for (const [mode, items] of byMode) {
    const when = { field: "mode", equals: mode } as const;
    const params = items.map(item => object(item.parameters));
    const dimension = (field: string, read: (item: Parameters) => readonly string[] | undefined, keep: readonly string[] = []) => {
      if (!optional(field)) return;
      const values = listed(params, read);
      if (values !== undefined) restrictions.push({ field, when, choices: [...values, ...keep] });
    };
    dimension("aspectRatio", item => strings(item.aspect_ratios));
    dimension("resolution", item => single(item.resolution));
    // `auto` asks HypiHub to choose the quality; it is not one of the listed variants.
    dimension("quality", item => single(item.quality), ["auto"]);
    dimension("outputFormat", item => strings(item.output_formats));
    dimension("background", item => strings(item.backgrounds));
    const nMin = params.map(item => finite(item.n_min));
    const nMax = params.map(item => finite(item.n_max));
    if (optional("n") && nMin.every(value => value !== undefined) && nMax.every(value => value !== undefined)) {
      restrictions.push({ field: "n", when, range: [Math.min(...nMin as number[]), Math.max(...nMax as number[])] });
    }
    if (optional("watermark") && !params.some(item => object(item.controls).watermark === "supported")) {
      restrictions.push({ field: "watermark", when, unavailable: true });
    }
    if (mode === "edit") {
      if (optional("images")) restrictions.push({ field: "images", when, maxItems: Math.max(0, ...items.map(item => finite(item.images_max) ?? 0)) });
      if (optional("mask") && !items.some(item => item.mask === true)) restrictions.push({ field: "mask", when, unavailable: true });
    }
  }
  return { status: "available", restrictions };
}

/** Restrict a tool model's choice fields to the values its HypiHub parameters enumerate. */
function toolRestrictions(
  capability: Capability,
  card: HypiHubCard,
  parameters: Readonly<Record<string, string>>,
  when?: FieldRestriction["when"],
): readonly FieldRestriction[] {
  const all = variants(card, "tool_variants");
  if (all === undefined) return [];
  const restrictions: FieldRestriction[] = [];
  for (const [field, parameter] of Object.entries(parameters)) {
    if (fieldOf(capability, field)?.kind !== "choice") continue;
    const values = listed(all, item => {
      const entry = (Array.isArray(item.parameters) ? item.parameters : []).map(object).find(param => param.name === parameter);
      return entry === undefined ? undefined : strings(entry.enum);
    });
    if (values !== undefined) {
      restrictions.push({ field, choices: values, ...(when === undefined ? {} : { when }) });
    }
  }
  return restrictions;
}

export type ProtocolRoute = {
  readonly endpoint: ApiEndpoint;
  /** Optional alternative endpoints accepted for this protocol (e.g. sync or async SFX). */
  readonly fallbackEndpoints?: readonly ApiEndpoint[];
  readonly tool?: Readonly<Record<string, string>>;
};

/** What HypiHub states, through its own catalogue card, about running one model. */
export function hypiHubSupport(capability: Capability, card: HypiHubCard | undefined, route: ProtocolRoute): EndpointSupport {
  if (card === undefined) return { status: "unavailable", reason: `The Hypit catalogue does not list ${capability.id}.` };
  if (capability.protocol.id === "image-generation.v1") {
    if (!card.endpoints.has("images") && !card.endpoints.has("image_edits")) {
      return { status: "unavailable", reason: `Hypit does not offer image generation for ${capability.id}.` };
    }
    return imageRestrictions(capability, card);
  }
  const acceptedEndpoints = [route.endpoint, ...(route.fallbackEndpoints ?? [])];
  if (!acceptedEndpoints.some(op => card.endpoints.has(op))) {
    return { status: "unavailable", reason: `Hypit does not offer ${acceptedEndpoints.join(" or ")} for ${capability.id}.` };
  }
  if (capability.protocol.id === "video-generation.v1") return videoRestrictions(capability, card);
  return { status: "available", restrictions: route.tool === undefined ? [] : toolRestrictions(capability, card, route.tool) };
}

/** Support projection for multi-mode Capability families backed by split upstream HypiHub cards. */
export function hypiHubSplitModeSupport(
  capability: Capability,
  modeCards: ReadonlyMap<string, HypiHubCard>,
  route: ProtocolRoute,
): EndpointSupport {
  const acceptedEndpoints = [route.endpoint, ...(route.fallbackEndpoints ?? [])];
  const availableModes: string[] = [];
  const restrictions: FieldRestriction[] = [];
  for (const [mode, card] of modeCards) {
    if (capability.protocol.id === "image-generation.v1" || capability.protocol.id === "video-generation.v1") {
      const operation = capability.protocol.id === "video-generation.v1" ? "videos" : mode === "edit" ? "image_edits" : "images";
      if (!card.endpoints.has(operation)) continue;
      const support = hypiHubSupport(capability, card, route);
      if (support.status !== "available") continue;
      const choices = support.restrictions.find(item => item.field === "mode")?.choices;
      if (choices && !choices.includes(mode)) continue;
      restrictions.push(...support.restrictions.filter(item => item.when?.equals === mode));
    } else if (!acceptedEndpoints.some(op => card.endpoints.has(op))) continue;
    availableModes.push(mode);
    if (route.tool !== undefined) {
      restrictions.push(...toolRestrictions(capability, card, route.tool, { field: "mode", equals: mode }));
    }
  }
  if (availableModes.length === 0) {
    return { status: "unavailable", reason: `The Hypit catalogue does not list any available ${route.endpoint} mode for ${capability.id}.` };
  }
  restrictions.unshift({ field: "mode", choices: availableModes });
  return { status: "available", restrictions };
}

/** Parameter names a tool card documents, used to send only the parameters HypiHub accepts for that model. */
export function toolParameters(card: HypiHubCard): ReadonlySet<string> {
  const names = new Set<string>();
  for (const item of variants(card, "tool_variants") ?? []) {
    for (const param of (Array.isArray(item.parameters) ? item.parameters : []).map(object)) {
      if (typeof param.name === "string") names.add(param.name);
    }
  }
  return names;
}

export function toolVariant(card: HypiHubCard): Readonly<Record<string, unknown>> | undefined {
  return variants(card, "tool_variants")?.[0];
}

