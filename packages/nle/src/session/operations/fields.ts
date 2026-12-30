import { Type as T, type TProperties, type TSchema } from "typebox";
import { nlePictureReconstructions } from "../../types.js";

export const object = <P extends TProperties>(properties: P, options = {}) =>
  T.Object(properties, { additionalProperties: false, ...options });
export const opt = T.Optional;
export const clear = <S extends TSchema>(schema: S) => opt(T.Union([schema, T.Null()]));
export const id = T.String({ minLength: 1 });
export const name = T.String({ pattern: "\\S" });
export const ids = T.Array(id, { minItems: 1 });
export const edge = T.Enum(["start", "end"] as const);
export const medium = T.Enum(["picture", "audio"] as const);
export const positive = T.Number({ exclusiveMinimum: 0 });
export const gain = T.Number({ minimum: 0 });
export const pan = T.Number({ minimum: -1, maximum: 1 });
export const unit = T.Number({ minimum: 0, maximum: 1 });
export const integer = (minimum: number) => T.Integer({ minimum, maximum: Number.MAX_SAFE_INTEGER });
export const parameters = T.Record(T.String(), T.Unknown());
export const refs = T.Array(id, { uniqueItems: true });
export const bindings = T.Record(T.String(), id, { propertyNames: { minLength: 1 } });
export const bindingPatch = T.Record(T.String(), T.Union([id, T.Null()]), { propertyNames: { minLength: 1 } });
export const overrides = { parameters: opt(parameters), parameterRefs: clear(refs), assets: opt(bindingPatch) };
export const offering = {
  component: id, offering: opt(id), name: opt(name), parameters: opt(parameters),
  parameterRefs: opt(refs), replaceParameters: opt(T.Boolean()), assets: opt(bindings),
};
export const destination = T.Union([object({ track: id }), object({ gap: T.Literal(true), before: opt(id), medium: opt(medium) })]);
export const count = integer(0);
export const placed = object({ item: id, track: id });
export const paired = object({ item: id, track: id, audioItem: opt(id), audioTrack: opt(id), group: opt(id) });

/** Tags describe the value's domain. Each caller supplies its own syntax for entering it. */
const timeBase = object({ numerator: integer(1), denominator: integer(1) });
function exact(mode: "positive" | "nonnegative" | "signed", pattern: string) {
  return object({ ticks: T.String({ pattern }), timeBase }, { "x-nle-time": mode });
}
export const time = exact("nonnegative", "^(0|[1-9][0-9]*)$");
export const offset = exact("signed", "^(0|-?[1-9][0-9]*)$");
export const duration = exact("positive", "^[1-9][0-9]*$");
export const lengthFields = { duration: opt(duration), durationFrames: opt(integer(1)) };
export const oneLength = { not: { required: ["duration", "durationFrames"] } };
export const positiveRate = object(timeBase.properties, { "x-nle-rate": "positive" });
export const speed = object({
  numerator: T.Integer({ minimum: Number.MIN_SAFE_INTEGER, maximum: Number.MAX_SAFE_INTEGER, not: { const: 0 } }),
  denominator: integer(1),
}, { "x-nle-rate": "nonzero" });
const mapRate = object({ numerator: integer(Number.MIN_SAFE_INTEGER), denominator: integer(1) }, { "x-nle-rate": "signed" });
export const range = object({ start: time, end: time });
const segment = { target: range, sourceAtStart: time };
const piece = T.Union([
  object({ ...segment, rate: mapRate, wrap: opt(range), holdSide: opt(T.Enum(["before", "after"] as const)) }),
  object({ ...segment, sourceControl1: time, sourceControl2: time, sourceAtEnd: time }),
]);
export const timeMapping = object({
  pieces: T.Array(piece),
  posterize: opt(positiveRate),
}, { "x-nle-name": "NleTimeMapping" });
export const sourceWindow = object({
  start: time,
  duration,
  boundaries: opt(T.Array(time)),
}, { "x-nle-name": "NleCompositionSourceWindow" });
export const reconstruction = T.Enum(nlePictureReconstructions, { "x-nle-name": "NlePictureReconstruction" });
export const controlTime = T.Union([
  object({ edge, duration, controlDuration: duration, posterize: opt(positiveRate) }),
  object({ pieces: T.Array(piece, { minItems: 1 }), controlDuration: opt(duration), posterize: opt(positiveRate) }),
], { "x-nle-name": "NleProcessControlTime" });

export const input = <K extends string, P extends TProperties>(kind: K, fields: P, options = {}) =>
  object({ kind: T.Literal(kind), composition: opt(id), ...fields }, options);

type Example = Readonly<Record<string, unknown>>;
export function definition<K extends string, I extends TSchema, R extends TSchema | null>(
  kind: K, input: I, result: R, summary: string, ...examples: Example[]
) {
  return { kind, input, result, summary, examples: examples.map(fields => ({ kind, ...fields })) };
}

export function operation<K extends string, P extends TProperties, R extends TSchema>(
  kind: K, fields: P, result: R, summary: string, example: Example, options = {},
) {
  return definition(kind, input(kind, fields, options), result, summary, example);
}

export function family<F extends string, D extends { kind: string }[]>(family: F, ...entries: D) {
  return Object.fromEntries(entries.map(entry => [entry.kind, { ...entry, family }])) as
    { [Entry in D[number] as Entry["kind"]]: Entry & { family: F } };
}
