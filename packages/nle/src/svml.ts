import {
  exactTemporalRational,
  type ExactTemporalValue,
  type TemporalMapPiece,
} from "@hypit/temporal/algebra";
import {
  formatNleEasing,
  formatNlePathString,
  isNleZeroSpatialTangent,
  nleAnimatedTrackType,
  nleAnimatedValueTypes,
  nleAnimationLoops,
  parseNleEasing,
  parseNlePathString,
  type NleAnimatedPath,
  type NleAnimatedTrack,
  type NleAnimatedValue,
  type NleAnimatedValueType,
  type NleAnimatedVec2,
  type NleAnimatedVec3,
  type NleAnimationLoop,
  type NleAnimationMap,
  type NleKeyframe,
  type NleNumberAnimatedTrack,
  type NleSpatialKeyframe,
} from "./animated.js";
import { normalizeNlePictureLayout } from "./picture.js";
import {
  defaultNleAudioBusId,
  defaultNleEditRate,
  nleAudioAnimatedProperties,
  nleAudioCrossfadeCurves,
  nleAudioSendAnimatedProperties,
  nleEffectMaskChannels,
  nleEffectMaskTimingModes,
  nlePathEffectMaskModes,
  nlePictureAnimatedProperties,
  nleProjectFormat,
  isNleComponentTrackRole,
  type NleAdjustItem,
  type NleAudioAnimations,
  type NleAudioBus,
  type NleAudioBusProcess,
  type NleAudioComposition,
  type NleAudioCrossfade,
  type NleAudioCrossfadeCurve,
  type NleAudioItem,
  type NleAudioItemProcess,
  type NleAudioSend,
  type NleAudioSendAnimations,
  type NleAudioTrack,
  type NleAudioTrackProcess,
  type NleComposition,
  type NleCompositionSourceWindow,
  type NleEffectMask,
  type NleEffectMaskChannel,
  type NleEffectMaskFit,
  type NleEffectMaskTimingMode,
  type NlePathEffectMaskEntry,
  type NlePathEffectMaskMode,
  type NlePictureAnimations,
  type NlePictureAppearance,
  type NlePictureComposition,
  type NlePictureCrop,
  type NlePictureLayout,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureReconstruction,
  type NlePictureTrack,
  type NlePictureTrackRole,
  type NlePictureTransition,
  type NleProcessControlTime,
  type NleProject,
  type NleTimeMapping,
} from "./types.js";

type XmlElement = {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  readonly text: string;
};

function fail(message: string): never {
  throw new Error(`SVML ${message}`);
}

class XmlReader {
  private offset = 0;

  public constructor(private readonly source: string) {}

  public read(): XmlElement {
    this.skipWhitespace();
    if (this.source.startsWith("<?xml", this.offset)) {
      const end = this.source.indexOf("?>", this.offset + 5);
      if (end < 0) fail("XML declaration is not closed.");
      this.offset = end + 2;
    }
    this.skipMisc();
    const root = this.element();
    this.skipMisc();
    if (this.offset !== this.source.length) fail("contains content after its root element.");
    return root;
  }

  private skipWhitespace(): void {
    while (/\s/u.test(this.source[this.offset] ?? "")) this.offset += 1;
  }

  private skipMisc(): void {
    for (;;) {
      this.skipWhitespace();
      if (!this.source.startsWith("<!--", this.offset)) return;
      const end = this.source.indexOf("-->", this.offset + 4);
      if (end < 0) fail("comment is not closed.");
      this.offset = end + 3;
    }
  }

  private name(): string {
    const match = /^[A-Za-z][A-Za-z0-9._-]*/u.exec(this.source.slice(this.offset));
    if (match === null) fail(`expects a name at byte ${this.offset}.`);
    this.offset += match[0].length;
    return match[0];
  }

  private attributeValue(): string {
    const quote = this.source[this.offset];
    if (quote !== '"' && quote !== "'") fail(`expects a quoted attribute at byte ${this.offset}.`);
    this.offset += 1;
    const end = this.source.indexOf(quote, this.offset);
    if (end < 0) fail("attribute is not closed.");
    const value = decodeEntities(this.source.slice(this.offset, end));
    this.offset = end + 1;
    return value;
  }

  private element(): XmlElement {
    if (this.source[this.offset] !== "<") fail(`expects an element at byte ${this.offset}.`);
    if (this.source.startsWith("<!", this.offset) || this.source.startsWith("<?", this.offset)) {
      fail(`does not allow declarations at byte ${this.offset}.`);
    }
    this.offset += 1;
    const name = this.name();
    const attributes: Record<string, string> = {};
    for (;;) {
      this.skipWhitespace();
      if (this.source.startsWith("/>", this.offset)) {
        this.offset += 2;
        return { name, attributes, children: [], text: "" };
      }
      if (this.source[this.offset] === ">") {
        this.offset += 1;
        break;
      }
      const attribute = this.name();
      if (Object.hasOwn(attributes, attribute)) fail(`<${name}> repeats attribute ${attribute}.`);
      this.skipWhitespace();
      if (this.source[this.offset] !== "=") fail(`<${name}> attribute ${attribute} has no value.`);
      this.offset += 1;
      this.skipWhitespace();
      attributes[attribute] = this.attributeValue();
    }

    const children: XmlElement[] = [];
    let text = "";
    for (;;) {
      if (this.source.startsWith(`</${name}`, this.offset)) {
        this.offset += name.length + 2;
        this.skipWhitespace();
        if (this.source[this.offset] !== ">") fail(`</${name}> is malformed.`);
        this.offset += 1;
        return { name, attributes, children, text: decodeEntities(text) };
      }
      if (this.offset >= this.source.length) fail(`<${name}> is not closed.`);
      if (this.source.startsWith("<!--", this.offset)) {
        const end = this.source.indexOf("-->", this.offset + 4);
        if (end < 0) fail("comment is not closed.");
        this.offset = end + 3;
      } else if (this.source[this.offset] === "<") {
        children.push(this.element());
      } else {
        const end = this.source.indexOf("<", this.offset);
        if (end < 0) fail(`<${name}> is not closed.`);
        text += this.source.slice(this.offset, end);
        this.offset = end;
      }
    }
  }
}

function decodeEntities(value: string): string {
  if (/&(?!(?:amp|lt|gt|quot|apos|#x[0-9A-Fa-f]+|#[0-9]+);)/u.test(value)) {
    fail("contains an unknown entity.");
  }
  return value.replace(/&(?:amp|lt|gt|quot|apos|#x[0-9A-Fa-f]+|#[0-9]+);/gu, (entity) => {
    if (entity === "&amp;") return "&";
    if (entity === "&lt;") return "<";
    if (entity === "&gt;") return ">";
    if (entity === "&quot;") return '"';
    if (entity === "&apos;") return "'";
    const hexadecimal = entity.startsWith("&#x");
    const code = Number.parseInt(entity.slice(hexadecimal ? 3 : 2, -1), hexadecimal ? 16 : 10);
    if (!Number.isSafeInteger(code) || code < 0 || code > 0x10ffff) fail(`contains invalid entity ${entity}.`);
    return String.fromCodePoint(code);
  });
}

function element(value: XmlElement, name: string): void {
  if (value.name !== name) fail(`expects <${name}>, received <${value.name}>.`);
}

function attributes(value: XmlElement, required: readonly string[], optional: readonly string[] = []): void {
  const allowed = new Set([...required, ...optional]);
  for (const name of Object.keys(value.attributes)) {
    if (!allowed.has(name)) fail(`<${value.name}> has unknown attribute ${name}.`);
  }
  for (const name of required) {
    if (value.attributes[name] === undefined) fail(`<${value.name}> requires attribute ${name}.`);
  }
}

function emptyText(value: XmlElement): void {
  if (value.text.trim().length > 0) fail(`<${value.name}> does not accept text.`);
}

function attr(value: XmlElement, name: string): string {
  const result = value.attributes[name];
  if (result === undefined) fail(`<${value.name}> requires attribute ${name}.`);
  return result;
}

function optionalAttr(value: XmlElement, name: string): string | undefined {
  return value.attributes[name];
}

function booleanAttr(value: XmlElement, name: string): boolean {
  const result = attr(value, name);
  if (result === "true") return true;
  if (result === "false") return false;
  return fail(`<${value.name}> attribute ${name} must be true or false.`);
}

function numberAttr(value: XmlElement, name: string): number {
  const result = Number(attr(value, name));
  if (!Number.isFinite(result)) fail(`<${value.name}> attribute ${name} must be finite.`);
  return result;
}

function integer(value: string, label: string): number {
  const result = Number(value);
  if (!Number.isSafeInteger(result)) fail(`${label} must be a safe integer.`);
  return result;
}

function time(value: string, label: string): ExactTemporalValue {
  const match = /^(-?(?:0|[1-9][0-9]*))\/([1-9][0-9]*)$/u.exec(value);
  if (match === null) fail(`${label} must be an exact seconds rational.`);
  const denominator = Number(match[2]);
  if (!Number.isSafeInteger(denominator)) fail(`${label} denominator must be a safe integer.`);
  return { ticks: match[1]!, timeBase: { numerator: 1, denominator } };
}

function rate(value: string, label: string): { readonly numerator: number; readonly denominator: number } {
  const match = /^(-?(?:0|[1-9][0-9]*))\/([1-9][0-9]*)$/u.exec(value);
  if (match === null) fail(`${label} must be a rational rate.`);
  return { numerator: integer(match[1]!, `${label} numerator`), denominator: integer(match[2]!, `${label} denominator`) };
}

class ClosedJsonReader {
  private offset = 0;

  public constructor(
    private readonly source: string,
    private readonly label: string,
  ) {}

  public readObject(): Readonly<Record<string, unknown>> {
    this.skipWhitespace();
    const result = this.value();
    this.skipWhitespace();
    if (this.offset !== this.source.length) this.invalid("contains content after its JSON value");
    if (result === null || typeof result !== "object" || Array.isArray(result)) {
      this.invalid("must contain a JSON object", 0);
    }
    return result as Readonly<Record<string, unknown>>;
  }

  private invalid(message: string, offset = this.offset): never {
    return fail(`${this.label} ${message} at character ${offset}.`);
  }

  private skipWhitespace(): void {
    while (this.source[this.offset] === " " || this.source[this.offset] === "\t"
      || this.source[this.offset] === "\n" || this.source[this.offset] === "\r") this.offset += 1;
  }

  private value(): unknown {
    this.skipWhitespace();
    const character = this.source[this.offset];
    if (character === "{") return this.object();
    if (character === "[") return this.array();
    if (character === '"') return this.string();
    if (character === "t") return this.keyword("true", true);
    if (character === "f") return this.keyword("false", false);
    if (character === "n") return this.keyword("null", null);
    return this.number();
  }

  private keyword(token: string, value: boolean | null): boolean | null {
    if (!this.source.startsWith(token, this.offset)) this.invalid(`contains invalid token`);
    this.offset += token.length;
    return value;
  }

  private string(): string {
    const start = this.offset;
    this.offset += 1;
    for (;;) {
      const character = this.source[this.offset];
      if (character === undefined) this.invalid("contains an unclosed JSON string", start);
      if (character === '"') {
        this.offset += 1;
        try {
          return JSON.parse(this.source.slice(start, this.offset)) as string;
        } catch {
          this.invalid("contains an invalid JSON string", start);
        }
      }
      if (character.charCodeAt(0) < 0x20) this.invalid("contains a control character in a JSON string");
      this.offset += 1;
      if (character !== "\\") continue;
      const escape = this.source[this.offset];
      if (escape === undefined || !'"\\/bfnrtu'.includes(escape)) this.invalid("contains an invalid JSON escape");
      this.offset += 1;
      if (escape !== "u") continue;
      const digits = this.source.slice(this.offset, this.offset + 4);
      if (!/^[0-9A-Fa-f]{4}$/u.test(digits)) this.invalid("contains an invalid JSON Unicode escape");
      this.offset += 4;
    }
  }

  private number(): number {
    const match = /^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?/u.exec(this.source.slice(this.offset));
    if (match === null) this.invalid("expects a JSON value");
    this.offset += match[0].length;
    const result = Number(match[0]);
    if (!Number.isFinite(result)) this.invalid("contains a non-finite JSON number", this.offset - match[0].length);
    return result;
  }

  private array(): readonly unknown[] {
    this.offset += 1;
    const result: unknown[] = [];
    this.skipWhitespace();
    if (this.source[this.offset] === "]") {
      this.offset += 1;
      return result;
    }
    for (;;) {
      result.push(this.value());
      this.skipWhitespace();
      if (this.source[this.offset] === "]") {
        this.offset += 1;
        return result;
      }
      if (this.source[this.offset] !== ",") this.invalid("expects a comma between JSON array values");
      this.offset += 1;
    }
  }

  private object(): Readonly<Record<string, unknown>> {
    this.offset += 1;
    const result: Record<string, unknown> = {};
    const names = new Set<string>();
    this.skipWhitespace();
    if (this.source[this.offset] === "}") {
      this.offset += 1;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.source[this.offset] !== '"') this.invalid("expects a quoted JSON object name");
      const nameOffset = this.offset;
      const name = this.string();
      if (names.has(name)) this.invalid(`repeats JSON object name ${JSON.stringify(name)}`, nameOffset);
      names.add(name);
      this.skipWhitespace();
      if (this.source[this.offset] !== ":") this.invalid("expects a colon after a JSON object name");
      this.offset += 1;
      const member = this.value();
      Object.defineProperty(result, name, {
        configurable: true,
        enumerable: true,
        value: member,
        writable: true,
      });
      this.skipWhitespace();
      if (this.source[this.offset] === "}") {
        this.offset += 1;
        return result;
      }
      if (this.source[this.offset] !== ",") this.invalid("expects a comma between JSON object members");
      this.offset += 1;
    }
  }
}

function jsonObject(value: XmlElement): Readonly<Record<string, unknown>> {
  if (value.children.length > 0) fail(`<${value.name}> accepts JSON text only.`);
  return new ClosedJsonReader(value.text, `<${value.name}>`).readObject();
}

function onlyChild(value: XmlElement, name: string): XmlElement {
  const matches = value.children.filter((child) => child.name === name);
  if (matches.length !== 1) fail(`<${value.name}> requires exactly one <${name}>.`);
  return matches[0]!;
}

function optionalChild(value: XmlElement, name: string): XmlElement | undefined {
  const matches = value.children.filter((child) => child.name === name);
  if (matches.length > 1) fail(`<${value.name}> repeats <${name}>.`);
  return matches[0];
}

function assertChildren(value: XmlElement, allowed: readonly string[]): void {
  const names = new Set(allowed);
  for (const child of value.children) {
    if (!names.has(child.name)) fail(`<${value.name}> has unknown child <${child.name}>.`);
  }
  emptyText(value);
}

function packageSymbol(value: XmlElement): { readonly package: string; readonly symbol: string } {
  return { package: attr(value, "package"), symbol: attr(value, "symbol") };
}


function readTimeMapping(value: XmlElement, optional: readonly string[] = []): NleTimeMapping {
  attributes(value, [], optional);
  assertChildren(value, ["linear", "cubic"]);
  return { pieces: value.children.map((piece, index): TemporalMapPiece => {
    if (piece.name === "linear") {
      attributes(piece, ["target-start", "target-end", "source-start", "rate"], ["wrap-start", "wrap-end"]);
      assertChildren(piece, []);
      const wrapStart = optionalAttr(piece, "wrap-start");
      const wrapEnd = optionalAttr(piece, "wrap-end");
      if ((wrapStart === undefined) !== (wrapEnd === undefined)) fail(`<linear> requires both wrap attributes.`);
      return {
        target: {
          start: time(attr(piece, "target-start"), `time piece ${index} target-start`),
          end: time(attr(piece, "target-end"), `time piece ${index} target-end`),
        },
        sourceAtStart: time(attr(piece, "source-start"), `time piece ${index} source-start`),
        rate: rate(attr(piece, "rate"), `time piece ${index} rate`),
        ...(wrapStart === undefined ? {} : { wrap: {
          start: time(wrapStart, `time piece ${index} wrap-start`),
          end: time(wrapEnd!, `time piece ${index} wrap-end`),
        } }),
      };
    }
    attributes(piece, [
      "target-start", "target-end", "source-start", "source-control-1", "source-control-2", "source-end",
    ]);
    assertChildren(piece, []);
    return {
      target: {
        start: time(attr(piece, "target-start"), `time piece ${index} target-start`),
        end: time(attr(piece, "target-end"), `time piece ${index} target-end`),
      },
      sourceAtStart: time(attr(piece, "source-start"), `time piece ${index} source-start`),
      sourceControl1: time(attr(piece, "source-control-1"), `time piece ${index} source-control-1`),
      sourceControl2: time(attr(piece, "source-control-2"), `time piece ${index} source-control-2`),
      sourceAtEnd: time(attr(piece, "source-end"), `time piece ${index} source-end`),
    };
  }) };
}

function readLayout(value: XmlElement): NlePictureLayout {
  attributes(value, ["x", "y", "width", "height", "fit"], [
    "scale-x", "scale-y", "content-x", "content-y", "anchor-x", "anchor-y",
    "rotation-x", "rotation-y", "rotation-z", "perspective", "backface-visible", "mirrored",
  ]);
  assertChildren(value, []);
  return normalizeNlePictureLayout({
    x: numberAttr(value, "x"),
    y: numberAttr(value, "y"),
    width: numberAttr(value, "width"),
    height: numberAttr(value, "height"),
    fit: attr(value, "fit") as NlePictureLayout["fit"],
    ...(optionalAttr(value, "scale-x") === undefined ? {} : { scaleX: numberAttr(value, "scale-x") }),
    ...(optionalAttr(value, "scale-y") === undefined ? {} : { scaleY: numberAttr(value, "scale-y") }),
    ...(optionalAttr(value, "content-x") === undefined ? {} : { contentX: numberAttr(value, "content-x") }),
    ...(optionalAttr(value, "content-y") === undefined ? {} : { contentY: numberAttr(value, "content-y") }),
    ...(optionalAttr(value, "anchor-x") === undefined ? {} : { anchorX: numberAttr(value, "anchor-x") }),
    ...(optionalAttr(value, "anchor-y") === undefined ? {} : { anchorY: numberAttr(value, "anchor-y") }),
    ...(optionalAttr(value, "rotation-x") === undefined ? {} : { rotationX: numberAttr(value, "rotation-x") }),
    ...(optionalAttr(value, "rotation-y") === undefined ? {} : { rotationY: numberAttr(value, "rotation-y") }),
    ...(optionalAttr(value, "rotation-z") === undefined ? {} : { rotationZ: numberAttr(value, "rotation-z") }),
    ...(optionalAttr(value, "perspective") === undefined ? {} : { perspective: numberAttr(value, "perspective") }),
    ...(optionalAttr(value, "backface-visible") === undefined ? {} : { backfaceVisible: booleanAttr(value, "backface-visible") }),
    ...(optionalAttr(value, "mirrored") === undefined ? {} : { mirrored: booleanAttr(value, "mirrored") }),
  });
}

function parseAnimatedValue(raw: string, type: NleAnimatedValueType, label: string): NleAnimatedValue {
  if (type === "number") {
    const n = Number(raw);
    if (!Number.isFinite(n)) fail(`${label} must be a finite number.`);
    return n;
  }
  if (type === "vec2" || type === "vec3") {
    const expected = type === "vec2" ? 2 : 3;
    const parts = raw.split(",").map(part => part.trim());
    if (parts.length !== expected) fail(`${label} must contain ${expected} comma-separated finite numbers.`);
    const nums = parts.map(part => {
      const n = Number(part);
      if (!Number.isFinite(n)) fail(`${label} must contain finite numbers.`);
      return n;
    });
    return (expected === 2 ? [nums[0]!, nums[1]!] : [nums[0]!, nums[1]!, nums[2]!]) as readonly [number, number] | readonly [number, number, number];
  }
  if (type === "color") {
    if (!/^#(?:[\da-f]{6}|[\da-f]{8})$/iu.test(raw)) {
      fail(`${label} must be a 6- or 8-digit hex color.`);
    }
    return raw;
  }
  if (type === "boolean") {
    if (raw === "true") return true;
    if (raw === "false") return false;
    fail(`${label} must be true or false.`);
  }
  if (type === "path") {
    try {
      return parseNlePathString(raw, label);
    } catch (error) {
      fail(error instanceof Error ? error.message : String(error));
    }
  }
  return raw;
}

function formatAnimatedValue(value: NleAnimatedValue, type: NleAnimatedValueType): string {
  if (type === "vec2" || type === "vec3") {
    return (value as readonly number[]).join(",");
  }
  if (type === "path") {
    return formatNlePathString(value as NleAnimatedPath);
  }
  return String(value);
}

const pictureAnimateTypes: Readonly<Record<string, NleAnimatedValueType>> = {
  position: "vec2",
  x: "number",
  y: "number",
  scale: "vec2",
  scaleX: "number",
  scaleY: "number",
  rotationX: "number",
  rotationY: "number",
  rotationZ: "number",
  perspective: "number",
  opacity: "number",
};

function readAnimateElement(
  value: XmlElement,
  options?: {
    readonly builtInTypes?: Readonly<Record<string, NleAnimatedValueType>>;
    readonly allowAutoOrientProperty?: string;
  },
): readonly [string, NleAnimatedTrack] {
  attributes(value, ["property"], ["type", "loop", "auto-orient"]);
  assertChildren(value, ["keyframe"]);
  const property = attr(value, "property");
  if (options?.builtInTypes !== undefined && !Object.hasOwn(options.builtInTypes, property)) {
    fail(`<animate> property ${property} is invalid.`);
  }
  const rawType = optionalAttr(value, "type");
  let type: NleAnimatedValueType = "number";
  if (rawType !== undefined) {
    if (!nleAnimatedValueTypes.some(entry => entry === rawType)) {
      fail(`<animate> type ${rawType} is invalid.`);
    }
    type = rawType as NleAnimatedValueType;
  }
  if (options?.builtInTypes !== undefined) {
    const expectedType = options.builtInTypes[property]!;
    if (type !== expectedType) {
      fail(`<animate property="${property}"> requires type="${expectedType}".`);
    }
  }
  const rawAutoOrient = optionalAttr(value, "auto-orient");
  let autoOrient: true | undefined;
  if (rawAutoOrient !== undefined) {
    if (property !== options?.allowAutoOrientProperty || type !== "vec2") {
      fail(`<animate property="${property}"> does not support auto-orient.`);
    }
    if (rawAutoOrient === "true") autoOrient = true;
    else if (rawAutoOrient !== "false") fail(`<animate> auto-orient must be true or false.`);
  }
  const rawLoop = optionalAttr(value, "loop");
  let loop: NleAnimationLoop | undefined;
  if (rawLoop !== undefined && rawLoop !== "none") {
    if (!nleAnimationLoops.some(entry => entry === rawLoop)) {
      fail(`<animate> loop ${rawLoop} is invalid.`);
    }
    loop = rawLoop as NleAnimationLoop;
  }
  const discrete = type === "boolean" || type === "string";
  const spatial = type === "vec2" || type === "vec3";
  const keyframes: (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[] = value.children.map((kf, index) => {
    const rawRoving = optionalAttr(kf, "roving");
    let roving = false;
    if (rawRoving !== undefined) {
      if (!spatial) fail(`<keyframe> roving is only supported on vec2 and vec3 animate.`);
      if (rawRoving === "true") roving = true;
      else if (rawRoving !== "false") fail(`<keyframe> roving must be true or false.`);
    }
    if (roving) {
      attributes(kf, ["roving", "value"], ["in-tangent", "out-tangent"]);
      assertChildren(kf, []);
      const inRaw = optionalAttr(kf, "in-tangent");
      const outRaw = optionalAttr(kf, "out-tangent");
      const inTangent = inRaw === undefined ? undefined : parseAnimatedValue(inRaw, type, `animate ${property} keyframe ${index} in-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
      const outTangent = outRaw === undefined ? undefined : parseAnimatedValue(outRaw, type, `animate ${property} keyframe ${index} out-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
      return {
        roving: true as const,
        value: parseAnimatedValue(attr(kf, "value"), type, `animate ${property} keyframe ${index} value`) as NleAnimatedVec2 | NleAnimatedVec3,
        ...(inTangent === undefined || isNleZeroSpatialTangent(inTangent) ? {} : { inTangent }),
        ...(outTangent === undefined || isNleZeroSpatialTangent(outTangent) ? {} : { outTangent }),
      };
    }
    attributes(kf, ["at", "value"], spatial ? ["edge", "easing", "in-tangent", "out-tangent", "roving"] : ["edge", "easing"]);
    assertChildren(kf, []);
    const edge = optionalAttr(kf, "edge");
    if (edge !== undefined && edge !== "start" && edge !== "end") {
      fail(`<keyframe> edge must be start or end.`);
    }
    const easingRaw = optionalAttr(kf, "easing");
    let easing: ReturnType<typeof parseNleEasing> | undefined;
    if (easingRaw !== undefined) {
      const parsed = parseNleEasing(easingRaw, `<keyframe> easing`);
      if (discrete) {
        if (parsed !== "hold") fail(`<keyframe> easing on ${type} animate must be hold.`);
      } else if (parsed !== "linear") {
        easing = parsed;
      }
    }
    const inRaw = spatial ? optionalAttr(kf, "in-tangent") : undefined;
    const outRaw = spatial ? optionalAttr(kf, "out-tangent") : undefined;
    const inTangent = inRaw === undefined ? undefined : parseAnimatedValue(inRaw, type, `animate ${property} keyframe ${index} in-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
    const outTangent = outRaw === undefined ? undefined : parseAnimatedValue(outRaw, type, `animate ${property} keyframe ${index} out-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
    return {
      at: time(attr(kf, "at"), `animate ${property} keyframe ${index} at`),
      value: parseAnimatedValue(attr(kf, "value"), type, `animate ${property} keyframe ${index} value`),
      ...(edge === undefined || edge === "start" ? {} : { edge }),
      ...(easing === undefined ? {} : { easing }),
      ...(inTangent === undefined || isNleZeroSpatialTangent(inTangent) ? {} : { inTangent }),
      ...(outTangent === undefined || isNleZeroSpatialTangent(outTangent) ? {} : { outTangent }),
    };
  });
  return [property, {
    ...(type === "number" ? {} : { type }),
    ...(loop === undefined ? {} : { loop }),
    ...(autoOrient === undefined ? {} : { autoOrient }),
    keyframes,
  } as NleAnimatedTrack];
}

function readPictureAnimations(value: XmlElement): NlePictureAnimations | undefined {
  const elements = value.children.filter(child => child.name === "animate");
  if (elements.length === 0) return undefined;
  const entries: Record<string, NleAnimatedTrack> = {};
  for (const element of elements) {
    const [property, track] = readAnimateElement(element, {
      builtInTypes: pictureAnimateTypes,
      allowAutoOrientProperty: "position",
    });
    if (entries[property] !== undefined) fail(`<${value.name}> repeats <animate property="${property}">.`);
    entries[property] = track;
  }
  return entries as NlePictureAnimations;
}

function readBuiltInAnimations<Property extends string>(
  value: XmlElement,
  properties: readonly Property[],
): Readonly<Partial<Record<Property, NleNumberAnimatedTrack>>> | undefined {
  const elements = value.children.filter(child => child.name === "animate");
  if (elements.length === 0) return undefined;
  const builtInTypes = Object.fromEntries(properties.map(prop => [prop, "number" as const]));
  const entries: Partial<Record<Property, NleNumberAnimatedTrack>> = {};
  for (const element of elements) {
    const [property, track] = readAnimateElement(element, { builtInTypes });
    if (entries[property as Property] !== undefined) fail(`<${value.name}> repeats <animate property="${property}">.`);
    entries[property as Property] = track as NleNumberAnimatedTrack;
  }
  return entries;
}

function readOpenAnimations(value: XmlElement): NleAnimationMap | undefined {
  const elements = value.children.filter(child => child.name === "animate");
  if (elements.length === 0) return undefined;
  const entries: Record<string, NleAnimatedTrack> = {};
  for (const element of elements) {
    const [property, track] = readAnimateElement(element);
    if (entries[property] !== undefined) fail(`<${value.name}> repeats <animate property="${property}">.`);
    entries[property] = track;
  }
  return entries;
}

function readReconstruction(value: XmlElement): NlePictureReconstruction {
  attributes(value, ["package", "symbol"]);
  assertChildren(value, ["parameters"]);
  return { using: packageSymbol(value), parameters: jsonObject(onlyChild(value, "parameters")) };
}

function readAssetInputs(value: XmlElement, label: string): Readonly<Record<string, { readonly path: string }>> | undefined {
  const assets = value.children.filter((child) => child.name === "asset-input").map((input) => {
    attributes(input, ["name", "path"]);
    assertChildren(input, []);
    return [attr(input, "name"), { path: attr(input, "path") }] as const;
  });
  if (assets.length === 0) return undefined;
  const assetNames = new Set<string>();
  for (const [name] of assets) {
    if (assetNames.has(name)) fail(`${label} repeats Asset input ${name}.`);
    assetNames.add(name);
  }
  return Object.fromEntries(assets);
}

function readParameterRefs(value: XmlElement): readonly string[] | undefined {
  const refs = value.children.filter(child => child.name === "parameter-ref").map(ref => {
    attributes(ref, ["ref"]);
    assertChildren(ref, []);
    return attr(ref, "ref");
  });
  return refs.length === 0 ? undefined : refs;
}

function readEffectMask(value: XmlElement): NleEffectMask {
  const kind = attr(value, "kind");
  if (kind === "path") {
    attributes(value, ["kind"], ["feather", "expansion", "opacity", "invert"]);
    assertChildren(value, ["path", "animate"]);
    const paths: NlePathEffectMaskEntry[] = value.children
      .filter((child) => child.name === "path")
      .map((child, index) => {
        attributes(child, ["id", "value"], ["mode", "opacity", "invert"]);
        assertChildren(child, []);
        const id = attr(child, "id");
        const rawMode = optionalAttr(child, "mode");
        if (rawMode !== undefined && !nlePathEffectMaskModes.includes(rawMode as NlePathEffectMaskMode)) {
          fail(`<path id="${id}"> mode must be add, subtract or intersect.`);
        }
        let parsedPath: NleAnimatedPath;
        try {
          parsedPath = parseNlePathString(attr(child, "value"), `<mask> path[${index}]`);
        } catch (error) {
          fail(error instanceof Error ? error.message : String(error));
        }
        const opacity = optionalAttr(child, "opacity") === undefined ? undefined : numberAttr(child, "opacity");
        const invert = optionalAttr(child, "invert") === undefined ? undefined : booleanAttr(child, "invert");
        return {
          id,
          ...(rawMode === undefined || rawMode === "add" ? {} : { mode: rawMode as NlePathEffectMaskMode }),
          path: parsedPath,
          ...(opacity === undefined || opacity === 1 ? {} : { opacity }),
          ...(invert === true ? { invert: true } : {}),
        };
      });
    const feather = optionalAttr(value, "feather") === undefined ? undefined : numberAttr(value, "feather");
    const expansion = optionalAttr(value, "expansion") === undefined ? undefined : numberAttr(value, "expansion");
    const opacity = optionalAttr(value, "opacity") === undefined ? undefined : numberAttr(value, "opacity");
    const invert = optionalAttr(value, "invert") === undefined ? undefined : booleanAttr(value, "invert");
    const animations = readOpenAnimations(value);
    return {
      kind: "path",
      paths,
      ...(feather === undefined || feather === 0 ? {} : { feather }),
      ...(expansion === undefined || expansion === 0 ? {} : { expansion }),
      ...(opacity === undefined || opacity === 1 ? {} : { opacity }),
      ...(invert === true ? { invert: true } : {}),
      ...(animations === undefined ? {} : { animations }),
    };
  }
  if (kind === "media") {
    attributes(value, ["kind", "path"], ["channel", "feather", "opacity", "invert", "fit", "timing-mode", "speed"]);
    assertChildren(value, ["animate"]);
    const rawChannel = optionalAttr(value, "channel");
    if (rawChannel !== undefined && !nleEffectMaskChannels.includes(rawChannel as NleEffectMaskChannel)) {
      fail(`<mask> channel must be alpha or luma.`);
    }
    const rawFit = optionalAttr(value, "fit");
    if (rawFit !== undefined && rawFit !== "fill" && rawFit !== "contain" && rawFit !== "cover") {
      fail(`<mask> fit must be fill, contain or cover.`);
    }
    const rawTimingMode = optionalAttr(value, "timing-mode");
    if (rawTimingMode !== undefined && !nleEffectMaskTimingModes.includes(rawTimingMode as NleEffectMaskTimingMode)) {
      fail(`<mask> timing-mode must be sync, loop or hold.`);
    }
    const feather = optionalAttr(value, "feather") === undefined ? undefined : numberAttr(value, "feather");
    const opacity = optionalAttr(value, "opacity") === undefined ? undefined : numberAttr(value, "opacity");
    const invert = optionalAttr(value, "invert") === undefined ? undefined : booleanAttr(value, "invert");
    const speed = optionalAttr(value, "speed") === undefined ? undefined : numberAttr(value, "speed");
    const timingMode = rawTimingMode !== undefined && rawTimingMode !== "sync"
      ? (rawTimingMode as NleEffectMaskTimingMode)
      : undefined;
    const timingSpeed = speed !== undefined && speed !== 1 ? speed : undefined;
    const timing = timingMode !== undefined || timingSpeed !== undefined
      ? {
          ...(timingMode === undefined ? {} : { mode: timingMode }),
          ...(timingSpeed === undefined ? {} : { speed: timingSpeed }),
        }
      : undefined;
    const animations = readOpenAnimations(value);
    return {
      kind: "media",
      asset: { path: attr(value, "path") },
      ...(rawChannel === undefined || rawChannel === "alpha" ? {} : { channel: rawChannel as NleEffectMaskChannel }),
      ...(feather === undefined || feather === 0 ? {} : { feather }),
      ...(opacity === undefined || opacity === 1 ? {} : { opacity }),
      ...(invert === true ? { invert: true } : {}),
      ...(rawFit === undefined || rawFit === "fill" ? {} : { fit: rawFit as NleEffectMaskFit }),
      ...(timing === undefined ? {} : { timing }),
      ...(animations === undefined ? {} : { animations }),
    };
  }
  return fail(`<mask> kind must be path or media.`);
}

function readProcessCore(value: XmlElement) {
  const activeStart = optionalAttr(value, "active-start");
  const activeEnd = optionalAttr(value, "active-end");
  if ((activeStart === undefined) !== (activeEnd === undefined)) {
    fail(`<process> requires both active-start and active-end.`);
  }
  const controlTime = optionalChild(value, "control-time");
  const parameterRefs = readParameterRefs(value);
  const assets = readAssetInputs(value, "<process>");
  const animations = readOpenAnimations(value);
  return {
    id: attr(value, "id"),
    operator: packageSymbol(value),
    enabled: booleanAttr(value, "enabled"),
    parameters: jsonObject(onlyChild(value, "parameters")),
    ...(parameterRefs === undefined ? {} : { parameterRefs }),
    ...(assets === undefined ? {} : { assets }),
    ...(animations === undefined ? {} : { animations }),
    ...(activeStart === undefined ? {} : {
      activeRange: {
        start: time(activeStart, `Process ${attr(value, "id")} active-start`),
        end: time(activeEnd!, `Process ${attr(value, "id")} active-end`),
      },
    }),
    ...(controlTime === undefined ? {} : { controlTime: readProcessTime(controlTime) }),
  };
}

function readPictureProcess(value: XmlElement): NlePictureProcess {
  attributes(value, ["id", "package", "symbol", "enabled"], ["active-start", "active-end"]);
  assertChildren(value, ["parameters", "parameter-ref", "asset-input", "animate", "mask", "control-time"]);
  const mask = optionalChild(value, "mask");
  return {
    ...readProcessCore(value),
    ...(mask === undefined ? {} : { mask: readEffectMask(mask) }),
  };
}

function readAudioProcess(value: XmlElement): NleAudioItemProcess & NleAudioTrackProcess {
  attributes(value, ["id", "package", "symbol", "enabled"], ["active-start", "active-end"]);
  assertChildren(value, ["parameters", "parameter-ref", "asset-input", "animate", "control-time"]);
  return readProcessCore(value);
}

function readAudioBusProcess(value: XmlElement): NleAudioBusProcess {
  attributes(value, ["id", "package", "symbol", "enabled"], ["active-start", "active-end"]);
  assertChildren(value, ["parameters", "parameter-ref", "asset-input", "bus-input", "animate", "control-time"]);
  const busInputEntries = value.children.filter(child => child.name === "bus-input").map(input => {
    attributes(input, ["name", "bus"]);
    assertChildren(input, []);
    return [attr(input, "name"), attr(input, "bus")] as const;
  });
  const busInputNames = new Set<string>();
  for (const [name] of busInputEntries) {
    if (busInputNames.has(name)) fail(`<process> repeats Bus input ${name}.`);
    busInputNames.add(name);
  }
  return {
    ...readProcessCore(value),
    ...(busInputEntries.length === 0 ? {} : { busInputs: Object.fromEntries(busInputEntries) }),
  };
}

function readProcessTime(value: XmlElement): NleProcessControlTime {
  const edge = optionalAttr(value, "edge");
  if (edge !== undefined) {
    attributes(value, ["edge", "duration", "control-duration"]);
    assertChildren(value, []);
    if (edge !== "start" && edge !== "end") fail("<control-time> edge must be start or end.");
    return {
      edge,
      duration: time(attr(value, "duration"), "Control placement duration"),
      controlDuration: time(attr(value, "control-duration"), "Control duration"),
    };
  }
  const mapping = readTimeMapping(value, ["control-duration"]);
  const duration = optionalAttr(value, "control-duration");
  return duration === undefined ? mapping : { ...mapping, controlDuration: time(duration, "Control duration") };
}

function readCrop(value: XmlElement): NlePictureCrop {
  const sides = ["left", "top", "right", "bottom"] as const;
  attributes(value, [], sides);
  assertChildren(value, []);
  return Object.fromEntries(sides.flatMap(side => optionalAttr(value, side) === undefined ? [] : [[side, numberAttr(value, side)]]));
}

function readSourceWindow(sourceTime: XmlElement): NleCompositionSourceWindow | undefined {
  const windowStart = optionalAttr(sourceTime, "window-start");
  const windowDuration = optionalAttr(sourceTime, "window-duration");
  const boundaries = optionalAttr(sourceTime, "window-boundaries");
  if ((windowStart === undefined) !== (windowDuration === undefined) || (windowStart === undefined && boundaries !== undefined)) {
    fail("<source-time> requires window-start and window-duration for a reading window.");
  }
  if (windowStart === undefined) return undefined;
  return {
    start: time(windowStart, "Composition source window start"),
    duration: time(windowDuration!, "Composition source clock duration"),
    ...(boundaries === undefined ? {} : { boundaries: boundaries.split(",").map(at => time(at, "Composition source clock boundary")) }),
  };
}

function readPictureAppearance(value: XmlElement): NlePictureAppearance {
  const crop = optionalChild(value, "crop");
  const opacity = optionalAttr(value, "opacity");
  const blendMode = optionalAttr(value, "blend-mode");
  const animations = readPictureAnimations(value);
  const processes = value.children.filter(child => child.name === "process").map(readPictureProcess);
  return {
    layout: readLayout(onlyChild(value, "layout")),
    ...(opacity === undefined ? {} : { opacity: numberAttr(value, "opacity") }),
    ...(blendMode === undefined ? {} : { blendMode: blendMode as NonNullable<NlePictureAppearance["blendMode"]> }),
    ...(crop === undefined ? {} : { crop: readCrop(crop) }),
    ...(animations === undefined ? {} : { animations }),
    ...(processes.length === 0 ? {} : { processes }),
  };
}

function readPicturePresent(value: XmlElement): NlePicturePresentItem {
  attributes(value, ["id", "source", "start", "duration", "enabled"], ["name", "opacity", "blend-mode"]);
  const source = attr(value, "source");
  if (source !== "media" && source !== "media-frame" && source !== "component" && source !== "composition") {
    fail(`<present> source ${source} is invalid.`);
  }
  const sourceChild = source === "media" || source === "media-frame" ? "media" : source;
  assertChildren(value, [sourceChild, "source-time", "crop", "layout", "animate", "process"]);
  const sourceTimeEl = onlyChild(value, "source-time");
  const base = {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    kind: "present" as const,
    start: time(attr(value, "start"), `Present ${attr(value, "id")} start`),
    duration: time(attr(value, "duration"), `Present ${attr(value, "id")} duration`),
    enabled: booleanAttr(value, "enabled"),
    sourceTime: readTimeMapping(sourceTimeEl, source === "composition" ? ["window-start", "window-duration", "window-boundaries"] : []),
    picture: readPictureAppearance(value),
  };
  if (source === "media" || source === "media-frame") {
    const media = onlyChild(value, "media");
    attributes(media, ["path"]);
    assertChildren(media, ["reconstruction"]);
    const sampling = optionalChild(media, "reconstruction");
    return {
      ...base,
      source,
      asset: { path: attr(media, "path") },
      ...(sampling === undefined ? {} : { reconstruction: readReconstruction(sampling) }),
    };
  }
  if (source === "component") {
    const component = onlyChild(value, "component");
    attributes(component, ["package", "symbol"], ["source-width", "source-height", "source-duration"]);
    assertChildren(component, ["parameters", "parameter-ref", "asset-input", "animate"]);
    const sourceWidth = optionalAttr(component, "source-width");
    const sourceHeight = optionalAttr(component, "source-height");
    if ((sourceWidth === undefined) !== (sourceHeight === undefined)) {
      fail(`<component> requires both source-width and source-height.`);
    }
    const sourceDuration = optionalAttr(component, "source-duration");
    const assets = readAssetInputs(component, "<component>");
    const refs = readParameterRefs(component);
    const animations = readOpenAnimations(component);
    return {
      ...base,
      source,
      component: packageSymbol(component),
      parameters: jsonObject(onlyChild(component, "parameters")),
      ...(refs === undefined ? {} : { parameterRefs: refs }),
      ...(assets === undefined ? {} : { assets }),
      ...(animations === undefined ? {} : { animations }),
      ...(sourceWidth === undefined ? {} : {
        sourceSize: { width: numberAttr(component, "source-width"), height: numberAttr(component, "source-height") },
      }),
      ...(sourceDuration === undefined ? {} : {
        sourceDuration: time(sourceDuration, `Component ${base.id} source-duration`),
      }),
    };
  }
  const composition = onlyChild(value, "composition");
  attributes(composition, ["ref"]);
  assertChildren(composition, []);
  const sourceWindow = readSourceWindow(sourceTimeEl);
  return {
    ...base,
    source: "composition",
    composition: attr(composition, "ref"),
    ...(sourceWindow === undefined ? {} : { sourceWindow }),
  };
}

function readAdjust(value: XmlElement): NleAdjustItem {
  attributes(value, ["id", "package", "symbol", "start", "duration", "enabled"], ["name"]);
  assertChildren(value, ["parameters", "parameter-ref", "asset-input", "animate", "mask", "control-time"]);
  const controlTime = optionalChild(value, "control-time");
  const mask = optionalChild(value, "mask");
  const parameterRefs = readParameterRefs(value);
  const assets = readAssetInputs(value, "<adjust>");
  const animations = readOpenAnimations(value);
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    kind: "adjust",
    operator: packageSymbol(value),
    start: time(attr(value, "start"), `Adjust ${attr(value, "id")} start`),
    duration: time(attr(value, "duration"), `Adjust ${attr(value, "id")} duration`),
    enabled: booleanAttr(value, "enabled"),
    parameters: jsonObject(onlyChild(value, "parameters")),
    ...(parameterRefs === undefined ? {} : { parameterRefs }),
    ...(assets === undefined ? {} : { assets }),
    ...(animations === undefined ? {} : { animations }),
    ...(mask === undefined ? {} : { mask: readEffectMask(mask) }),
    ...(controlTime === undefined ? {} : { controlTime: readProcessTime(controlTime) }),
  };
}

function readPictureTrack(value: XmlElement): NlePictureTrack {
  attributes(value, ["id", "role", "enabled"], ["name"]);
  assertChildren(value, ["present", "adjust"]);
  const role = attr(value, "role");
  if (role !== "picture" && role !== "filter" && role !== "effect" && !isNleComponentTrackRole(role)) {
    fail(`<track> role ${role} is invalid.`);
  }
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    role: role as NlePictureTrackRole,
    enabled: booleanAttr(value, "enabled"),
    items: value.children.map(child => child.name === "present" ? readPicturePresent(child) : readAdjust(child)),
  };
}

function readPictureTransition(value: XmlElement): NlePictureTransition {
  attributes(value, ["id", "outgoing", "incoming", "duration", "package", "symbol"], ["name", "enabled"]);
  assertChildren(value, ["parameters", "parameter-ref", "asset-input", "animate"]);
  const name = optionalAttr(value, "name");
  const enabled = optionalAttr(value, "enabled");
  const parameterRefs = readParameterRefs(value);
  const assets = readAssetInputs(value, "<transition>");
  const animations = readOpenAnimations(value);
  return {
    id: attr(value, "id"),
    ...(name === undefined ? {} : { name }),
    ...(enabled === undefined ? {} : { enabled: booleanAttr(value, "enabled") }),
    outgoing: attr(value, "outgoing"),
    incoming: attr(value, "incoming"),
    duration: time(attr(value, "duration"), `Transition ${attr(value, "id")} duration`),
    operator: packageSymbol(value),
    parameters: jsonObject(onlyChild(value, "parameters")),
    ...(parameterRefs === undefined ? {} : { parameterRefs }),
    ...(assets === undefined ? {} : { assets }),
    ...(animations === undefined ? {} : { animations }),
  };
}

function readPictureDomain(value: XmlElement): NlePictureComposition {
  attributes(value, ["width", "height"]);
  assertChildren(value, ["track", "transition"]);
  return {
    canvas: { width: numberAttr(value, "width"), height: numberAttr(value, "height") },
    tracks: value.children.filter(child => child.name === "track").map(readPictureTrack),
    transitions: value.children.filter(child => child.name === "transition").map(readPictureTransition),
  };
}

function readAudioSend(value: XmlElement): NleAudioSend {
  attributes(value, ["to"], ["gain"]);
  assertChildren(value, ["animate"]);
  const gain = optionalAttr(value, "gain");
  const animations: NleAudioSendAnimations | undefined = readBuiltInAnimations(value, nleAudioSendAnimatedProperties);
  return {
    to: attr(value, "to"),
    ...(gain === undefined ? {} : { gain: numberAttr(value, "gain") }),
    ...(animations === undefined ? {} : { animations }),
  };
}

function readAudioPresent(value: XmlElement): NleAudioItem {
  attributes(value, ["id", "source", "start", "duration", "enabled"], ["name", "gain", "pan"]);
  const source = attr(value, "source");
  if (source !== "media" && source !== "composition") {
    fail(`<present> source ${source} is invalid on an Audio Track.`);
  }
  assertChildren(value, [source, "source-time", "animate", "process"]);
  const sourceTimeEl = onlyChild(value, "source-time");
  const gain = optionalAttr(value, "gain");
  const pan = optionalAttr(value, "pan");
  const animations = readBuiltInAnimations(value, nleAudioAnimatedProperties);
  const processes = value.children.filter(child => child.name === "process").map(readAudioProcess);
  const base = {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    kind: "present" as const,
    start: time(attr(value, "start"), `Present ${attr(value, "id")} start`),
    duration: time(attr(value, "duration"), `Present ${attr(value, "id")} duration`),
    enabled: booleanAttr(value, "enabled"),
    sourceTime: readTimeMapping(sourceTimeEl, source === "composition" ? ["window-start", "window-duration", "window-boundaries"] : []),
    ...(gain === undefined ? {} : { gain: numberAttr(value, "gain") }),
    ...(pan === undefined ? {} : { pan: numberAttr(value, "pan") }),
    ...(animations === undefined ? {} : { animations }),
    ...(processes.length === 0 ? {} : { processes }),
  };
  if (source === "media") {
    const media = onlyChild(value, "media");
    attributes(media, ["path"], ["stream"]);
    assertChildren(media, []);
    const rawStream = optionalAttr(media, "stream");
    let audioStream: number | undefined;
    if (rawStream !== undefined) {
      if (!/^(?:0|[1-9][0-9]*)$/u.test(rawStream)) {
        fail(`<media> stream ${rawStream} must be a non-negative integer.`);
      }
      audioStream = Number(rawStream);
      if (!Number.isSafeInteger(audioStream)) {
        fail(`<media> stream ${rawStream} is out of range.`);
      }
    }
    return {
      ...base,
      source: "media",
      asset: { path: attr(media, "path") },
      ...(audioStream === undefined ? {} : { audioStream }),
    };
  }
  const composition = onlyChild(value, "composition");
  attributes(composition, ["ref"]);
  assertChildren(composition, []);
  const sourceWindow = readSourceWindow(sourceTimeEl);
  return {
    ...base,
    source: "composition",
    composition: attr(composition, "ref"),
    ...(sourceWindow === undefined ? {} : { sourceWindow }),
  };
}

function readAudioTrack(value: XmlElement): NleAudioTrack {
  attributes(value, ["id", "enabled"], ["name", "bus", "gain", "pan"]);
  assertChildren(value, ["animate", "send", "process", "present"]);
  const audioBus = optionalAttr(value, "bus");
  const gain = optionalAttr(value, "gain");
  const pan = optionalAttr(value, "pan");
  const animations = readBuiltInAnimations(value, nleAudioAnimatedProperties);
  const sends = value.children.filter(child => child.name === "send").map(readAudioSend);
  const processes = value.children.filter(child => child.name === "process").map(readAudioProcess);
  const items = value.children.filter(child => child.name === "present").map(readAudioPresent);
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    enabled: booleanAttr(value, "enabled"),
    ...(audioBus === undefined || audioBus === defaultNleAudioBusId ? {} : { audioBus }),
    ...(gain === undefined ? {} : { gain: numberAttr(value, "gain") }),
    ...(pan === undefined ? {} : { pan: numberAttr(value, "pan") }),
    ...(animations === undefined ? {} : { animations }),
    ...(sends.length === 0 ? {} : { sends }),
    ...(processes.length === 0 ? {} : { processes }),
    items,
  };
}

function readAudioBus(value: XmlElement): NleAudioBus {
  attributes(value, ["id", "name", "enabled"], ["to", "gain", "pan"]);
  assertChildren(value, ["animate", "send", "process"]);
  const id = attr(value, "id");
  const output = optionalAttr(value, "to");
  const gain = optionalAttr(value, "gain");
  const pan = optionalAttr(value, "pan");
  const animations = readBuiltInAnimations(value, nleAudioAnimatedProperties);
  const sends = value.children.filter(child => child.name === "send").map(readAudioSend);
  const processes = value.children.filter(child => child.name === "process").map(readAudioBusProcess);
  return {
    id,
    name: attr(value, "name"),
    enabled: booleanAttr(value, "enabled"),
    ...(output === undefined || (id !== defaultNleAudioBusId && output === defaultNleAudioBusId) ? {} : { output }),
    ...(gain === undefined ? {} : { gain: numberAttr(value, "gain") }),
    ...(pan === undefined ? {} : { pan: numberAttr(value, "pan") }),
    ...(animations === undefined ? {} : { animations }),
    ...(sends.length === 0 ? {} : { sends }),
    ...(processes.length === 0 ? {} : { processes }),
  };
}

function readAudioCrossfade(value: XmlElement): NleAudioCrossfade {
  attributes(value, ["id", "outgoing", "incoming", "duration"], ["curve", "enabled"]);
  assertChildren(value, []);
  const curve = optionalAttr(value, "curve");
  if (curve !== undefined && !nleAudioCrossfadeCurves.includes(curve as NleAudioCrossfadeCurve)) {
    fail(`<crossfade> curve must be equal-power or linear.`);
  }
  const enabled = optionalAttr(value, "enabled");
  return {
    id: attr(value, "id"),
    ...(enabled === undefined ? {} : { enabled: booleanAttr(value, "enabled") }),
    outgoing: attr(value, "outgoing"),
    incoming: attr(value, "incoming"),
    duration: time(attr(value, "duration"), `Crossfade ${attr(value, "id")} duration`),
    ...(curve === undefined || curve === "equal-power" ? {} : { curve: curve as NleAudioCrossfadeCurve }),
  };
}

function readAudioDomain(value: XmlElement): NleAudioComposition {
  attributes(value, []);
  assertChildren(value, ["track", "bus", "crossfade"]);
  return {
    tracks: value.children.filter(child => child.name === "track").map(readAudioTrack),
    buses: value.children.filter(child => child.name === "bus").map(readAudioBus),
    crossfades: value.children.filter(child => child.name === "crossfade").map(readAudioCrossfade),
  };
}

function readComposition(value: XmlElement): NleComposition {
  attributes(value, ["id", "name"]);
  assertChildren(value, ["picture", "audio", "group"]);
  const audioEl = optionalChild(value, "audio");
  return {
    id: attr(value, "id"),
    name: attr(value, "name"),
    picture: readPictureDomain(onlyChild(value, "picture")),
    audio: audioEl === undefined ? { tracks: [], buses: [], crossfades: [] } : readAudioDomain(audioEl),
    groups: value.children.filter((child) => child.name === "group").map(group => {
      attributes(group, ["id"]);
      assertChildren(group, ["member"]);
      return { id: attr(group, "id"), items: group.children.map(member => {
        attributes(member, ["item"]);
        assertChildren(member, []);
        return attr(member, "item");
      }) };
    }),
  };
}

export function parseSvml(source: string): NleProject {
  const root = new XmlReader(source).read();
  element(root, "svml");
  attributes(root, ["id", "name", "root"], ["edit-rate"]);
  assertChildren(root, ["composition", "parameter-record"]);
  const editRate = optionalAttr(root, "edit-rate");
  const records = root.children.filter(child => child.name === "parameter-record").map(value => {
    attributes(value, ["id", "name", "package", "symbol", "group"], ["target"]);
    assertChildren(value, ["parameters"]);
    const target = optionalAttr(value, "target");
    if (target !== undefined && target !== "component" && target !== "operator") {
      fail(`<parameter-record> target must be component or operator.`);
    }
    return { id: attr(value, "id"), name: attr(value, "name"),
      ...(target === "operator" ? { target: "operator" as const } : {}),
      component: packageSymbol(value),
      group: attr(value, "group"), parameters: jsonObject(onlyChild(value, "parameters")) };
  });
  return {
    format: nleProjectFormat,
    id: attr(root, "id"),
    name: attr(root, "name"),
    rootComposition: attr(root, "root"),
    editRate: editRate === undefined ? defaultNleEditRate : rate(editRate, "SVML edit-rate"),
    ...(records.length === 0 ? {} : { parameterRecords: records }),
    compositions: root.children.filter((child) => child.name === "composition").map(readComposition),
  };
}

function escapeText(value: string): string {
  return value.replace(/&/gu, "&amp;").replace(/</gu, "&lt;").replace(/>/gu, "&gt;");
}

function escapeAttribute(value: string): string {
  return escapeText(value)
    .replace(/"/gu, "&quot;")
    .replace(/\t/gu, "&#9;")
    .replace(/\n/gu, "&#10;")
    .replace(/\r/gu, "&#13;");
}

function a(name: string, value: string | number | boolean | undefined): string {
  return value === undefined ? "" : ` ${name}="${escapeAttribute(String(value))}"`;
}

function exact(value: ExactTemporalValue): string {
  const result = exactTemporalRational(value);
  return `${result.numerator}/${result.denominator}`;
}

function json(value: Readonly<Record<string, unknown>>, depth: number, name = "parameters"): string {
  const indent = "  ".repeat(depth);
  return `${indent}<${name}>${escapeText(JSON.stringify(value))}</${name}>\n`;
}

function timeMapping(value: NleTimeMapping, depth: number, name: string, controlDuration?: ExactTemporalValue,
  window?: NleCompositionSourceWindow): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<${name}${a("control-duration", controlDuration === undefined ? undefined : exact(controlDuration))}`
    + `${a("window-start", window === undefined ? undefined : exact(window.start))}`
    + `${a("window-duration", window === undefined ? undefined : exact(window.duration))}`
    + `${a("window-boundaries", window?.boundaries?.map(exact).join(","))}>\n`;
  for (const piece of value.pieces) {
    if ("rate" in piece) {
      result += `${indent}  <linear${a("target-start", exact(piece.target.start))}${a("target-end", exact(piece.target.end))}`
        + `${a("source-start", exact(piece.sourceAtStart))}${a("rate", `${piece.rate.numerator}/${piece.rate.denominator}`)}`
        + `${a("wrap-start", piece.wrap === undefined ? undefined : exact(piece.wrap.start))}`
        + `${a("wrap-end", piece.wrap === undefined ? undefined : exact(piece.wrap.end))} />\n`;
    } else {
      result += `${indent}  <cubic${a("target-start", exact(piece.target.start))}${a("target-end", exact(piece.target.end))}`
        + `${a("source-start", exact(piece.sourceAtStart))}${a("source-control-1", exact(piece.sourceControl1))}`
        + `${a("source-control-2", exact(piece.sourceControl2))}${a("source-end", exact(piece.sourceAtEnd))} />\n`;
    }
  }
  return `${result}${indent}</${name}>\n`;
}

function layout(value: NlePictureAppearance["layout"], depth: number): string {
  const indent = "  ".repeat(depth);
  const {
    x, y, width, height, fit, scaleX, scaleY, contentX, contentY, anchorX, anchorY,
    rotationX, rotationY, rotationZ, perspective, backfaceVisible, mirrored,
  } = normalizeNlePictureLayout(value);
  return `${indent}<layout${a("x", x)}${a("y", y)}${a("width", width)}`
    + `${a("height", height)}${a("fit", fit)}${a("scale-x", scaleX)}${a("scale-y", scaleY)}${a("content-x", contentX)}`
    + `${a("content-y", contentY)}${a("anchor-x", anchorX)}${a("anchor-y", anchorY)}`
    + `${a("rotation-x", rotationX)}${a("rotation-y", rotationY)}${a("rotation-z", rotationZ)}`
    + `${a("perspective", perspective)}${a("backface-visible", backfaceVisible)}${a("mirrored", mirrored)} />\n`;
}

function printAnimateTrack(property: string, track: NleAnimatedTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  const type = nleAnimatedTrackType(track);
  const typeAttr = type === "number" ? undefined : type;
  const loopAttr = track.loop;
  const autoOrientAttr = "autoOrient" in track && (track as { readonly autoOrient?: boolean }).autoOrient === true ? true : undefined;
  const discrete = type === "boolean" || type === "string";
  const spatial = type === "vec2" || type === "vec3";
  let result = `${indent}<animate${a("property", property)}${a("type", typeAttr)}${a("loop", loopAttr)}${a("auto-orient", autoOrientAttr)}>\n`;
  for (const kf of track.keyframes as readonly (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[]) {
    const inTangent = spatial && "inTangent" in kf && !isNleZeroSpatialTangent(kf.inTangent)
      ? formatAnimatedValue(kf.inTangent!, type) : undefined;
    const outTangent = spatial && "outTangent" in kf && !isNleZeroSpatialTangent(kf.outTangent)
      ? formatAnimatedValue(kf.outTangent!, type) : undefined;
    if ("roving" in kf && kf.roving === true) {
      result += `${indent}  <keyframe${a("roving", true)}${a("value", formatAnimatedValue(kf.value, type))}${a("in-tangent", inTangent)}${a("out-tangent", outTangent)} />\n`;
      continue;
    }
    const anchor = kf as NleKeyframe<NleAnimatedValue>;
    const edge = anchor.edge === "end" ? "end" : undefined;
    const easing = discrete
      ? undefined
      : (anchor.easing !== undefined && anchor.easing !== "linear" ? formatNleEasing(anchor.easing) : undefined);
    result += `${indent}  <keyframe${a("edge", edge)}${a("at", exact(anchor.at))}${a("value", formatAnimatedValue(anchor.value, type))}${a("easing", easing)}${a("in-tangent", inTangent)}${a("out-tangent", outTangent)} />\n`;
  }
  return `${result}${indent}</animate>\n`;
}

function printBuiltInAnimations<Property extends string>(
  animations: Readonly<Partial<Record<Property, NleAnimatedTrack>>> | undefined,
  properties: readonly Property[],
  depth: number,
): string {
  if (animations === undefined) return "";
  let result = "";
  for (const property of properties) {
    const track = animations[property];
    if (track === undefined) continue;
    result += printAnimateTrack(property, track, depth);
  }
  return result;
}

function printOpenAnimations(animations: NleAnimationMap | undefined, depth: number): string {
  if (animations === undefined) return "";
  let result = "";
  for (const property of Object.keys(animations).sort()) {
    const track = animations[property];
    if (track === undefined) continue;
    result += printAnimateTrack(property, track, depth);
  }
  return result;
}

function reconstruction(value: NlePictureReconstruction, depth: number): string {
  const indent = "  ".repeat(depth);
  return `${indent}<reconstruction${a("package", value.using.package)}${a("symbol", value.using.symbol)}>\n`
    + json(value.parameters, depth + 1)
    + `${indent}</reconstruction>\n`;
}

function printEffectMask(value: NleEffectMask, depth: number): string {
  const indent = "  ".repeat(depth);
  if (value.kind === "path") {
    const feather = value.feather !== undefined && value.feather !== 0 ? value.feather : undefined;
    const expansion = value.expansion !== undefined && value.expansion !== 0 ? value.expansion : undefined;
    const opacity = value.opacity !== undefined && value.opacity !== 1 ? value.opacity : undefined;
    const invert = value.invert === true ? true : undefined;
    let result = `${indent}<mask kind="path"${a("feather", feather)}${a("expansion", expansion)}${a("opacity", opacity)}${a("invert", invert)}>\n`;
    for (const entry of value.paths) {
      const mode = entry.mode !== undefined && entry.mode !== "add" ? entry.mode : undefined;
      const entryOpacity = entry.opacity !== undefined && entry.opacity !== 1 ? entry.opacity : undefined;
      const entryInvert = entry.invert === true ? true : undefined;
      result += `${indent}  <path${a("id", entry.id)}${a("mode", mode)}${a("value", formatNlePathString(entry.path))}${a("opacity", entryOpacity)}${a("invert", entryInvert)} />\n`;
    }
    result += printOpenAnimations(value.animations, depth + 1);
    return `${result}${indent}</mask>\n`;
  }
  const channel = value.channel !== undefined && value.channel !== "alpha" ? value.channel : undefined;
  const feather = value.feather !== undefined && value.feather !== 0 ? value.feather : undefined;
  const opacity = value.opacity !== undefined && value.opacity !== 1 ? value.opacity : undefined;
  const invert = value.invert === true ? true : undefined;
  const fit = value.fit !== undefined && value.fit !== "fill" ? value.fit : undefined;
  const timingMode = value.timing?.mode !== undefined && value.timing.mode !== "sync" ? value.timing.mode : undefined;
  const speed = value.timing?.speed !== undefined && value.timing.speed !== 1 ? value.timing.speed : undefined;
  const animated = printOpenAnimations(value.animations, depth + 1);
  const attrs = ` kind="media"${a("path", value.asset.path)}${a("channel", channel)}${a("feather", feather)}`
    + `${a("opacity", opacity)}${a("invert", invert)}${a("fit", fit)}${a("timing-mode", timingMode)}${a("speed", speed)}`;
  if (animated.length === 0) return `${indent}<mask${attrs} />\n`;
  return `${indent}<mask${attrs}>\n${animated}${indent}</mask>\n`;
}

function printPictureProcess(value: NlePictureProcess, depth: number): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<process${a("id", value.id)}${a("package", value.operator.package)}${a("symbol", value.operator.symbol)}`
    + `${a("enabled", value.enabled)}`
    + `${a("active-start", value.activeRange === undefined ? undefined : exact(value.activeRange.start))}`
    + `${a("active-end", value.activeRange === undefined ? undefined : exact(value.activeRange.end))}>\n`
    + json(value.parameters, depth + 1);
  for (const ref of value.parameterRefs ?? []) result += `${indent}  <parameter-ref${a("ref", ref)} />\n`;
  for (const [name, asset] of Object.entries(value.assets ?? {})) {
    result += `${indent}  <asset-input${a("name", name)}${a("path", asset.path)} />\n`;
  }
  result += printOpenAnimations(value.animations, depth + 1);
  if (value.mask !== undefined) result += printEffectMask(value.mask, depth + 1);
  if (value.controlTime !== undefined) result += printProcessTime(value.controlTime, depth + 1);
  return `${result}${indent}</process>\n`;
}

function printAudioProcess(value: NleAudioItemProcess | NleAudioTrackProcess, depth: number): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<process${a("id", value.id)}${a("package", value.operator.package)}${a("symbol", value.operator.symbol)}`
    + `${a("enabled", value.enabled)}`
    + `${a("active-start", value.activeRange === undefined ? undefined : exact(value.activeRange.start))}`
    + `${a("active-end", value.activeRange === undefined ? undefined : exact(value.activeRange.end))}>\n`
    + json(value.parameters, depth + 1);
  for (const ref of value.parameterRefs ?? []) result += `${indent}  <parameter-ref${a("ref", ref)} />\n`;
  for (const [name, asset] of Object.entries(value.assets ?? {})) {
    result += `${indent}  <asset-input${a("name", name)}${a("path", asset.path)} />\n`;
  }
  result += printOpenAnimations(value.animations, depth + 1);
  if (value.controlTime !== undefined) result += printProcessTime(value.controlTime, depth + 1);
  return `${result}${indent}</process>\n`;
}

function printAudioBusProcess(value: NleAudioBusProcess, depth: number): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<process${a("id", value.id)}${a("package", value.operator.package)}${a("symbol", value.operator.symbol)}`
    + `${a("enabled", value.enabled)}`
    + `${a("active-start", value.activeRange === undefined ? undefined : exact(value.activeRange.start))}`
    + `${a("active-end", value.activeRange === undefined ? undefined : exact(value.activeRange.end))}>\n`
    + json(value.parameters, depth + 1);
  for (const ref of value.parameterRefs ?? []) result += `${indent}  <parameter-ref${a("ref", ref)} />\n`;
  for (const [name, asset] of Object.entries(value.assets ?? {})) {
    result += `${indent}  <asset-input${a("name", name)}${a("path", asset.path)} />\n`;
  }
  for (const [name, bus] of Object.entries(value.busInputs ?? {})) {
    result += `${indent}  <bus-input${a("name", name)}${a("bus", bus)} />\n`;
  }
  result += printOpenAnimations(value.animations, depth + 1);
  if (value.controlTime !== undefined) result += printProcessTime(value.controlTime, depth + 1);
  return `${result}${indent}</process>\n`;
}

function printProcessTime(value: NleProcessControlTime, depth: number): string {
  if ("pieces" in value) return timeMapping(value, depth, "control-time", value.controlDuration);
  return `${"  ".repeat(depth)}<control-time${a("edge", value.edge)}${a("duration", exact(value.duration))}`
    + `${a("control-duration", exact(value.controlDuration))} />\n`;
}

function printAudioSend(value: NleAudioSend, depth: number): string {
  const indent = "  ".repeat(depth);
  const gain = value.gain !== undefined && value.gain !== 1 ? value.gain : undefined;
  const animated = printBuiltInAnimations(value.animations, nleAudioSendAnimatedProperties, depth + 1);
  if (animated.length === 0) return `${indent}<send${a("to", value.to)}${a("gain", gain)} />\n`;
  return `${indent}<send${a("to", value.to)}${a("gain", gain)}>\n${animated}${indent}</send>\n`;
}

function printPicturePresent(value: NlePicturePresentItem, depth: number): string {
  const indent = "  ".repeat(depth);
  const opacity = value.picture.opacity !== undefined && value.picture.opacity !== 1 ? value.picture.opacity : undefined;
  const blendMode = value.picture.blendMode !== undefined && value.picture.blendMode !== "normal" ? value.picture.blendMode : undefined;
  let result = `${indent}<present${a("id", value.id)}${a("name", value.name)}${a("source", value.source)}`
    + `${a("start", exact(value.start))}${a("duration", exact(value.duration))}${a("enabled", value.enabled)}`
    + `${a("opacity", opacity)}${a("blend-mode", blendMode)}>\n`;
  if (value.source === "media" || value.source === "media-frame") {
    if (value.reconstruction === undefined) {
      result += `${indent}  <media${a("path", value.asset.path)} />\n`;
    } else {
      result += `${indent}  <media${a("path", value.asset.path)}>\n`
        + reconstruction(value.reconstruction, depth + 2)
        + `${indent}  </media>\n`;
    }
  } else if (value.source === "component") {
    result += `${indent}  <component${a("package", value.component.package)}${a("symbol", value.component.symbol)}`
      + `${a("source-width", value.sourceSize?.width)}${a("source-height", value.sourceSize?.height)}`
      + `${a("source-duration", value.sourceDuration === undefined ? undefined : exact(value.sourceDuration))}>\n`;
    result += json(value.parameters, depth + 2);
    for (const ref of value.parameterRefs ?? []) result += `${indent}    <parameter-ref${a("ref", ref)} />\n`;
    for (const [name, asset] of Object.entries(value.assets ?? {})) {
      result += `${indent}    <asset-input${a("name", name)}${a("path", asset.path)} />\n`;
    }
    result += printOpenAnimations(value.animations, depth + 2);
    result += `${indent}  </component>\n`;
  } else {
    result += `${indent}  <composition${a("ref", value.composition)} />\n`;
  }
  result += timeMapping(value.sourceTime, depth + 1, "source-time", undefined,
    value.source === "composition" ? value.sourceWindow : undefined);
  const crop = value.picture.crop;
  if (crop !== undefined) {
    result += `${indent}  <crop${a("left", crop.left)}${a("top", crop.top)}${a("right", crop.right)}${a("bottom", crop.bottom)} />\n`;
  }
  result += layout(value.picture.layout, depth + 1);
  result += printBuiltInAnimations(value.picture.animations, nlePictureAnimatedProperties, depth + 1);
  for (const proc of value.picture.processes ?? []) result += printPictureProcess(proc, depth + 1);
  return `${result}${indent}</present>\n`;
}

function printAdjust(value: NleAdjustItem, depth: number): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<adjust${a("id", value.id)}${a("name", value.name)}${a("package", value.operator.package)}`
    + `${a("symbol", value.operator.symbol)}${a("start", exact(value.start))}${a("duration", exact(value.duration))}`
    + `${a("enabled", value.enabled)}>\n`
    + json(value.parameters, depth + 1);
  for (const ref of value.parameterRefs ?? []) result += `${indent}  <parameter-ref${a("ref", ref)} />\n`;
  for (const [name, asset] of Object.entries(value.assets ?? {})) {
    result += `${indent}  <asset-input${a("name", name)}${a("path", asset.path)} />\n`;
  }
  result += printOpenAnimations(value.animations, depth + 1);
  if (value.mask !== undefined) result += printEffectMask(value.mask, depth + 1);
  if (value.controlTime !== undefined) result += printProcessTime(value.controlTime, depth + 1);
  return `${result}${indent}</adjust>\n`;
}

function printPictureTrack(value: NlePictureTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<track${a("id", value.id)}${a("name", value.name)}${a("role", value.role)}${a("enabled", value.enabled)}>\n`;
  for (const item of value.items) {
    result += item.kind === "present" ? printPicturePresent(item, depth + 1) : printAdjust(item, depth + 1);
  }
  return `${result}${indent}</track>\n`;
}

function printPictureTransition(value: NlePictureTransition, depth: number): string {
  const indent = "  ".repeat(depth);
  const enabled = value.enabled === false ? false : undefined;
  let result = `${indent}<transition${a("id", value.id)}${a("name", value.name)}${a("enabled", enabled)}${a("outgoing", value.outgoing)}${a("incoming", value.incoming)}`
    + `${a("duration", exact(value.duration))}${a("package", value.operator.package)}${a("symbol", value.operator.symbol)}>\n`
    + json(value.parameters, depth + 1);
  for (const ref of value.parameterRefs ?? []) result += `${indent}  <parameter-ref${a("ref", ref)} />\n`;
  for (const [name, asset] of Object.entries(value.assets ?? {})) {
    result += `${indent}  <asset-input${a("name", name)}${a("path", asset.path)} />\n`;
  }
  result += printOpenAnimations(value.animations, depth + 1);
  return `${result}${indent}</transition>\n`;
}

function printPictureDomain(value: NlePictureComposition, depth: number): string {
  const indent = "  ".repeat(depth);
  if (value.tracks.length === 0 && value.transitions.length === 0) {
    return `${indent}<picture${a("width", value.canvas.width)}${a("height", value.canvas.height)} />\n`;
  }
  let result = `${indent}<picture${a("width", value.canvas.width)}${a("height", value.canvas.height)}>\n`;
  for (const valueTrack of value.tracks) result += printPictureTrack(valueTrack, depth + 1);
  for (const entry of value.transitions) result += printPictureTransition(entry, depth + 1);
  return `${result}${indent}</picture>\n`;
}

function printAudioPresent(value: NleAudioItem, depth: number): string {
  const indent = "  ".repeat(depth);
  const gain = value.gain !== undefined && value.gain !== 1 ? value.gain : undefined;
  const pan = value.pan !== undefined && value.pan !== 0 ? value.pan : undefined;
  let result = `${indent}<present${a("id", value.id)}${a("name", value.name)}${a("source", value.source)}`
    + `${a("start", exact(value.start))}${a("duration", exact(value.duration))}${a("enabled", value.enabled)}`
    + `${a("gain", gain)}${a("pan", pan)}>\n`;
  if (value.source === "media") {
    result += `${indent}  <media${a("path", value.asset.path)}${a("stream", value.audioStream)} />\n`;
  } else result += `${indent}  <composition${a("ref", value.composition)} />\n`;
  result += timeMapping(value.sourceTime, depth + 1, "source-time", undefined,
    value.source === "composition" ? value.sourceWindow : undefined);
  result += printBuiltInAnimations(value.animations, nleAudioAnimatedProperties, depth + 1);
  for (const proc of value.processes ?? []) result += printAudioProcess(proc, depth + 1);
  return `${result}${indent}</present>\n`;
}

function printAudioTrack(value: NleAudioTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  const audioBus = value.audioBus !== undefined && value.audioBus !== defaultNleAudioBusId ? value.audioBus : undefined;
  const gain = value.gain !== undefined && value.gain !== 1 ? value.gain : undefined;
  const pan = value.pan !== undefined && value.pan !== 0 ? value.pan : undefined;
  let result = `${indent}<track${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}`
    + `${a("bus", audioBus)}${a("gain", gain)}${a("pan", pan)}>\n`;
  result += printBuiltInAnimations(value.animations, nleAudioAnimatedProperties, depth + 1);
  for (const send of value.sends ?? []) result += printAudioSend(send, depth + 1);
  for (const proc of value.processes ?? []) result += printAudioProcess(proc, depth + 1);
  for (const item of value.items) result += printAudioPresent(item, depth + 1);
  return `${result}${indent}</track>\n`;
}

function printAudioBus(value: NleAudioBus, depth: number): string {
  const indent = "  ".repeat(depth);
  const output = value.output !== undefined && value.output !== defaultNleAudioBusId ? value.output : undefined;
  const gain = value.gain !== undefined && value.gain !== 1 ? value.gain : undefined;
  const pan = value.pan !== undefined && value.pan !== 0 ? value.pan : undefined;
  const animated = printBuiltInAnimations(value.animations, nleAudioAnimatedProperties, depth + 1);
  const sends = value.sends ?? [];
  const processes = value.processes ?? [];
  if (animated.length === 0 && sends.length === 0 && processes.length === 0) {
    return `${indent}<bus${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}${a("gain", gain)}${a("pan", pan)}${a("to", output)} />\n`;
  }
  let result = `${indent}<bus${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}${a("gain", gain)}${a("pan", pan)}${a("to", output)}>\n`;
  result += animated;
  for (const send of sends) result += printAudioSend(send, depth + 1);
  for (const process of processes) result += printAudioBusProcess(process, depth + 1);
  return `${result}${indent}</bus>\n`;
}

function printAudioCrossfade(value: NleAudioCrossfade, depth: number): string {
  const indent = "  ".repeat(depth);
  const enabled = value.enabled === false ? false : undefined;
  const curve = value.curve !== undefined && value.curve !== "equal-power" ? value.curve : undefined;
  return `${indent}<crossfade${a("id", value.id)}${a("outgoing", value.outgoing)}${a("incoming", value.incoming)}`
    + `${a("duration", exact(value.duration))}${a("curve", curve)}${a("enabled", enabled)} />\n`;
}

function printAudioDomain(value: NleAudioComposition, depth: number): string {
  if (value.tracks.length === 0 && value.buses.length === 0 && value.crossfades.length === 0) return "";
  const indent = "  ".repeat(depth);
  let result = `${indent}<audio>\n`;
  for (const valueTrack of value.tracks) result += printAudioTrack(valueTrack, depth + 1);
  for (const bus of value.buses) result += printAudioBus(bus, depth + 1);
  for (const crossfade of value.crossfades) result += printAudioCrossfade(crossfade, depth + 1);
  return `${result}${indent}</audio>\n`;
}

function composition(value: NleComposition, depth: number): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<composition${a("id", value.id)}${a("name", value.name)}>\n`;
  result += printPictureDomain(value.picture, depth + 1);
  result += printAudioDomain(value.audio, depth + 1);
  for (const group of value.groups) {
    result += `${indent}  <group${a("id", group.id)}>\n`;
    for (const item of group.items) result += `${indent}    <member${a("item", item)} />\n`;
    result += `${indent}  </group>\n`;
  }
  return `${result}${indent}</composition>\n`;
}

export function printSvml(value: NleProject): string {
  let result = `<?xml version="1.0" encoding="UTF-8"?>\n`;
  const { numerator, denominator } = value.editRate;
  const grid = numerator === defaultNleEditRate.numerator && denominator === defaultNleEditRate.denominator
    ? "" : a("edit-rate", `${numerator}/${denominator}`);
  result += `<svml${a("id", value.id)}${a("name", value.name)}${a("root", value.rootComposition)}${grid}>\n`;
  for (const record of value.parameterRecords ?? []) {
    const target = record.target !== undefined && record.target !== "component" ? record.target : undefined;
    result += `  <parameter-record${a("id", record.id)}${a("name", record.name)}${a("target", target)}${a("package", record.component.package)}`
      + `${a("symbol", record.component.symbol)}${a("group", record.group)}>\n`;
    result += json(record.parameters, 2) + "  </parameter-record>\n";
  }
  for (const valueComposition of value.compositions) result += composition(valueComposition, 1);
  return `${result}</svml>\n`;
}
