import { NleDocumentError } from "./document-error.js";
import {
  exactTemporalRational,
  type ExactTemporalValue,
  type TemporalMapPiece,
} from "@hypit/temporal/algebra";
import {
  formatNleEasing,
  formatNlePathString,
  isNlePointProjection3dTrack,
  isNleValueChannelRefTrack,
  isNleZeroSpatialTangent,
  nleAnimatedTrackType,
  nleAnimatedValueTypes,
  nleAnimationLoops,
  nleValueComponents,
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
  type NleKeyframeAnimatedTrack,
  type NleNumberAnimatedTrack,
  type NleSpatialKeyframe,
  type NleValueComponent,
} from "./animated.js";
import {
  normalizeNleCameraTransform,
  normalizeNlePictureCropInsets,
  normalizeNlePictureFrame,
  normalizeNlePictureTransform,
  normalizeNleRigTransform,
  normalizeNleStackTransform,
} from "./picture.js";
import {
  defaultNleAudioBusId,
  defaultNleEditRate,
  DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE,
  isNlePictureSpace,
  isNlePictureStack,
  nleAdjustAnimatedProperties,
  nleAudioAnimatedProperties,
  nleAudioCrossfadeCurves,
  nleAudioSendAnimatedProperties,
  nleCameraAnimatedProperties,
  nleEffectMaskChannels,
  nlePathEffectMaskModes,
  nlePictureAnimatedProperties,
  nlePictureBlendModes,
  nlePictureMotionBlurAnchors,
  nleProjectFormat,
  nleRigAnimatedProperties,
  nleStackAnimatedProperties,
  type NleAdjustAnimations,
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
  type NleCameraAnimations,
  type NleComposition,
  type NleCompositionSourceWindow,
  type NleEffectMask,
  type NleEffectMaskChannel,
  type NlePathEffectMaskEntry,
  type NlePathEffectMaskMode,
  type NlePictureAnimations,
  type NlePictureAppearance,
  type NlePictureBlendMode,
  type NlePictureCameraItem,
  type NlePictureCameraTrack,
  type NlePictureCameraTransform,
  type NlePictureClipRect,
  type NlePictureComposition,
  type NlePictureCropInsets,
  type NlePictureFit,
  type NlePictureFrame,
  type NlePictureInput,
  type NlePictureInputs,
  type NlePictureLayer,
  type NlePictureMotionBlur,
  type NlePictureMotionBlurAnchor,
  type NlePicturePresentItem,
  type NlePictureProcess,
  type NlePictureReconstruction,
  type NlePictureRigItem,
  type NlePictureRigTrack,
  type NlePictureSignalTrack,
  type NlePictureSpace,
  type NlePictureStack,
  type NlePictureStackTransform,
  type NlePictureTrack,
  type NlePictureTransform,
  type NlePictureTransition,
  type NleProcessControlTime,
  type NleProject,
  type NleRigAnimations,
  type NleStackAnimations,
  type NleTimeMapping,
  type NleValueChannel,
} from "./types.js";

type XmlElement = {
  readonly name: string;
  readonly attributes: Readonly<Record<string, string>>;
  readonly children: readonly XmlElement[];
  readonly text: string;
};

function fail(message: string): never {
  throw new NleDocumentError(`SVML ${message}`, { code: "invalid-svml" });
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


function positiveRate(value: string, label: string): { readonly numerator: number; readonly denominator: number } {
  const parsed = rate(value, label);
  if (parsed.numerator <= 0) fail(`${label} must be a positive rational rate.`);
  return parsed;
}

function readTimeMapping(value: XmlElement, optional: readonly string[] = []): NleTimeMapping {
  attributes(value, [], [...optional, "posterize"]);
  assertChildren(value, ["linear", "cubic"]);
  const posterizeAttr = optionalAttr(value, "posterize");
  return {
    ...(posterizeAttr === undefined ? {} : { posterize: positiveRate(posterizeAttr, "time posterize") }),
    pieces: value.children.map((piece, index): TemporalMapPiece => {
    if (piece.name === "linear") {
      attributes(piece, ["target-start", "target-end", "source-start", "rate"], ["wrap-start", "wrap-end", "hold-side"]);
      assertChildren(piece, []);
      const wrapStart = optionalAttr(piece, "wrap-start");
      const wrapEnd = optionalAttr(piece, "wrap-end");
      if ((wrapStart === undefined) !== (wrapEnd === undefined)) fail(`<linear> requires both wrap attributes.`);
      const holdSideAttr = optionalAttr(piece, "hold-side");
      if (holdSideAttr !== undefined && holdSideAttr !== "before" && holdSideAttr !== "after") {
        fail(`<linear> hold-side ${holdSideAttr} is invalid.`);
      }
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
        ...(holdSideAttr === undefined ? {} : { holdSide: holdSideAttr }),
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

const cropAttrNames = ["crop-left", "crop-top", "crop-right", "crop-bottom"] as const;

function readCropInsetAttrs(value: XmlElement): NlePictureCropInsets {
  return normalizeNlePictureCropInsets({
    ...(optionalAttr(value, "crop-left") === undefined ? {} : { cropLeft: numberAttr(value, "crop-left") }),
    ...(optionalAttr(value, "crop-top") === undefined ? {} : { cropTop: numberAttr(value, "crop-top") }),
    ...(optionalAttr(value, "crop-right") === undefined ? {} : { cropRight: numberAttr(value, "crop-right") }),
    ...(optionalAttr(value, "crop-bottom") === undefined ? {} : { cropBottom: numberAttr(value, "crop-bottom") }),
  });
}

function readFrame(value: XmlElement): NlePictureFrame {
  attributes(value, ["width", "height", "fit"], ["content-x", "content-y", ...cropAttrNames]);
  assertChildren(value, []);
  return normalizeNlePictureFrame({
    width: numberAttr(value, "width"),
    height: numberAttr(value, "height"),
    fit: attr(value, "fit") as NlePictureFit,
    ...(optionalAttr(value, "content-x") === undefined ? {} : { contentX: numberAttr(value, "content-x") }),
    ...(optionalAttr(value, "content-y") === undefined ? {} : { contentY: numberAttr(value, "content-y") }),
    ...readCropInsetAttrs(value),
  });
}

function readTransform(value: XmlElement): NlePictureTransform | undefined {
  attributes(value, [], [
    "x", "y", "z", "scale-x", "scale-y", "anchor-x", "anchor-y",
    "rotation-x", "rotation-y", "rotation-z", "perspective", "backface-visible", "mirrored", "parent",
  ]);
  assertChildren(value, []);
  return normalizeNlePictureTransform({
    ...(optionalAttr(value, "x") === undefined ? {} : { x: numberAttr(value, "x") }),
    ...(optionalAttr(value, "y") === undefined ? {} : { y: numberAttr(value, "y") }),
    ...(optionalAttr(value, "z") === undefined ? {} : { z: numberAttr(value, "z") }),
    ...(optionalAttr(value, "scale-x") === undefined ? {} : { scaleX: numberAttr(value, "scale-x") }),
    ...(optionalAttr(value, "scale-y") === undefined ? {} : { scaleY: numberAttr(value, "scale-y") }),
    ...(optionalAttr(value, "anchor-x") === undefined ? {} : { anchorX: numberAttr(value, "anchor-x") }),
    ...(optionalAttr(value, "anchor-y") === undefined ? {} : { anchorY: numberAttr(value, "anchor-y") }),
    ...(optionalAttr(value, "rotation-x") === undefined ? {} : { rotationX: numberAttr(value, "rotation-x") }),
    ...(optionalAttr(value, "rotation-y") === undefined ? {} : { rotationY: numberAttr(value, "rotation-y") }),
    ...(optionalAttr(value, "rotation-z") === undefined ? {} : { rotationZ: numberAttr(value, "rotation-z") }),
    ...(optionalAttr(value, "perspective") === undefined ? {} : { perspective: numberAttr(value, "perspective") }),
    ...(optionalAttr(value, "backface-visible") === undefined ? {} : { backfaceVisible: booleanAttr(value, "backface-visible") }),
    ...(optionalAttr(value, "mirrored") === undefined ? {} : { mirrored: booleanAttr(value, "mirrored") }),
    ...(optionalAttr(value, "parent") === undefined ? {} : { parent: attr(value, "parent") }),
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

const pictureAnimateTypes: Readonly<Record<string, NleAnimatedValueType | readonly NleAnimatedValueType[]>> = {
  position: ["vec2", "vec3"],
  x: "number",
  y: "number",
  z: "number",
  size: "vec2",
  width: "number",
  height: "number",
  content: "vec2",
  contentX: "number",
  contentY: "number",
  cropLeft: "number",
  cropTop: "number",
  cropRight: "number",
  cropBottom: "number",
  anchor: "vec2",
  anchorX: "number",
  anchorY: "number",
  scale: "vec2",
  scaleX: "number",
  scaleY: "number",
  rotationX: "number",
  rotationY: "number",
  rotationZ: "number",
  perspective: "number",
  opacity: "number",
};

const rigAnimateTypes: Readonly<Record<string, NleAnimatedValueType | readonly NleAnimatedValueType[]>> = {
  position: ["vec2", "vec3"],
  x: "number",
  y: "number",
  z: "number",
  scale: ["vec2", "vec3"],
  scaleX: "number",
  scaleY: "number",
  scaleZ: "number",
  rotationX: "number",
  rotationY: "number",
  rotationZ: "number",
};

const stackAnimateTypes: Readonly<Record<string, NleAnimatedValueType | readonly NleAnimatedValueType[]>> = {
  ...rigAnimateTypes,
  perspective: "number",
  opacity: "number",
};

const cameraAnimateTypes: Readonly<Record<string, NleAnimatedValueType | readonly NleAnimatedValueType[]>> = {
  position: ["vec2", "vec3"],
  x: "number",
  y: "number",
  z: "number",
  target: ["vec2", "vec3"],
  targetX: "number",
  targetY: "number",
  targetZ: "number",
  fov: "number",
  roll: "number",
  rotationX: "number",
  rotationY: "number",
  rotationZ: "number",
};

function parseScaleOrOffsetAttr(raw: string, label: string): number | NleAnimatedVec2 | NleAnimatedVec3 {
  if (!raw.includes(",")) {
    const n = Number(raw.trim());
    if (!Number.isFinite(n)) fail(`${label} must be a finite number.`);
    return n;
  }
  const parts = raw.split(",").map(s => Number(s.trim()));
  if ((parts.length !== 2 && parts.length !== 3) || !parts.every(Number.isFinite)) {
    fail(`${label} must be a finite number or vec2/vec3 tuple.`);
  }
  return parts.length === 2 ? [parts[0]!, parts[1]!] : [parts[0]!, parts[1]!, parts[2]!];
}

function formatScaleOrOffsetAttr(value: number | readonly number[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value.join(",") : String(value);
}

function readKeyframes(
  value: XmlElement,
  type: NleAnimatedValueType,
  label: string,
): (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[] {
  const discrete = type === "boolean" || type === "string";
  const spatial = type === "vec2" || type === "vec3";
  return value.children.map((kf, index) => {
    const rawRoving = optionalAttr(kf, "roving");
    let roving = false;
    if (rawRoving !== undefined) {
      if (!spatial) fail(`<keyframe> roving is only supported on vec2 and vec3 tracks.`);
      if (rawRoving === "true") roving = true;
      else if (rawRoving !== "false") fail(`<keyframe> roving must be true or false.`);
    }
    if (roving) {
      attributes(kf, ["roving", "value"], ["in-tangent", "out-tangent"]);
      assertChildren(kf, []);
      const inRaw = optionalAttr(kf, "in-tangent");
      const outRaw = optionalAttr(kf, "out-tangent");
      const inTangent = inRaw === undefined ? undefined : parseAnimatedValue(inRaw, type, `${label} keyframe ${index} in-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
      const outTangent = outRaw === undefined ? undefined : parseAnimatedValue(outRaw, type, `${label} keyframe ${index} out-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
      return {
        roving: true as const,
        value: parseAnimatedValue(attr(kf, "value"), type, `${label} keyframe ${index} value`) as NleAnimatedVec2 | NleAnimatedVec3,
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
        if (parsed !== "hold") fail(`<keyframe> easing on ${type} track must be hold.`);
      } else if (parsed !== "linear") {
        easing = parsed;
      }
    }
    const inRaw = spatial ? optionalAttr(kf, "in-tangent") : undefined;
    const outRaw = spatial ? optionalAttr(kf, "out-tangent") : undefined;
    const inTangent = inRaw === undefined ? undefined : parseAnimatedValue(inRaw, type, `${label} keyframe ${index} in-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
    const outTangent = outRaw === undefined ? undefined : parseAnimatedValue(outRaw, type, `${label} keyframe ${index} out-tangent`) as NleAnimatedVec2 | NleAnimatedVec3;
    return {
      at: time(attr(kf, "at"), `${label} keyframe ${index} at`),
      value: parseAnimatedValue(attr(kf, "value"), type, `${label} keyframe ${index} value`),
      ...(edge === undefined || edge === "start" ? {} : { edge }),
      ...(easing === undefined ? {} : { easing }),
      ...(inTangent === undefined || isNleZeroSpatialTangent(inTangent) ? {} : { inTangent }),
      ...(outTangent === undefined || isNleZeroSpatialTangent(outTangent) ? {} : { outTangent }),
    };
  });
}

function readValueChannel(value: XmlElement): NleValueChannel {
  attributes(value, ["id"], ["name", "type", "loop"]);
  assertChildren(value, ["keyframe"]);
  const id = attr(value, "id");
  const name = optionalAttr(value, "name");
  const rawType = optionalAttr(value, "type");
  let type: NleAnimatedValueType = "number";
  if (rawType !== undefined) {
    if (!nleAnimatedValueTypes.some(entry => entry === rawType)) {
      fail(`<val> type ${rawType} is invalid.`);
    }
    type = rawType as NleAnimatedValueType;
  }
  const rawLoop = optionalAttr(value, "loop");
  let loop: NleAnimationLoop | undefined;
  if (rawLoop !== undefined && rawLoop !== "none") {
    if (!nleAnimationLoops.some(entry => entry === rawLoop)) {
      fail(`<val> loop ${rawLoop} is invalid.`);
    }
    loop = rawLoop as NleAnimationLoop;
  }
  const keyframes = readKeyframes(value, type, `val ${id}`);
  const track = {
    ...(type === "number" ? {} : { type }),
    ...(loop === undefined ? {} : { loop }),
    keyframes,
  } as NleKeyframeAnimatedTrack;
  return {
    id,
    ...(name === undefined ? {} : { name }),
    track,
  };
}

function readAnimateElement(
  value: XmlElement,
  options?: {
    readonly builtInTypes?: Readonly<Record<string, NleAnimatedValueType | readonly NleAnimatedValueType[]>>;
    readonly allowAutoOrientProperty?: string;
  },
): readonly [string, NleAnimatedTrack] {
  const property = attr(value, "property");
  if (options?.builtInTypes !== undefined && !Object.hasOwn(options.builtInTypes, property)) {
    fail(`<animate> property ${property} is invalid.`);
  }
  const ref = optionalAttr(value, "ref");
  const projectSpace = optionalAttr(value, "project-space");
  if (ref !== undefined && projectSpace !== undefined) {
    fail(`<animate property="${property}"> cannot specify both ref and project-space.`);
  }

  if (ref !== undefined) {
    attributes(value, ["property", "ref"], ["type", "component", "scale", "offset", "min", "max", "auto-orient"]);
    assertChildren(value, []);
    const rawType = optionalAttr(value, "type");
    let explicitType: NleAnimatedValueType | undefined;
    if (rawType !== undefined) {
      if (!nleAnimatedValueTypes.some(entry => entry === rawType)) {
        fail(`<animate> type ${rawType} is invalid.`);
      }
      explicitType = rawType as NleAnimatedValueType;
    }
    const rawComponent = optionalAttr(value, "component");
    let component: NleValueComponent | undefined;
    if (rawComponent !== undefined) {
      if (!nleValueComponents.some(entry => entry === rawComponent)) {
        fail(`<animate> component must be x, y, or z.`);
      }
      component = rawComponent as NleValueComponent;
      if (explicitType !== undefined && explicitType !== "number") {
        fail(`<animate property="${property}"> component requires type="number".`);
      }
      explicitType = "number";
    }
    if (explicitType !== undefined && options?.builtInTypes !== undefined) {
      const expected = options.builtInTypes[property]!;
      const allowed = Array.isArray(expected) ? expected : [expected];
      if (!allowed.includes(explicitType)) {
        fail(`<animate property="${property}"> requires type="${allowed.join('" or "')}".`);
      }
    }
    const rawAutoOrient = optionalAttr(value, "auto-orient");
    let autoOrient: true | undefined;
    if (rawAutoOrient !== undefined) {
      if (property !== options?.allowAutoOrientProperty) {
        fail(`<animate property="${property}"> does not support auto-orient.`);
      }
      if (rawAutoOrient === "true") autoOrient = true;
      else if (rawAutoOrient !== "false") fail(`<animate> auto-orient must be true or false.`);
    }
    const scaleRaw = optionalAttr(value, "scale");
    const offsetRaw = optionalAttr(value, "offset");
    const minRaw = optionalAttr(value, "min");
    const maxRaw = optionalAttr(value, "max");
    return [property, {
      ref,
      ...(rawType === undefined ? {} : { type: rawType as NleAnimatedValueType }),
      ...(component === undefined ? {} : { component }),
      ...(scaleRaw === undefined ? {} : { scale: parseScaleOrOffsetAttr(scaleRaw, `<animate property="${property}"> scale`) }),
      ...(offsetRaw === undefined ? {} : { offset: parseScaleOrOffsetAttr(offsetRaw, `<animate property="${property}"> offset`) }),
      ...(minRaw === undefined ? {} : { min: numberAttr(value, "min") }),
      ...(maxRaw === undefined ? {} : { max: numberAttr(value, "max") }),
      ...(autoOrient === undefined ? {} : { autoOrient }),
    } as NleAnimatedTrack];
  }

  if (projectSpace !== undefined) {
    attributes(value, ["property", "project-space"], [
      "project-target", "project-rig", "project-point", "type", "component", "scale", "offset", "min", "max", "auto-orient",
    ]);
    assertChildren(value, []);
    const projectTarget = optionalAttr(value, "project-target");
    const projectRig = optionalAttr(value, "project-rig");
    if ((projectTarget !== undefined) === (projectRig !== undefined)) {
      fail(`<animate property="${property}"> project-space requires exactly one of project-target or project-rig.`);
    }
    const rawPoint = optionalAttr(value, "project-point");
    const projectPoint = rawPoint === undefined
      ? undefined
      : parseAnimatedValue(rawPoint, "vec3", `<animate property="${property}"> project-point`) as NleAnimatedVec3;
    const rawComponent = optionalAttr(value, "component");
    if (rawComponent !== undefined && rawComponent !== "x" && rawComponent !== "y") {
      fail(`<animate property="${property}"> component on project-space must be x or y.`);
    }
    const component = rawComponent as "x" | "y" | undefined;
    const inferredType: "number" | "vec2" = component !== undefined ? "number" : "vec2";
    const rawType = optionalAttr(value, "type");
    if (rawType !== undefined && rawType !== inferredType) {
      fail(`<animate property="${property}"> project-space requires type="${inferredType}".`);
    }
    if (options?.builtInTypes !== undefined) {
      const expected = options.builtInTypes[property]!;
      const allowed = Array.isArray(expected) ? expected : [expected];
      if (!allowed.includes(inferredType)) {
        fail(`<animate property="${property}"> requires type="${allowed.join('" or "')}".`);
      }
    }
    const rawAutoOrient = optionalAttr(value, "auto-orient");
    let autoOrient: true | undefined;
    if (rawAutoOrient !== undefined) {
      if (property !== options?.allowAutoOrientProperty || inferredType !== "vec2") {
        fail(`<animate property="${property}"> does not support auto-orient.`);
      }
      if (rawAutoOrient === "true") autoOrient = true;
      else if (rawAutoOrient !== "false") fail(`<animate> auto-orient must be true or false.`);
    }
    const scaleRaw = optionalAttr(value, "scale");
    const offsetRaw = optionalAttr(value, "offset");
    const minRaw = optionalAttr(value, "min");
    const maxRaw = optionalAttr(value, "max");
    return [property, {
      projectSpace,
      ...(projectTarget === undefined ? {} : { projectTarget }),
      ...(projectRig === undefined ? {} : { projectRig }),
      ...(projectPoint === undefined ? {} : { projectPoint }),
      ...(component === undefined ? {} : { component }),
      ...(scaleRaw === undefined ? {} : { scale: parseScaleOrOffsetAttr(scaleRaw, `<animate property="${property}"> scale`) }),
      ...(offsetRaw === undefined ? {} : { offset: parseScaleOrOffsetAttr(offsetRaw, `<animate property="${property}"> offset`) }),
      ...(minRaw === undefined ? {} : { min: numberAttr(value, "min") }),
      ...(maxRaw === undefined ? {} : { max: numberAttr(value, "max") }),
      ...(autoOrient === undefined ? {} : { autoOrient }),
    } as NleAnimatedTrack];
  }

  attributes(value, ["property"], ["type", "loop", "auto-orient"]);
  assertChildren(value, ["keyframe"]);
  const rawType = optionalAttr(value, "type");
  let type: NleAnimatedValueType = "number";
  if (rawType !== undefined) {
    if (!nleAnimatedValueTypes.some(entry => entry === rawType)) {
      fail(`<animate> type ${rawType} is invalid.`);
    }
    type = rawType as NleAnimatedValueType;
  }
  if (options?.builtInTypes !== undefined) {
    const expected = options.builtInTypes[property]!;
    const allowed = Array.isArray(expected) ? expected : [expected];
    if (!allowed.includes(type)) {
      fail(`<animate property="${property}"> requires type="${allowed.join('" or "')}".`);
    }
  }
  const rawAutoOrient = optionalAttr(value, "auto-orient");
  let autoOrient: true | undefined;
  if (rawAutoOrient !== undefined) {
    if (property !== options?.allowAutoOrientProperty || (type !== "vec2" && type !== "vec3")) {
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
  const keyframes = readKeyframes(value, type, `animate ${property}`);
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

function readRigAnimations(value: XmlElement): NleRigAnimations | undefined {
  const elements = value.children.filter(child => child.name === "animate");
  if (elements.length === 0) return undefined;
  const entries: Record<string, NleAnimatedTrack> = {};
  for (const element of elements) {
    const [property, track] = readAnimateElement(element, {
      builtInTypes: rigAnimateTypes,
      allowAutoOrientProperty: "position",
    });
    if (entries[property] !== undefined) fail(`<${value.name}> repeats <animate property="${property}">.`);
    entries[property] = track;
  }
  return entries as NleRigAnimations;
}

function readStackAnimations(value: XmlElement, isolate: boolean): NleStackAnimations | NleRigAnimations | undefined {
  const elements = value.children.filter(child => child.name === "animate");
  if (elements.length === 0) return undefined;
  const entries: Record<string, NleAnimatedTrack> = {};
  for (const element of elements) {
    const [property, track] = readAnimateElement(element, {
      builtInTypes: isolate ? stackAnimateTypes : rigAnimateTypes,
      allowAutoOrientProperty: "position",
    });
    if (entries[property] !== undefined) fail(`<${value.name}> repeats <animate property="${property}">.`);
    entries[property] = track;
  }
  return entries as NleStackAnimations;
}

function readStackTransform(value: XmlElement): NlePictureStackTransform | undefined {
  attributes(value, [], [
    "x", "y", "z", "scale-x", "scale-y", "scale-z",
    "rotation-x", "rotation-y", "rotation-z", "anchor-x", "anchor-y", "perspective", "parent",
  ]);
  assertChildren(value, []);
  return normalizeNleStackTransform({
    ...(optionalAttr(value, "x") === undefined ? {} : { x: numberAttr(value, "x") }),
    ...(optionalAttr(value, "y") === undefined ? {} : { y: numberAttr(value, "y") }),
    ...(optionalAttr(value, "z") === undefined ? {} : { z: numberAttr(value, "z") }),
    ...(optionalAttr(value, "scale-x") === undefined ? {} : { scaleX: numberAttr(value, "scale-x") }),
    ...(optionalAttr(value, "scale-y") === undefined ? {} : { scaleY: numberAttr(value, "scale-y") }),
    ...(optionalAttr(value, "scale-z") === undefined ? {} : { scaleZ: numberAttr(value, "scale-z") }),
    ...(optionalAttr(value, "rotation-x") === undefined ? {} : { rotationX: numberAttr(value, "rotation-x") }),
    ...(optionalAttr(value, "rotation-y") === undefined ? {} : { rotationY: numberAttr(value, "rotation-y") }),
    ...(optionalAttr(value, "rotation-z") === undefined ? {} : { rotationZ: numberAttr(value, "rotation-z") }),
    ...(optionalAttr(value, "anchor-x") === undefined ? {} : { anchorX: numberAttr(value, "anchor-x") }),
    ...(optionalAttr(value, "anchor-y") === undefined ? {} : { anchorY: numberAttr(value, "anchor-y") }),
    ...(optionalAttr(value, "perspective") === undefined ? {} : { perspective: numberAttr(value, "perspective") }),
    ...(optionalAttr(value, "parent") === undefined ? {} : { parent: attr(value, "parent") }),
  });
}

function readClipRect(value: XmlElement): NlePictureClipRect {
  attributes(value, ["x", "y", "width", "height"]);
  assertChildren(value, []);
  return {
    x: numberAttr(value, "x"),
    y: numberAttr(value, "y"),
    width: numberAttr(value, "width"),
    height: numberAttr(value, "height"),
  };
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

function readPictureInputBody(value: XmlElement, extraAllowedChildren: readonly string[] = []): NlePictureInput {
  const source = attr(value, "source");
  if (source !== "signal" && source !== "media" && source !== "composition") {
    fail(`<${value.name}> source must be signal, media or composition.`);
  }
  const rawFit = optionalAttr(value, "fit");
  if (rawFit !== undefined && rawFit !== "fill" && rawFit !== "contain" && rawFit !== "cover") {
    fail(`<${value.name}> fit must be fill, contain or cover.`);
  }
  const fit = rawFit as NlePictureFit | undefined;
  const crop = readCropInsetAttrs(value);
  if (source === "signal") {
    assertChildren(value, [...extraAllowedChildren]);
    return {
      source: "signal",
      signal: attr(value, "signal"),
      ...crop,
      ...(fit === undefined ? {} : { fit }),
    };
  }
  if (optionalAttr(value, "signal") !== undefined) {
    fail(`<${value.name}> signal attribute is only valid when source="signal".`);
  }
  const sourceChild = source === "composition" ? "composition" : "media";
  assertChildren(value, [sourceChild, "source-time", ...extraAllowedChildren]);
  const sourceTimeEl = onlyChild(value, "source-time");
  const sourceTime = readTimeMapping(sourceTimeEl, source === "composition" ? ["window-start", "window-duration", "window-boundaries"] : []);
  if (source === "media") {
    const media = onlyChild(value, "media");
    attributes(media, ["path"]);
    assertChildren(media, ["reconstruction"]);
    const sampling = optionalChild(media, "reconstruction");
    return {
      source,
      asset: { path: attr(media, "path") },
      sourceTime,
      ...(sampling === undefined ? {} : { reconstruction: readReconstruction(sampling) }),
      ...crop,
      ...(fit === undefined ? {} : { fit }),
    };
  }
  const composition = onlyChild(value, "composition");
  attributes(composition, ["ref"]);
  assertChildren(composition, []);
  const sourceWindow = readSourceWindow(sourceTimeEl);
  return {
    source: "composition",
    composition: attr(composition, "ref"),
    sourceTime,
    ...(sourceWindow === undefined ? {} : { sourceWindow }),
    ...crop,
    ...(fit === undefined ? {} : { fit }),
  };
}

function readPictureInputs(value: XmlElement, ownerTag: string): NlePictureInputs | undefined {
  const entries = value.children.filter(child => child.name === "picture-input");
  if (entries.length === 0) return undefined;
  const result: Record<string, NlePictureInput> = {};
  for (const child of entries) {
    attributes(child, ["name", "source"], ["signal", "fit", ...cropAttrNames]);
    const name = attr(child, "name");
    if (Object.hasOwn(result, name)) fail(`${ownerTag} repeats picture-input ${name}.`);
    result[name] = readPictureInputBody(child);
  }
  return result;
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
  if (kind === "picture") {
    attributes(value, ["kind", "source"], ["signal", "fit", ...cropAttrNames, "channel", "feather", "opacity", "invert"]);
    const input = readPictureInputBody(value, ["animate"]);
    const rawChannel = optionalAttr(value, "channel");
    if (rawChannel !== undefined && !nleEffectMaskChannels.includes(rawChannel as NleEffectMaskChannel)) {
      fail(`<mask> channel must be alpha or luma.`);
    }
    const feather = optionalAttr(value, "feather") === undefined ? undefined : numberAttr(value, "feather");
    const opacity = optionalAttr(value, "opacity") === undefined ? undefined : numberAttr(value, "opacity");
    const invert = optionalAttr(value, "invert") === undefined ? undefined : booleanAttr(value, "invert");
    const animations = readOpenAnimations(value);
    return {
      kind: "picture",
      input,
      ...(rawChannel === undefined || rawChannel === "alpha" ? {} : { channel: rawChannel as NleEffectMaskChannel }),
      ...(feather === undefined || feather === 0 ? {} : { feather }),
      ...(opacity === undefined || opacity === 1 ? {} : { opacity }),
      ...(invert === true ? { invert: true } : {}),
      ...(animations === undefined ? {} : { animations }),
    };
  }
  return fail(`<mask> kind must be path or picture.`);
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
  assertChildren(value, ["parameters", "parameter-ref", "asset-input", "picture-input", "animate", "mask", "control-time"]);
  const pictureInputs = readPictureInputs(value, "<process>");
  const mask = optionalChild(value, "mask");
  return {
    ...readProcessCore(value),
    ...(pictureInputs === undefined ? {} : { pictureInputs }),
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
    attributes(value, ["edge", "duration", "control-duration"], ["posterize"]);
    assertChildren(value, []);
    if (edge !== "start" && edge !== "end") fail("<control-time> edge must be start or end.");
    const posterizeAttr = optionalAttr(value, "posterize");
    return {
      edge,
      duration: time(attr(value, "duration"), "Control placement duration"),
      controlDuration: time(attr(value, "control-duration"), "Control duration"),
      ...(posterizeAttr === undefined ? {} : { posterize: positiveRate(posterizeAttr, "Control time posterize") }),
    };
  }
  const mapping = readTimeMapping(value, ["control-duration"]);
  const duration = optionalAttr(value, "control-duration");
  return duration === undefined ? mapping : { ...mapping, controlDuration: time(duration, "Control duration") };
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

function readMotionBlur(value: XmlElement): NlePictureMotionBlur {
  attributes(value, [], ["shutter-angle", "anchor"]);
  assertChildren(value, []);
  const angleAttr = optionalAttr(value, "shutter-angle");
  const anchorAttr = optionalAttr(value, "anchor");
  const shutterAngle = angleAttr === undefined ? undefined : numberAttr(value, "shutter-angle");
  if (anchorAttr !== undefined && !nlePictureMotionBlurAnchors.includes(anchorAttr as NlePictureMotionBlurAnchor)) {
    fail(`<motion-blur> anchor ${anchorAttr} is invalid.`);
  }
  return {
    ...(shutterAngle === undefined || shutterAngle === DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE ? {} : { shutterAngle }),
    ...(anchorAttr === undefined || anchorAttr === "centered" ? {} : { anchor: anchorAttr as NlePictureMotionBlurAnchor }),
  };
}

function readPictureAppearance(value: XmlElement): NlePictureAppearance {
  const transformEl = optionalChild(value, "transform");
  const transform = transformEl === undefined ? undefined : readTransform(transformEl);
  const motionBlur = optionalChild(value, "motion-blur");
  const opacity = optionalAttr(value, "opacity");
  const blendMode = optionalAttr(value, "blend-mode");
  if (blendMode !== undefined && !nlePictureBlendModes.includes(blendMode as NlePictureBlendMode)) {
    fail(`<${value.name}> blend-mode ${blendMode} is invalid.`);
  }
  const animations = readPictureAnimations(value);
  const processes = value.children.filter(child => child.name === "process").map(readPictureProcess);
  return {
    frame: readFrame(onlyChild(value, "frame")),
    ...(transform === undefined ? {} : { transform }),
    ...(motionBlur === undefined ? {} : { motionBlur: readMotionBlur(motionBlur) }),
    ...(opacity === undefined ? {} : { opacity: numberAttr(value, "opacity") }),
    ...(blendMode === undefined ? {} : { blendMode: blendMode as NlePictureBlendMode }),
    ...(animations === undefined ? {} : { animations }),
    ...(processes.length === 0 ? {} : { processes }),
  };
}

function readPicturePresent(value: XmlElement): NlePicturePresentItem {
  attributes(value, ["id", "source", "start", "duration", "enabled"], ["name", "opacity", "blend-mode"]);
  const source = attr(value, "source");
  if (source !== "media" && source !== "component" && source !== "composition") {
    fail(`<present> source ${source} is invalid.`);
  }
  assertChildren(value, [source, "source-time", "frame", "transform", "motion-blur", "animate", "process"]);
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
  if (source === "media") {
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
    assertChildren(component, ["parameters", "parameter-ref", "asset-input", "picture-input", "animate"]);
    const sourceWidth = optionalAttr(component, "source-width");
    const sourceHeight = optionalAttr(component, "source-height");
    if ((sourceWidth === undefined) !== (sourceHeight === undefined)) {
      fail(`<component> requires both source-width and source-height.`);
    }
    const sourceDuration = optionalAttr(component, "source-duration");
    const assets = readAssetInputs(component, "<component>");
    const pictureInputs = readPictureInputs(component, "<component>");
    const refs = readParameterRefs(component);
    const animations = readOpenAnimations(component);
    return {
      ...base,
      source,
      component: packageSymbol(component),
      parameters: jsonObject(onlyChild(component, "parameters")),
      ...(refs === undefined ? {} : { parameterRefs: refs }),
      ...(assets === undefined ? {} : { assets }),
      ...(pictureInputs === undefined ? {} : { pictureInputs }),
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
  attributes(value, ["id", "start", "duration", "enabled"], ["name", "opacity", "blend-mode"]);
  assertChildren(value, ["animate", "mask", "process"]);
  const opacity = optionalAttr(value, "opacity") === undefined ? undefined : numberAttr(value, "opacity");
  const blendModeAttr = optionalAttr(value, "blend-mode");
  if (blendModeAttr !== undefined && !nlePictureBlendModes.includes(blendModeAttr as NlePictureBlendMode)) {
    fail(`<adjust> blend-mode ${blendModeAttr} is invalid.`);
  }
  const mask = optionalChild(value, "mask");
  const animations = readBuiltInAnimations(value, nleAdjustAnimatedProperties) as NleAdjustAnimations | undefined;
  const processes = value.children.filter(child => child.name === "process").map(readPictureProcess);
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    kind: "adjust",
    start: time(attr(value, "start"), `Adjust ${attr(value, "id")} start`),
    duration: time(attr(value, "duration"), `Adjust ${attr(value, "id")} duration`),
    enabled: booleanAttr(value, "enabled"),
    processes,
    ...(opacity === undefined ? {} : { opacity }),
    ...(blendModeAttr === undefined ? {} : { blendMode: blendModeAttr as NlePictureBlendMode }),
    ...(animations === undefined ? {} : { animations }),
    ...(mask === undefined ? {} : { mask: readEffectMask(mask) }),
  };
}

function readPictureRigItem(value: XmlElement): NlePictureRigItem {
  attributes(value, ["id", "start", "duration", "enabled", "x", "y"], [
    "name", "z", "scale-x", "scale-y", "scale-z",
    "rotation-x", "rotation-y", "rotation-z", "anchor-x", "anchor-y", "parent",
  ]);
  assertChildren(value, ["animate"]);
  const animations = readRigAnimations(value);
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    kind: "rig",
    start: time(attr(value, "start"), `Rig xform ${attr(value, "id")} start`),
    duration: time(attr(value, "duration"), `Rig xform ${attr(value, "id")} duration`),
    enabled: booleanAttr(value, "enabled"),
    transform: normalizeNleRigTransform({
      x: numberAttr(value, "x"),
      y: numberAttr(value, "y"),
      ...(optionalAttr(value, "z") === undefined ? {} : { z: numberAttr(value, "z") }),
      ...(optionalAttr(value, "scale-x") === undefined ? {} : { scaleX: numberAttr(value, "scale-x") }),
      ...(optionalAttr(value, "scale-y") === undefined ? {} : { scaleY: numberAttr(value, "scale-y") }),
      ...(optionalAttr(value, "scale-z") === undefined ? {} : { scaleZ: numberAttr(value, "scale-z") }),
      ...(optionalAttr(value, "rotation-x") === undefined ? {} : { rotationX: numberAttr(value, "rotation-x") }),
      ...(optionalAttr(value, "rotation-y") === undefined ? {} : { rotationY: numberAttr(value, "rotation-y") }),
      ...(optionalAttr(value, "rotation-z") === undefined ? {} : { rotationZ: numberAttr(value, "rotation-z") }),
      ...(optionalAttr(value, "anchor-x") === undefined ? {} : { anchorX: numberAttr(value, "anchor-x") }),
      ...(optionalAttr(value, "anchor-y") === undefined ? {} : { anchorY: numberAttr(value, "anchor-y") }),
      ...(optionalAttr(value, "parent") === undefined ? {} : { parent: attr(value, "parent") }),
    }),
    ...(animations === undefined ? {} : { animations }),
  };
}

function readPictureRigTrack(value: XmlElement): NlePictureRigTrack {
  attributes(value, ["id", "enabled"], ["name"]);
  assertChildren(value, ["xform"]);
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    enabled: booleanAttr(value, "enabled"),
    items: value.children.map(readPictureRigItem),
  };
}

function readPictureSignalTrack(value: XmlElement): NlePictureSignalTrack {
  attributes(value, ["id", "enabled"], ["name"]);
  assertChildren(value, ["present"]);
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    enabled: booleanAttr(value, "enabled"),
    items: value.children.map(readPicturePresent),
  };
}

function readPictureTrack(value: XmlElement): NlePictureTrack {
  attributes(value, ["id", "enabled"], ["name"]);
  assertChildren(value, ["present", "adjust"]);
  return {
    kind: "picture",
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    enabled: booleanAttr(value, "enabled"),
    items: value.children.map(child => child.name === "present" ? readPicturePresent(child) : readAdjust(child)),
  };
}

function readPictureTransition(value: XmlElement): NlePictureTransition {
  attributes(value, ["id", "outgoing", "incoming", "duration", "package", "symbol"], ["name", "enabled"]);
  assertChildren(value, ["parameters", "parameter-ref", "asset-input", "picture-input", "animate"]);
  const name = optionalAttr(value, "name");
  const enabled = optionalAttr(value, "enabled");
  const parameterRefs = readParameterRefs(value);
  const assets = readAssetInputs(value, "<transition>");
  const pictureInputs = readPictureInputs(value, "<transition>");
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
    ...(pictureInputs === undefined ? {} : { pictureInputs }),
    ...(animations === undefined ? {} : { animations }),
  };
}

function readPictureStack(value: XmlElement): NlePictureStack {
  const isolate = booleanAttr(value, "isolate");
  if (!isolate) {
    attributes(value, ["id", "enabled", "isolate"], ["name"]);
    assertChildren(value, ["transform", "animate", "track", "stack", "space"]);
    const stackTransformEl = optionalChild(value, "transform");
    const stackTransform = stackTransformEl === undefined ? undefined : readStackTransform(stackTransformEl);
    const animations = readStackAnimations(value, false) as NleRigAnimations | undefined;
    const tracks = value.children
      .filter(child => child.name === "track" || child.name === "stack" || child.name === "space")
      .map(readPictureLayer);
    return {
      kind: "stack",
      id: attr(value, "id"),
      ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
      enabled: booleanAttr(value, "enabled"),
      isolate: false,
      ...(stackTransform === undefined ? {} : { transform: stackTransform }),
      ...(animations === undefined ? {} : { animations }),
      tracks,
    };
  }
  attributes(value, ["id", "enabled", "isolate"], ["name", "opacity", "blend-mode"]);
  assertChildren(value, ["transform", "clip", "motion-blur", "animate", "mask", "process", "track", "stack", "space"]);
  const stackTransformEl = optionalChild(value, "transform");
  const stackTransform = stackTransformEl === undefined ? undefined : readStackTransform(stackTransformEl);
  const clip = optionalChild(value, "clip");
  const motionBlur = optionalChild(value, "motion-blur");
  const opacity = optionalAttr(value, "opacity") === undefined ? undefined : numberAttr(value, "opacity");
  const blendModeAttr = optionalAttr(value, "blend-mode");
  if (blendModeAttr !== undefined && !nlePictureBlendModes.includes(blendModeAttr as NlePictureBlendMode)) {
    fail(`<stack> blend-mode ${blendModeAttr} is invalid.`);
  }
  const animations = readStackAnimations(value, true) as NleStackAnimations | undefined;
  const mask = optionalChild(value, "mask");
  const processes = value.children.filter(child => child.name === "process").map(readPictureProcess);
  const tracks = value.children
    .filter(child => child.name === "track" || child.name === "stack" || child.name === "space")
    .map(readPictureLayer);
  return {
    kind: "stack",
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    enabled: booleanAttr(value, "enabled"),
    isolate: true,
    ...(stackTransform === undefined ? {} : { transform: stackTransform }),
    ...(clip === undefined ? {} : { clip: readClipRect(clip) }),
    ...(motionBlur === undefined ? {} : { motionBlur: readMotionBlur(motionBlur) }),
    ...(opacity === undefined ? {} : { opacity }),
    ...(blendModeAttr === undefined ? {} : { blendMode: blendModeAttr as NlePictureBlendMode }),
    ...(animations === undefined ? {} : { animations }),
    ...(processes.length === 0 ? {} : { processes }),
    ...(mask === undefined ? {} : { mask: readEffectMask(mask) }),
    tracks,
  };
}

function readCameraAnimations(value: XmlElement): NleCameraAnimations | undefined {
  const elements = value.children.filter(child => child.name === "animate");
  if (elements.length === 0) return undefined;
  const entries: Record<string, NleAnimatedTrack> = {};
  for (const element of elements) {
    const [property, track] = readAnimateElement(element, { builtInTypes: cameraAnimateTypes });
    if (entries[property] !== undefined) fail(`<${value.name}> repeats <animate property="${property}">.`);
    entries[property] = track;
  }
  return entries as NleCameraAnimations;
}

function readPictureCameraItem(value: XmlElement): NlePictureCameraItem {
  attributes(
    value,
    ["id", "start", "duration", "enabled", "x", "y", "z"],
    ["name", "target-x", "target-y", "target-z", "fov", "near", "far", "roll", "rotation-x", "rotation-y", "rotation-z", "parent"],
  );
  assertChildren(value, ["animate"]);
  const animations = readCameraAnimations(value);
  const camera: NlePictureCameraTransform = normalizeNleCameraTransform({
    x: numberAttr(value, "x"),
    y: numberAttr(value, "y"),
    z: numberAttr(value, "z"),
    ...(optionalAttr(value, "target-x") === undefined ? {} : { targetX: numberAttr(value, "target-x") }),
    ...(optionalAttr(value, "target-y") === undefined ? {} : { targetY: numberAttr(value, "target-y") }),
    ...(optionalAttr(value, "target-z") === undefined ? {} : { targetZ: numberAttr(value, "target-z") }),
    ...(optionalAttr(value, "fov") === undefined ? {} : { fov: numberAttr(value, "fov") }),
    ...(optionalAttr(value, "near") === undefined ? {} : { near: numberAttr(value, "near") }),
    ...(optionalAttr(value, "far") === undefined ? {} : { far: numberAttr(value, "far") }),
    ...(optionalAttr(value, "roll") === undefined ? {} : { roll: numberAttr(value, "roll") }),
    ...(optionalAttr(value, "rotation-x") === undefined ? {} : { rotationX: numberAttr(value, "rotation-x") }),
    ...(optionalAttr(value, "rotation-y") === undefined ? {} : { rotationY: numberAttr(value, "rotation-y") }),
    ...(optionalAttr(value, "rotation-z") === undefined ? {} : { rotationZ: numberAttr(value, "rotation-z") }),
    ...(optionalAttr(value, "parent") === undefined ? {} : { parent: attr(value, "parent") }),
  });
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    kind: "camera",
    start: time(attr(value, "start"), `Camera shot ${attr(value, "id")} start`),
    duration: time(attr(value, "duration"), `Camera shot ${attr(value, "id")} duration`),
    enabled: booleanAttr(value, "enabled"),
    camera,
    ...(animations === undefined ? {} : { animations }),
  };
}

function readPictureCameraTrack(value: XmlElement): NlePictureCameraTrack {
  attributes(value, ["id", "enabled"], ["name"]);
  assertChildren(value, ["shot"]);
  return {
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    enabled: booleanAttr(value, "enabled"),
    items: value.children.map(readPictureCameraItem),
  };
}

function readPictureSpace(value: XmlElement): NlePictureSpace {
  attributes(value, ["id", "enabled"], ["name", "opacity", "blend-mode"]);
  assertChildren(value, ["camera", "motion-blur", "animate", "mask", "track"]);
  const cameraEl = optionalChild(value, "camera");
  const motionBlur = optionalChild(value, "motion-blur");
  const opacity = optionalAttr(value, "opacity") === undefined ? undefined : numberAttr(value, "opacity");
  const blendModeAttr = optionalAttr(value, "blend-mode");
  if (blendModeAttr !== undefined && !nlePictureBlendModes.includes(blendModeAttr as NlePictureBlendMode)) {
    fail(`<space> blend-mode ${blendModeAttr} is invalid.`);
  }
  const animations = readBuiltInAnimations(value, nleAdjustAnimatedProperties) as NleAdjustAnimations | undefined;
  const mask = optionalChild(value, "mask");
  const tracks = value.children.filter(child => child.name === "track").map(readPictureTrack);
  return {
    kind: "space",
    id: attr(value, "id"),
    ...(optionalAttr(value, "name") === undefined ? {} : { name: attr(value, "name") }),
    enabled: booleanAttr(value, "enabled"),
    ...(cameraEl === undefined ? {} : { camera: readPictureCameraTrack(cameraEl) }),
    ...(motionBlur === undefined ? {} : { motionBlur: readMotionBlur(motionBlur) }),
    ...(opacity === undefined ? {} : { opacity }),
    ...(blendModeAttr === undefined ? {} : { blendMode: blendModeAttr as NlePictureBlendMode }),
    ...(animations === undefined ? {} : { animations }),
    ...(mask === undefined ? {} : { mask: readEffectMask(mask) }),
    tracks,
  };
}

function readPictureLayer(value: XmlElement): NlePictureLayer {
  if (value.name === "stack") return readPictureStack(value);
  if (value.name === "space") return readPictureSpace(value);
  return readPictureTrack(value);
}

function readPictureDomain(value: XmlElement): NlePictureComposition {
  attributes(value, ["width", "height"], ["color-space", "display-transform"]);
  assertChildren(value, ["rig", "signal", "track", "stack", "space", "transition"]);
  const colorSpaceAttr = optionalAttr(value, "color-space");
  if (colorSpaceAttr !== undefined && colorSpaceAttr !== "srgb" && colorSpaceAttr !== "linear-srgb") {
    fail(`<picture> color-space must be srgb or linear-srgb.`);
  }
  const displayTransformAttr = optionalAttr(value, "display-transform");
  if (
    displayTransformAttr !== undefined
    && displayTransformAttr !== "standard"
    && displayTransformAttr !== "filmic"
    && displayTransformAttr !== "agx"
  ) {
    fail(`<picture> display-transform must be standard, filmic, or agx.`);
  }
  const rigs = value.children.filter(child => child.name === "rig").map(readPictureRigTrack);
  const signals = value.children.filter(child => child.name === "signal").map(readPictureSignalTrack);
  const layers = value.children.filter(child => child.name === "track" || child.name === "stack" || child.name === "space").map(readPictureLayer);
  return {
    canvas: { width: numberAttr(value, "width"), height: numberAttr(value, "height") },
    ...(colorSpaceAttr === undefined || colorSpaceAttr === "srgb" ? {} : { colorSpace: colorSpaceAttr }),
    ...(displayTransformAttr === undefined || displayTransformAttr === "standard" ? {} : { displayTransform: displayTransformAttr }),
    tracks: layers,
    ...(signals.length === 0 ? {} : { signals }),
    ...(rigs.length === 0 ? {} : { rigs }),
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
    kind: "audio",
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
  assertChildren(value, ["val", "picture", "audio", "group"]);
  const values = value.children.filter(child => child.name === "val").map(readValueChannel);
  const audioEl = optionalChild(value, "audio");
  return {
    id: attr(value, "id"),
    name: attr(value, "name"),
    ...(values.length === 0 ? {} : { values }),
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
    assertChildren(value, ["parameters", "asset-input"]);
    const target = optionalAttr(value, "target");
    if (target !== undefined && target !== "component" && target !== "operator") {
      fail(`<parameter-record> target must be component or operator.`);
    }
    const id = attr(value, "id");
    const params = optionalChild(value, "parameters");
    const assets = readAssetInputs(value, `SVML parameter-record ${id}`);
    return {
      id,
      name: attr(value, "name"),
      ...(target === "operator" ? { target: "operator" as const } : {}),
      component: packageSymbol(value),
      group: attr(value, "group"),
      parameters: params === undefined ? {} : jsonObject(params),
      ...(assets === undefined ? {} : { assets }),
    };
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
    + `${a("posterize", value.posterize === undefined ? undefined : `${value.posterize.numerator}/${value.posterize.denominator}`)}`
    + `${a("window-start", window === undefined ? undefined : exact(window.start))}`
    + `${a("window-duration", window === undefined ? undefined : exact(window.duration))}`
    + `${a("window-boundaries", window?.boundaries?.map(exact).join(","))}>\n`;
  for (const piece of value.pieces) {
    if ("rate" in piece) {
      result += `${indent}  <linear${a("target-start", exact(piece.target.start))}${a("target-end", exact(piece.target.end))}`
        + `${a("source-start", exact(piece.sourceAtStart))}${a("rate", `${piece.rate.numerator}/${piece.rate.denominator}`)}`
        + `${a("wrap-start", piece.wrap === undefined ? undefined : exact(piece.wrap.start))}`
        + `${a("wrap-end", piece.wrap === undefined ? undefined : exact(piece.wrap.end))}`
        + `${a("hold-side", piece.holdSide)} />\n`;
    } else {
      result += `${indent}  <cubic${a("target-start", exact(piece.target.start))}${a("target-end", exact(piece.target.end))}`
        + `${a("source-start", exact(piece.sourceAtStart))}${a("source-control-1", exact(piece.sourceControl1))}`
        + `${a("source-control-2", exact(piece.sourceControl2))}${a("source-end", exact(piece.sourceAtEnd))} />\n`;
    }
  }
  return `${result}${indent}</${name}>\n`;
}

function printCropInsetAttrs(value: NlePictureCropInsets): string {
  const { cropLeft, cropTop, cropRight, cropBottom } = normalizeNlePictureCropInsets(value);
  return `${a("crop-left", cropLeft)}${a("crop-top", cropTop)}${a("crop-right", cropRight)}${a("crop-bottom", cropBottom)}`;
}

function printFrame(value: NlePictureFrame, depth: number): string {
  const indent = "  ".repeat(depth);
  const { width, height, fit, contentX, contentY, cropLeft, cropTop, cropRight, cropBottom } = normalizeNlePictureFrame(value);
  return `${indent}<frame${a("width", width)}${a("height", height)}${a("fit", fit)}`
    + `${a("content-x", contentX)}${a("content-y", contentY)}`
    + `${a("crop-left", cropLeft)}${a("crop-top", cropTop)}${a("crop-right", cropRight)}${a("crop-bottom", cropBottom)} />\n`;
}

function printTransform(value: NlePictureTransform | undefined, depth: number): string {
  const normalized = normalizeNlePictureTransform(value);
  if (normalized === undefined) return "";
  const indent = "  ".repeat(depth);
  const {
    x, y, z, scaleX, scaleY, anchorX, anchorY,
    rotationX, rotationY, rotationZ, perspective, backfaceVisible, mirrored, parent,
  } = normalized;
  return `${indent}<transform${a("x", x)}${a("y", y)}${a("z", z)}`
    + `${a("scale-x", scaleX)}${a("scale-y", scaleY)}${a("anchor-x", anchorX)}${a("anchor-y", anchorY)}`
    + `${a("rotation-x", rotationX)}${a("rotation-y", rotationY)}${a("rotation-z", rotationZ)}`
    + `${a("perspective", perspective)}${a("backface-visible", backfaceVisible)}${a("mirrored", mirrored)}${a("parent", parent)} />\n`;
}

function printKeyframes(
  keyframes: readonly (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[],
  type: NleAnimatedValueType,
  indent: string,
): string {
  const discrete = type === "boolean" || type === "string";
  const spatial = type === "vec2" || type === "vec3";
  let result = "";
  for (const kf of keyframes) {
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
  return result;
}

function printValueChannel(value: NleValueChannel, depth: number): string {
  const indent = "  ".repeat(depth);
  const type = nleAnimatedTrackType(value.track);
  const typeAttr = type === "number" ? undefined : type;
  const loopAttr = value.track.loop;
  let result = `${indent}<val${a("id", value.id)}${a("name", value.name)}${a("type", typeAttr)}${a("loop", loopAttr)}>\n`;
  result += printKeyframes(
    value.track.keyframes as readonly (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[],
    type,
    indent,
  );
  return `${result}${indent}</val>\n`;
}

function printAnimateTrack(property: string, track: NleAnimatedTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  const autoOrientAttr = "autoOrient" in track && (track as { readonly autoOrient?: boolean }).autoOrient === true ? true : undefined;
  if (isNleValueChannelRefTrack(track)) {
    const typeAttr = track.type !== undefined && track.type !== "number" ? track.type : undefined;
    return `${indent}<animate${a("property", property)}${a("type", typeAttr)}${a("ref", track.ref)}`
      + `${a("component", track.component)}${a("scale", formatScaleOrOffsetAttr(track.scale))}`
      + `${a("offset", formatScaleOrOffsetAttr(track.offset))}${a("min", track.min)}${a("max", track.max)}${a("auto-orient", autoOrientAttr)} />\n`;
  }
  if (isNlePointProjection3dTrack(track)) {
    const pointAttr = track.projectPoint !== undefined ? formatAnimatedValue(track.projectPoint, "vec3") : undefined;
    return `${indent}<animate${a("property", property)}${a("project-space", track.projectSpace)}`
      + `${a("project-target", track.projectTarget)}${a("project-rig", track.projectRig)}`
      + `${a("project-point", pointAttr)}${a("component", track.component)}`
      + `${a("scale", formatScaleOrOffsetAttr(track.scale))}${a("offset", formatScaleOrOffsetAttr(track.offset))}`
      + `${a("min", track.min)}${a("max", track.max)}${a("auto-orient", autoOrientAttr)} />\n`;
  }
  const type = nleAnimatedTrackType(track);
  const typeAttr = type === "number" ? undefined : type;
  const loopAttr = track.loop;
  let result = `${indent}<animate${a("property", property)}${a("type", typeAttr)}${a("loop", loopAttr)}${a("auto-orient", autoOrientAttr)}>\n`;
  result += printKeyframes(
    track.keyframes as readonly (NleKeyframe<NleAnimatedValue> | NleSpatialKeyframe<NleAnimatedVec2 | NleAnimatedVec3>)[],
    type,
    indent,
  );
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

function printPictureInputChildren(input: NlePictureInput, depth: number): string {
  const indent = "  ".repeat(depth);
  let body = "";
  if (input.source === "media") {
    if (input.reconstruction === undefined) {
      body += `${indent}<media${a("path", input.asset.path)} />\n`;
    } else {
      body += `${indent}<media${a("path", input.asset.path)}>\n`
        + reconstruction(input.reconstruction, depth + 1)
        + `${indent}</media>\n`;
    }
    body += timeMapping(input.sourceTime, depth, "source-time");
  } else if (input.source === "composition") {
    body += `${indent}<composition${a("ref", input.composition)} />\n`;
    body += timeMapping(input.sourceTime, depth, "source-time", undefined, input.sourceWindow);
  }
  return body;
}

function printPictureInputs(inputs: NlePictureInputs | undefined, depth: number): string {
  if (inputs === undefined) return "";
  const indent = "  ".repeat(depth);
  let result = "";
  for (const [name, input] of Object.entries(inputs)) {
    const attrs = `${a("name", name)}${a("source", input.source)}${a("signal", input.source === "signal" ? input.signal : undefined)}`
      + `${a("fit", input.fit)}${printCropInsetAttrs(input)}`;
    const body = printPictureInputChildren(input, depth + 1);
    if (body.length === 0) result += `${indent}<picture-input${attrs} />\n`;
    else result += `${indent}<picture-input${attrs}>\n${body}${indent}</picture-input>\n`;
  }
  return result;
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
  const input = value.input;
  const channel = value.channel !== undefined && value.channel !== "alpha" ? value.channel : undefined;
  const feather = value.feather !== undefined && value.feather !== 0 ? value.feather : undefined;
  const opacity = value.opacity !== undefined && value.opacity !== 1 ? value.opacity : undefined;
  const invert = value.invert === true ? true : undefined;
  const fit = input.fit !== undefined && input.fit !== "fill" ? input.fit : undefined;
  const body = printPictureInputChildren(input, depth + 1) + printOpenAnimations(value.animations, depth + 1);
  const attrs = ` kind="picture"${a("source", input.source)}${a("signal", input.source === "signal" ? input.signal : undefined)}`
    + `${a("channel", channel)}${a("feather", feather)}${a("opacity", opacity)}${a("invert", invert)}${a("fit", fit)}${printCropInsetAttrs(input)}`;
  if (body.length === 0) return `${indent}<mask${attrs} />\n`;
  return `${indent}<mask${attrs}>\n${body}${indent}</mask>\n`;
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
  result += printPictureInputs(value.pictureInputs, depth + 1);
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
    + `${a("control-duration", exact(value.controlDuration))}`
    + `${a("posterize", value.posterize === undefined ? undefined : `${value.posterize.numerator}/${value.posterize.denominator}`)} />\n`;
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
  if (value.source === "media") {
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
    result += printPictureInputs(value.pictureInputs, depth + 2);
    result += printOpenAnimations(value.animations, depth + 2);
    result += `${indent}  </component>\n`;
  } else {
    result += `${indent}  <composition${a("ref", value.composition)} />\n`;
  }
  result += timeMapping(value.sourceTime, depth + 1, "source-time", undefined,
    value.source === "composition" ? value.sourceWindow : undefined);
  result += printFrame(value.picture.frame, depth + 1);
  result += printTransform(value.picture.transform, depth + 1);
  const motionBlur = value.picture.motionBlur;
  if (motionBlur !== undefined) {
    const shutterAngle = motionBlur.shutterAngle !== undefined && motionBlur.shutterAngle !== DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE
      ? motionBlur.shutterAngle
      : undefined;
    const anchor = motionBlur.anchor !== undefined && motionBlur.anchor !== "centered"
      ? motionBlur.anchor
      : undefined;
    result += `${indent}  <motion-blur${a("shutter-angle", shutterAngle)}${a("anchor", anchor)} />\n`;
  }
  result += printBuiltInAnimations(value.picture.animations, nlePictureAnimatedProperties, depth + 1);
  for (const proc of value.picture.processes ?? []) result += printPictureProcess(proc, depth + 1);
  return `${result}${indent}</present>\n`;
}

function printAdjust(value: NleAdjustItem, depth: number): string {
  const indent = "  ".repeat(depth);
  const attrs = `${a("id", value.id)}${a("name", value.name)}${a("start", exact(value.start))}${a("duration", exact(value.duration))}`
    + `${a("enabled", value.enabled)}${a("opacity", value.opacity === 1 ? undefined : value.opacity)}`
    + `${a("blend-mode", value.blendMode === "normal" ? undefined : value.blendMode)}`;
  const body = printBuiltInAnimations(value.animations, nleAdjustAnimatedProperties, depth + 1)
    + (value.mask !== undefined ? printEffectMask(value.mask, depth + 1) : "")
    + value.processes.map(proc => printPictureProcess(proc, depth + 1)).join("");
  if (body.length === 0) return `${indent}<adjust${attrs} />\n`;
  return `${indent}<adjust${attrs}>\n${body}${indent}</adjust>\n`;
}

function printPictureRigItem(value: NlePictureRigItem, depth: number): string {
  const indent = "  ".repeat(depth);
  const {
    x, y, z, scaleX, scaleY, scaleZ, rotationX, rotationY, rotationZ, anchorX, anchorY, parent,
  } = normalizeNleRigTransform(value.transform);
  const attrs = `${a("id", value.id)}${a("name", value.name)}${a("start", exact(value.start))}${a("duration", exact(value.duration))}`
    + `${a("enabled", value.enabled)}${a("x", x)}${a("y", y)}${a("z", z)}`
    + `${a("scale-x", scaleX)}${a("scale-y", scaleY)}${a("scale-z", scaleZ)}`
    + `${a("rotation-x", rotationX)}${a("rotation-y", rotationY)}${a("rotation-z", rotationZ)}`
    + `${a("anchor-x", anchorX)}${a("anchor-y", anchorY)}${a("parent", parent)}`;
  const body = printBuiltInAnimations(value.animations, nleRigAnimatedProperties, depth + 1);
  if (body.length === 0) return `${indent}<xform${attrs} />\n`;
  return `${indent}<xform${attrs}>\n${body}${indent}</xform>\n`;
}

function printPictureRigTrack(value: NlePictureRigTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  if (value.items.length === 0) {
    return `${indent}<rig${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)} />\n`;
  }
  let result = `${indent}<rig${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}>\n`;
  for (const item of value.items) result += printPictureRigItem(item, depth + 1);
  return `${result}${indent}</rig>\n`;
}

function printPictureSignalTrack(value: NlePictureSignalTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  if (value.items.length === 0) {
    return `${indent}<signal${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)} />\n`;
  }
  let result = `${indent}<signal${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}>\n`;
  for (const item of value.items) result += printPicturePresent(item, depth + 1);
  return `${result}${indent}</signal>\n`;
}

function printPictureTrack(value: NlePictureTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  let result = `${indent}<track${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}>\n`;
  for (const item of value.items) {
    result += item.kind === "present" ? printPicturePresent(item, depth + 1) : printAdjust(item, depth + 1);
  }
  return `${result}${indent}</track>\n`;
}

function printStackTransform(value: NlePictureStackTransform | undefined, depth: number): string {
  const normalized = normalizeNleStackTransform(value);
  if (normalized === undefined) return "";
  const indent = "  ".repeat(depth);
  const {
    x, y, z, scaleX, scaleY, scaleZ, rotationX, rotationY, rotationZ, anchorX, anchorY, perspective, parent,
  } = normalized;
  return `${indent}<transform${a("x", x)}${a("y", y)}${a("z", z)}`
    + `${a("scale-x", scaleX)}${a("scale-y", scaleY)}${a("scale-z", scaleZ)}`
    + `${a("rotation-x", rotationX)}${a("rotation-y", rotationY)}${a("rotation-z", rotationZ)}`
    + `${a("anchor-x", anchorX)}${a("anchor-y", anchorY)}${a("perspective", perspective)}${a("parent", parent)} />\n`;
}

function printPictureStack(value: NlePictureStack, depth: number): string {
  const indent = "  ".repeat(depth);
  const opacity = value.isolate && value.opacity !== undefined && value.opacity !== 1 ? value.opacity : undefined;
  const blendMode = value.isolate && value.blendMode !== undefined && value.blendMode !== "normal" ? value.blendMode : undefined;
  const attrs = `${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}${a("isolate", value.isolate)}`
    + `${a("opacity", opacity)}${a("blend-mode", blendMode)}`;
  let body = "";
  if (value.transform !== undefined) body += printStackTransform(value.transform, depth + 1);
  if (value.isolate) {
    if (value.clip !== undefined) {
      body += `${indent}  <clip${a("x", value.clip.x)}${a("y", value.clip.y)}${a("width", value.clip.width)}${a("height", value.clip.height)} />\n`;
    }
    if (value.motionBlur !== undefined) {
      const shutterAngle = value.motionBlur.shutterAngle !== undefined && value.motionBlur.shutterAngle !== DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE
        ? value.motionBlur.shutterAngle : undefined;
      const anchor = value.motionBlur.anchor !== undefined && value.motionBlur.anchor !== "centered"
        ? value.motionBlur.anchor : undefined;
      body += `${indent}  <motion-blur${a("shutter-angle", shutterAngle)}${a("anchor", anchor)} />\n`;
    }
    body += printBuiltInAnimations(value.animations, nleStackAnimatedProperties, depth + 1);
    if (value.mask !== undefined) body += printEffectMask(value.mask, depth + 1);
    for (const proc of value.processes ?? []) body += printPictureProcess(proc, depth + 1);
  } else {
    body += printBuiltInAnimations(value.animations, nleRigAnimatedProperties, depth + 1);
  }
  for (const child of value.tracks) body += printPictureLayer(child, depth + 1);
  if (body.length === 0) return `${indent}<stack${attrs} />\n`;
  return `${indent}<stack${attrs}>\n${body}${indent}</stack>\n`;
}

function printPictureCameraItem(value: NlePictureCameraItem, depth: number): string {
  const indent = "  ".repeat(depth);
  const c = normalizeNleCameraTransform(value.camera);
  const attrs = `${a("id", value.id)}${a("name", value.name)}${a("start", exact(value.start))}${a("duration", exact(value.duration))}${a("enabled", value.enabled)}`
    + `${a("x", c.x)}${a("y", c.y)}${a("z", c.z)}`
    + `${a("target-x", c.targetX)}${a("target-y", c.targetY)}${a("target-z", c.targetZ)}`
    + `${a("fov", c.fov)}${a("near", c.near)}${a("far", c.far)}${a("roll", c.roll)}`
    + `${a("rotation-x", c.rotationX)}${a("rotation-y", c.rotationY)}${a("rotation-z", c.rotationZ)}${a("parent", c.parent)}`;
  const body = printBuiltInAnimations(value.animations, nleCameraAnimatedProperties, depth + 1);
  if (body.length === 0) return `${indent}<shot${attrs} />\n`;
  return `${indent}<shot${attrs}>\n${body}${indent}</shot>\n`;
}

function printPictureCameraTrack(value: NlePictureCameraTrack, depth: number): string {
  const indent = "  ".repeat(depth);
  const attrs = `${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}`;
  if (value.items.length === 0) return `${indent}<camera${attrs} />\n`;
  let result = `${indent}<camera${attrs}>\n`;
  for (const item of value.items) result += printPictureCameraItem(item, depth + 1);
  return `${result}${indent}</camera>\n`;
}

function printPictureSpace(value: NlePictureSpace, depth: number): string {
  const indent = "  ".repeat(depth);
  const opacity = value.opacity !== undefined && value.opacity !== 1 ? value.opacity : undefined;
  const blendMode = value.blendMode !== undefined && value.blendMode !== "normal" ? value.blendMode : undefined;
  const attrs = `${a("id", value.id)}${a("name", value.name)}${a("enabled", value.enabled)}${a("opacity", opacity)}${a("blend-mode", blendMode)}`;
  let body = "";
  if (value.camera !== undefined) body += printPictureCameraTrack(value.camera, depth + 1);
  if (value.motionBlur !== undefined) {
    const shutterAngle = value.motionBlur.shutterAngle !== undefined && value.motionBlur.shutterAngle !== DEFAULT_NLE_MOTION_BLUR_SHUTTER_ANGLE
      ? value.motionBlur.shutterAngle : undefined;
    const anchor = value.motionBlur.anchor !== undefined && value.motionBlur.anchor !== "centered"
      ? value.motionBlur.anchor : undefined;
    body += `${indent}  <motion-blur${a("shutter-angle", shutterAngle)}${a("anchor", anchor)} />\n`;
  }
  body += printBuiltInAnimations(value.animations, nleAdjustAnimatedProperties, depth + 1);
  if (value.mask !== undefined) body += printEffectMask(value.mask, depth + 1);
  for (const track of value.tracks) body += printPictureTrack(track, depth + 1);
  if (body.length === 0) return `${indent}<space${attrs} />\n`;
  return `${indent}<space${attrs}>\n${body}${indent}</space>\n`;
}

function printPictureLayer(value: NlePictureLayer, depth: number): string {
  if (isNlePictureStack(value)) return printPictureStack(value, depth);
  if (isNlePictureSpace(value)) return printPictureSpace(value, depth);
  return printPictureTrack(value, depth);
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
  result += printPictureInputs(value.pictureInputs, depth + 1);
  result += printOpenAnimations(value.animations, depth + 1);
  return `${result}${indent}</transition>\n`;
}

function printPictureDomain(value: NlePictureComposition, depth: number): string {
  const indent = "  ".repeat(depth);
  const rigs = value.rigs ?? [];
  const signals = value.signals ?? [];
  const csAttr = value.colorSpace === "linear-srgb" ? a("color-space", value.colorSpace) : "";
  const dtAttr = value.displayTransform !== undefined && value.displayTransform !== "standard"
    ? a("display-transform", value.displayTransform)
    : "";
  if (rigs.length === 0 && signals.length === 0 && value.tracks.length === 0 && value.transitions.length === 0) {
    return `${indent}<picture${a("width", value.canvas.width)}${a("height", value.canvas.height)}${csAttr}${dtAttr} />\n`;
  }
  let result = `${indent}<picture${a("width", value.canvas.width)}${a("height", value.canvas.height)}${csAttr}${dtAttr}>\n`;
  for (const rigTrack of rigs) result += printPictureRigTrack(rigTrack, depth + 1);
  for (const signalTrack of signals) result += printPictureSignalTrack(signalTrack, depth + 1);
  for (const valueTrack of value.tracks) result += printPictureLayer(valueTrack, depth + 1);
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
  for (const val of value.values ?? []) result += printValueChannel(val, depth + 1);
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
    result += json(record.parameters, 2);
    for (const [name, asset] of Object.entries(record.assets ?? {})) {
      result += `    <asset-input${a("name", name)}${a("path", asset.path)} />\n`;
    }
    result += "  </parameter-record>\n";
  }
  for (const valueComposition of value.compositions) result += composition(valueComposition, 1);
  return `${result}</svml>\n`;
}
