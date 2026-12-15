import { definedKind, nleInputTypes, nleOperationDefinitions, type DefinedKind } from "@hypit/nle/session/operations";

const syntax = {
  time: 'Use seconds (1.5), a rational string ("1/2"), a frame string ("f:45"), or exact { ticks, timeBase }. Frame literals use the edit rate at the start of the step.',
  rate: 'Use a number, a rational string ("24000/1001"), or exact { numerator, denominator }.',
  path: 'Mask and path-animation values accept NleAnimatedPath objects or SVML path strings such as "0.1,0.1;0.9,0.1;0.9,0.9;Z".',
  inputShapes: [
    "Single operation object: { kind: ..., ... }",
    "Array of operations: [ { kind: ..., ... }, ... ]",
    "Envelope object: { composition?: string, operations: [ ... ] }",
  ],
} as const;

export type Schema = Readonly<Record<string, unknown>>;

function scalarSyntax(exact: Schema, mode: string, rate: boolean): Schema {
  const positive = mode === "positive";
  const nonnegative = mode === "nonnegative";
  const signed = !positive && !nonnegative;
  const nonzero = positive || mode === "nonzero";
  const sign = signed ? "-?" : "";
  const digits = sign + (nonzero ? "0*[1-9][0-9]*" : "[0-9]+");
  const decimal = sign + (nonzero ? "(?=.*[1-9])" : "") + "[0-9]+(?:\\.[0-9]+)?";
  return { description: rate ? syntax.rate : syntax.time, anyOf: [
    exact, { type: "number", ...(positive ? { exclusiveMinimum: 0 } : nonnegative ? { minimum: 0 } : nonzero ? { not: { const: 0 } } : {}) },
    { type: "string", pattern: "^" + digits + "/[1-9][0-9]*$" },
    { type: "string", pattern: "^" + decimal + "$" },
    ...(rate ? [] : [{ type: "string", pattern: "^[fF]:" + digits + "$" }]),
  ] };
}

// Only declared input schemas carry syntax. Parameter values and raw command bodies remain opaque.
function cliSchema(input: Schema): Schema {
  const definitions: Record<string, Schema> = {};
  function project(schema: Schema): Schema {
    const { "x-nle-time": time, "x-nle-rate": rate, "x-nle-path": path, "x-nle-name": named, "x-nle-keyframes": _, ...exact } = { ...schema };
    const name = time === "positive" ? "PositiveDuration" : time === "nonnegative" ? "NonnegativeTime" : time === "signed" ? "SignedTime"
      : rate === "positive" ? "PositiveRate" : rate === "nonzero" ? "NonzeroRate" : rate === "signed" ? "SignedRate"
      : typeof named === "string" ? named : undefined;
    const reference = { $ref: "#/$defs/" + name };
    if (name && definitions[name]) return reference;
    for (const key of ["properties", "patternProperties"]) {
      if (exact[key]) exact[key] = Object.fromEntries(Object.entries(exact[key] as Record<string, Schema>)
        .map(([field, value]) => [field, project(value)]));
    }
    if (exact.items) exact.items = Array.isArray(exact.items) ? exact.items.map(project) : project(exact.items as Schema);
    if (Array.isArray(exact.anyOf)) exact.anyOf = exact.anyOf.map(project);
    if (!name) return exact;
    definitions[name] = time || rate ? scalarSyntax(exact, String(time ?? rate), !!rate)
      : path ? { anyOf: [exact, { type: "string", minLength: 1, description: syntax.path }] } : exact;
    return reference;
  }
  const schema = project(input);
  return Object.keys(definitions).length ? { ...schema, $defs: definitions } : schema;
}

function describe(kind: DefinedKind) {
  const { summary, family, input, result, examples } = nleOperationDefinitions[kind];
  return { kind, family, summary, inputSchema: cliSchema({ ...input }), resultSchema: result, examples };
}

function fieldLabel(field: Schema): string {
  if (field.const !== undefined) return JSON.stringify(field.const);
  if (field.$ref) return String(field.$ref).split("/").at(-1)!;
  if (Array.isArray(field.enum)) return field.enum.join(" | ");
  if (Array.isArray(field.items)) return "[" + field.items.map(fieldLabel).join(", ") + "]";
  if (field.items) return fieldLabel(field.items as Schema) + "[]";
  if (field.properties) {
    const required = new Set(field.required as string[] | undefined);
    return "{ " + Object.entries(field.properties).map(([key, value]) =>
      key + (required.has(key) ? "" : "?") + " " + fieldLabel(value as Schema)).join(", ") + " }";
  }
  if (Array.isArray(field.anyOf)) return field.anyOf.map(fieldLabel).join(" | ");
  if (field.patternProperties) return "Record<string, " + fieldLabel(Object.values(field.patternProperties)[0] as Schema) + ">";
  return String(field.type ?? "value") + (field.minimum !== undefined && field.minimum !== Number.MIN_SAFE_INTEGER ? " ≥ " + field.minimum : "")
    + (field.exclusiveMinimum !== undefined ? " > " + field.exclusiveMinimum : "")
    + (field.maximum !== undefined && field.maximum !== Number.MAX_SAFE_INTEGER ? " ≤ " + field.maximum : "");
}

export function formatNleApplySchema(filter?: string, compact = false): { readonly value: unknown; readonly text: string; readonly failed?: boolean } {
  const needle = filter?.trim().toLowerCase() ?? "";
  const named = Object.entries(nleInputTypes).find(([name]) => name.toLowerCase() === needle);
  if (named) {
    const schema = cliSchema({ ...named[1] });
    return { value: { name: named[0], schema }, text: named[0] + "\n" + JSON.stringify(schema, null, 2) };
  }
  const kinds = Object.keys(nleOperationDefinitions).filter(definedKind);
  const exact = definedKind(needle);
  const family = kinds.filter(kind => nleOperationDefinitions[kind].family === needle);
  const selected = exact ? [needle] : family.length ? family : kinds.filter(kind => {
    const entry = nleOperationDefinitions[kind];
    return [kind, entry.family, entry.summary].some(value => value.toLowerCase().includes(needle));
  });
  if (!selected.length) {
    const message = 'No NLE operation or input type matches "' + filter + '". Run hypit nle apply --schema to list operations.';
    return { value: { operations: [], message }, text: message, failed: true };
  }
  if (compact) {
    const operations = selected.map(kind => ({ kind, family: nleOperationDefinitions[kind].family }));
    return { value: { operations }, text: operations.map(entry => `[${entry.family}] ${entry.kind}`).join("\n") };
  }
  const operations = selected.map(describe);
  const lines = ["NLE apply", ""];
  for (const entry of operations) {
    lines.push("[" + entry.family + "] " + entry.kind, "  " + entry.summary);
    if (!exact) continue;
    const schema = entry.inputSchema;
    const variants = !schema.properties && Array.isArray(schema.anyOf) ? schema.anyOf : [schema];
    for (const variant of variants) lines.push("  Input " + fieldLabel(variant));
    if (entry.resultSchema) lines.push("  Result " + fieldLabel({ ...entry.resultSchema }));
    for (const example of entry.examples) lines.push("  Example " + JSON.stringify(example));
    lines.push("", "A trailing ? marks an optional field. Add --json for the complete schema.");
    const types = Object.keys(schema.$defs ?? {});
    if (types.some(type => /Time$|Duration$/u.test(type))) lines.push(syntax.time);
    if (types.some(type => /Rate$/u.test(type))) lines.push(syntax.rate);
    if (types.includes("NleAnimatedPath")) lines.push(syntax.path);
  }
  if (!exact) lines.push("", "Use hypit nle apply --schema <kind> for fields and examples. Add --json for structured output.");
  const inputTypes = Object.keys(nleInputTypes);
  if (!needle) lines.push("", "Named inputs available with --schema <type>", "  " + inputTypes.join(", "));
  return { value: { syntax, ...(!needle ? { inputTypes } : {}), operations }, text: lines.join("\n") };
}
