import type { CapabilitySupport, FieldRestriction } from "@hypit/execution";
import type { Capability, FieldCondition, ModelField } from "@hypit/execution/model";
import type { HypiHubCard, ApiEndpoint } from "./catalog.js";

type Variant = Readonly<Record<string, unknown>>;
type Parameters = Readonly<Record<string, unknown>>;

/** Declarative mapping between one protocol request field and its HypiHub wire parameter. */
export type WireFieldSpec<Request extends Readonly<Record<string, unknown>> = Readonly<Record<string, unknown>>> = {
  readonly field: Extract<keyof Request, string>;
  readonly wire: string;
  /** Restrict this field mapping to requests whose `mode` is listed here. */
  readonly modes?: readonly string[];
  /** Optional serializer applied before emitting the wire parameter; returning `undefined` omits it. */
  readonly serialize?: (value: unknown, request: Request) => unknown;
  /** Set `false` to skip `tool_variants` restriction projection (e.g. secondary wire alias). */
  readonly restrict?: false;
};

function object(value: unknown): Readonly<Record<string, unknown>> {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function strings(value: unknown): readonly string[] | undefined {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "string" && item !== "")
    ? value as string[] : undefined;
}
function numbers(value: unknown): readonly number[] | undefined {
  return Array.isArray(value) && value.length > 0 && value.every(item => typeof item === "number" && Number.isFinite(item))
    ? value as number[] : undefined;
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

function declaredChoices(field: ModelField): readonly string[] {
  const values: string[] = [...(field.choices ?? [])];
  for (const override of field.overrides ?? []) {
    if (override.choices !== undefined) values.push(...override.choices);
  }
  return values;
}

/** Align a wire enum value to the descriptor field's canonical choice casing when it matches case-insensitively. */
function alignChoice(field: ModelField, raw: string): string {
  const lower = raw.toLowerCase();
  const match = declaredChoices(field).find(candidate => candidate.toLowerCase() === lower);
  return match ?? raw;
}

function alignChoices(field: ModelField, values: readonly string[]): readonly string[] {
  const seen = new Set<string>();
  const aligned: string[] = [];
  for (const raw of values) {
    const value = alignChoice(field, raw);
    const key = value.toLowerCase();
    if (!seen.has(key)) {
      seen.add(key);
      aligned.push(value);
    }
  }
  return aligned;
}

function combineConditions(base: FieldCondition | undefined, extra: readonly FieldCondition[]): FieldCondition | undefined {
  const all: FieldCondition[] = [];
  const push = (condition: FieldCondition) => {
    const { and, ...head } = condition;
    all.push(head);
    if (and !== undefined) {
      for (const child of and) push(child);
    }
  };
  if (base !== undefined) push(base);
  for (const condition of extra) push(condition);
  if (all.length === 0) return undefined;
  if (all.length === 1) return all[0];
  return { ...all[0]!, and: all.slice(1) };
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

function videoRestrictions(capability: Capability, card: HypiHubCard): CapabilitySupport {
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

function imageRestrictions(capability: Capability, card: HypiHubCard): CapabilitySupport {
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

type ToolParamRestriction =
  | { readonly kind: "unavailable" }
  | { readonly kind: "choices"; readonly choices: readonly string[] }
  | { readonly kind: "numberChoices"; readonly numberChoices: readonly number[] }
  | { readonly kind: "range"; readonly range: readonly [number, number] };

function variantParameter(variant: Variant, name: string): Readonly<Record<string, unknown>> | undefined {
  const list = Array.isArray(variant.parameters) ? variant.parameters : [];
  for (const item of list) {
    const param = object(item);
    if (param.name === name) return param;
  }
  return undefined;
}

function extractToolRestriction(
  field: ModelField,
  items: readonly Variant[],
  parameter: string,
): ToolParamRestriction | undefined {
  const entries = items.map(item => variantParameter(item, parameter));
  if (entries.every(entry => entry === undefined)) {
    return { kind: "unavailable" };
  }
  if (entries.some(entry => entry === undefined)) return undefined;
  if (field.kind === "choice") {
    const values = listed(items, item => strings(variantParameter(item, parameter)?.enum));
    return values === undefined ? undefined : { kind: "choices", choices: alignChoices(field, values) };
  }
  if (field.kind === "number") {
    const discrete = entries.map(entry => numbers(entry!.numbers));
    if (discrete.every(list => list !== undefined)) {
      const merged = new Set<number>();
      for (const list of discrete) for (const item of list!) merged.add(item);
      return merged.size === 0 ? undefined : { kind: "numberChoices", numberChoices: [...merged].sort((a, b) => a - b) };
    }
    const mins = entries.map(entry => finite(entry!.minimum));
    const maxes = entries.map(entry => finite(entry!.maximum));
    if (mins.every(value => value !== undefined) && maxes.every(value => value !== undefined)) {
      const min = Math.min(...mins as number[]);
      const max = Math.max(...maxes as number[]);
      return min <= max ? { kind: "range", range: [min, max] } : undefined;
    }
    if (mins.every(value => value !== undefined) && field.range !== undefined) {
      const min = Math.max(field.range[0], Math.min(...mins as number[]));
      return min <= field.range[1] ? { kind: "range", range: [min, field.range[1]] } : undefined;
    }
    if (maxes.every(value => value !== undefined) && field.range !== undefined) {
      const max = Math.min(field.range[1], Math.max(...maxes as number[]));
      return field.range[0] <= max ? { kind: "range", range: [field.range[0], max] } : undefined;
    }
  }
  return undefined;
}

function toFieldRestriction(
  field: string,
  restriction: ToolParamRestriction,
  when: FieldRestriction["when"],
): FieldRestriction {
  const base = { field, ...(when === undefined ? {} : { when }) };
  if (restriction.kind === "unavailable") return { ...base, unavailable: true };
  if (restriction.kind === "choices") return { ...base, choices: restriction.choices };
  if (restriction.kind === "numberChoices") return { ...base, numberChoices: restriction.numberChoices };
  return { ...base, range: restriction.range };
}

function toolRestrictionKey(restriction: ToolParamRestriction | undefined): string {
  return restriction === undefined ? "none" : JSON.stringify(restriction);
}

type Discriminator = {
  readonly spec: WireFieldSpec;
  readonly field: ModelField;
  readonly values: readonly string[];
};

/**
 * Restrict a tool model's fields to the parameters, enums, discrete numbers, and ranges its HypiHub
 * `tool_variants` declare. Fields absent from all variants are explicitly marked `unavailable`, and
 * multi-variant cards are partitioned across all singleton-enum discriminator fields rather than stopping
 * at the first one.
 */
function toolRestrictions(
  capability: Capability,
  card: HypiHubCard,
  wireFields: readonly WireFieldSpec[],
  when?: FieldRestriction["when"],
): readonly FieldRestriction[] {
  const all = variants(card, "tool_variants");
  if (all === undefined || all.length === 0 || !all.some(item => Array.isArray(item.parameters))) return [];
  const modeScope = when?.field === "mode" && typeof when.equals === "string" ? when.equals : undefined;
  const activeSpecs = wireFields.filter(spec => {
    if (spec.restrict === false) return false;
    if (fieldOf(capability, spec.field) === undefined) return false;
    if (modeScope !== undefined && spec.modes !== undefined && !spec.modes.includes(modeScope)) return false;
    return true;
  });
  if (activeSpecs.length === 0) return [];

  const discriminators: Discriminator[] = [];
  if (all.length > 1) {
    for (const spec of activeSpecs) {
      const modelField = fieldOf(capability, spec.field)!;
      if (modelField.kind !== "choice") continue;
      const distinct = new Set<string>();
      let valid = true;
      for (const item of all) {
        const values = strings(variantParameter(item, spec.wire)?.enum);
        if (values === undefined || values.length !== 1) {
          valid = false;
          break;
        }
        distinct.add(alignChoice(modelField, values[0]!));
      }
      if (valid && distinct.size >= 2) {
        discriminators.push({ spec, field: modelField, values: [...distinct] });
      }
    }
  }

  if (discriminators.length > 0) {
    const restrictions: FieldRestriction[] = [];
    const seenKeys = new Set<string>();
    const push = (restriction: FieldRestriction) => {
      const key = JSON.stringify(restriction);
      if (!seenKeys.has(key)) {
        seenKeys.add(key);
        restrictions.push(restriction);
      }
    };

    type Partition = { readonly tuple: readonly string[]; readonly items: Variant[] };
    const partitionMap = new Map<string, Partition>();
    for (const item of all) {
      const tuple = discriminators.map(({ spec, field }) => alignChoice(field, strings(variantParameter(item, spec.wire)?.enum)![0]!));
      const key = tuple.join("\0");
      const existing = partitionMap.get(key);
      if (existing !== undefined) existing.items.push(item);
      else partitionMap.set(key, { tuple, items: [item] });
    }
    const partitions = [...partitionMap.values()];

    for (const disc of discriminators) {
      push({ field: disc.spec.field, ...(when === undefined ? {} : { when }), choices: disc.values });
    }

    // If multiple discriminators do not form a full Cartesian product, project per-pair choice dependencies.
    if (discriminators.length > 1) {
      for (let targetIdx = 0; targetIdx < discriminators.length; targetIdx += 1) {
        const target = discriminators[targetIdx]!;
        for (let sourceIdx = 0; sourceIdx < discriminators.length; sourceIdx += 1) {
          if (sourceIdx === targetIdx) continue;
          const source = discriminators[sourceIdx]!;
          for (const sourceValue of source.values) {
            const allowed = [...new Set(
              partitions.filter(p => p.tuple[sourceIdx] === sourceValue).map(p => p.tuple[targetIdx]!),
            )];
            if (allowed.length > 0 && allowed.length < target.values.length) {
              const cond = combineConditions(when, [{ field: source.spec.field, equals: sourceValue }]);
              push({ field: target.spec.field, ...(cond === undefined ? {} : { when: cond }), choices: allowed });
            }
          }
        }
      }
    }

    const discFieldNames = new Set(discriminators.map(item => item.spec.field));
    for (const spec of activeSpecs) {
      if (discFieldNames.has(spec.field)) continue;
      const modelField = fieldOf(capability, spec.field)!;
      const perPartition = partitions.map(partition => ({
        tuple: partition.tuple,
        restriction: extractToolRestriction(modelField, partition.items, spec.wire),
      }));
      const firstKey = toolRestrictionKey(perPartition[0]!.restriction);
      if (perPartition.every(entry => toolRestrictionKey(entry.restriction) === firstKey)) {
        if (perPartition[0]!.restriction !== undefined) {
          push(toFieldRestriction(spec.field, perPartition[0]!.restriction, when));
        }
        continue;
      }

      // Check whether any single discriminator suffices to explain this field's variation.
      let simplifiedBySingle = false;
      for (let discIdx = 0; discIdx < discriminators.length; discIdx += 1) {
        const byValue = new Map<string, ToolParamRestriction | undefined>();
        let consistent = true;
        for (const entry of perPartition) {
          const val = entry.tuple[discIdx]!;
          if (!byValue.has(val)) {
            byValue.set(val, entry.restriction);
          } else if (toolRestrictionKey(byValue.get(val)) !== toolRestrictionKey(entry.restriction)) {
            consistent = false;
            break;
          }
        }
        if (consistent) {
          const disc = discriminators[discIdx]!;
          for (const [val, restriction] of byValue) {
            if (restriction === undefined) continue;
            const cond = combineConditions(when, [{ field: disc.spec.field, equals: val }]);
            push(toFieldRestriction(spec.field, restriction, cond));
          }
          simplifiedBySingle = true;
          break;
        }
      }
      if (simplifiedBySingle) continue;

      // Field genuinely depends on a combination of multiple discriminators.
      for (const entry of perPartition) {
        if (entry.restriction === undefined) continue;
        const cond = combineConditions(
          when,
          discriminators.map((disc, idx) => ({ field: disc.spec.field, equals: entry.tuple[idx]! })),
        );
        push(toFieldRestriction(spec.field, entry.restriction, cond));
      }
    }
    return restrictions;
  }

  const restrictions: FieldRestriction[] = [];
  for (const spec of activeSpecs) {
    const modelField = fieldOf(capability, spec.field)!;
    const extracted = extractToolRestriction(modelField, all, spec.wire);
    if (extracted !== undefined) restrictions.push(toFieldRestriction(spec.field, extracted, when));
  }
  return restrictions;
}

export type ProtocolRoute = {
  readonly endpoint: ApiEndpoint;
  /** Optional alternative endpoints accepted for this protocol (e.g. sync or async SFX). */
  readonly fallbackEndpoints?: readonly ApiEndpoint[];
  readonly wireFields?: readonly WireFieldSpec[];
};

/** What HypiHub states, through its own catalogue card, about running one model. */
export function hypiHubSupport(capability: Capability, card: HypiHubCard | undefined, route: ProtocolRoute): CapabilitySupport {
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
  return {
    status: "available",
    restrictions: route.wireFields === undefined ? [] : toolRestrictions(capability, card, route.wireFields),
  };
}

/** Support projection for multi-mode Capability families backed by split upstream HypiHub cards. */
export function hypiHubSplitModeSupport(
  capability: Capability,
  modeCards: ReadonlyMap<string, HypiHubCard>,
  route: ProtocolRoute,
): CapabilitySupport {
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
    if (route.wireFields !== undefined) {
      restrictions.push(...toolRestrictions(capability, card, route.wireFields, { field: "mode", equals: mode }));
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

/** Enum values documented per wire parameter across a card's `tool_variants`, for wire-casing alignment. */
export function toolParameterEnums(card: HypiHubCard): ReadonlyMap<string, readonly string[]> {
  const map = new Map<string, Set<string>>();
  for (const item of variants(card, "tool_variants") ?? []) {
    for (const param of (Array.isArray(item.parameters) ? item.parameters : []).map(object)) {
      if (typeof param.name !== "string") continue;
      const values = strings(param.enum);
      if (values === undefined) continue;
      let bucket = map.get(param.name);
      if (bucket === undefined) {
        bucket = new Set<string>();
        map.set(param.name, bucket);
      }
      for (const value of values) bucket.add(value);
    }
  }
  return new Map([...map.entries()].map(([name, bucket]) => [name, [...bucket]]));
}

/** Serialize scalar protocol fields into HypiHub wire parameters from one declarative `wireFields` spec. */
export function serializeWireFields<Request extends Readonly<Record<string, unknown>>>(
  request: Request,
  card: HypiHubCard,
  wireFields: readonly WireFieldSpec<Request>[],
  options: { readonly alwaysSend?: readonly string[] } = {},
): Record<string, unknown> {
  const documented = toolParameters(card);
  const filterByDocumented = documented.size > 0;
  const wireEnums = toolParameterEnums(card);
  const always = new Set(options.alwaysSend ?? []);
  const requestMode = typeof request.mode === "string" ? request.mode : undefined;
  const body: Record<string, unknown> = {};
  for (const spec of wireFields) {
    if (spec.modes !== undefined && (requestMode === undefined || !spec.modes.includes(requestMode))) continue;
    const raw = request[spec.field];
    const value = spec.serialize !== undefined ? spec.serialize(raw, request) : raw;
    if (value === undefined) continue;
    if (filterByDocumented && !always.has(spec.wire) && !documented.has(spec.wire)) continue;
    let emitted = value;
    if (typeof value === "string") {
      const enumValues = wireEnums.get(spec.wire);
      const exact = enumValues?.find(candidate => candidate.toLowerCase() === value.toLowerCase());
      if (exact !== undefined) emitted = exact;
    }
    body[spec.wire] = emitted;
  }
  return body;
}

export function toolVariant(card: HypiHubCard): Readonly<Record<string, unknown>> | undefined {
  return variants(card, "tool_variants")?.[0];
}
