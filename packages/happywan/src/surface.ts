import { blobTypes } from "@hypit/hypit/blob";
import type { CanonicalValue, TypeRef } from "@hypit/hypit/protocol";
import type { MarkupAttributeValue, StructuredElement, StructuredSurfaceHandler, SurfaceResolvedReference } from "@hypit/hypit/markup";
import { textTypes, verifyText } from "@hypit/hypit/text";
import { generationPort, sealGenerationMediaBinding, sealGenerationRequestDraft } from "@hypit/generation";
import type { GenerationMediaPort, GenerationMediaRole, GenerationPortValue } from "@hypit/generation";
import {
  createExactModelPrimaryGenerationFragment,
  exactModelMediaInputNames,
  exactModelTextInputName,
} from "@hypit/generation/model";
import type { ExactModelEndpoint, ExactModelMediaInput } from "@hypit/generation/model";
import { happywanEndpoints } from "./index.js";
import { validateHappyWanMedia } from "./validation.js";

type Media = {
  readonly port: "referenceImage" | "referenceVideo" | "referenceAudio" | "firstFrame" | "lastFrame";
  readonly role: GenerationMediaRole;
  readonly source: SurfaceResolvedReference;
};

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function localName(name: string): string {
  return name.includes(":") ? name.slice(name.lastIndexOf(":") + 1) : name;
}

function sameType(a: TypeRef, b: TypeRef): boolean {
  return a.name === b.name && a.module.name === b.module.name && a.module.version === b.module.version;
}

function exact(element: StructuredElement, allowed: readonly string[], required: readonly string[]): void {
  const unknown = Object.keys(element.attributes).filter((name) => !allowed.includes(name));
  assert(unknown.length === 0, `${element.name} does not accept ${unknown[0]}`);
  const missing = required.filter((name) => element.attributes[name] === undefined);
  assert(missing.length === 0, `${element.name} requires ${missing.join(", ")}`);
}

function text(element: StructuredElement, name: string): string {
  const value = element.attributes[name];
  assert(typeof value === "string" && value.trim().length > 0, `${element.name}.${name} must be text`);
  return value.trim();
}

function optionalText(element: StructuredElement, name: string): string | undefined {
  return element.attributes[name] === undefined ? undefined : text(element, name);
}

function integer(element: StructuredElement, name: string): number {
  const raw = text(element, name);
  assert(/^-?\d+$/u.test(raw), `${element.name}.${name} must be an integer`);
  return Number(raw);
}

function boolean(element: StructuredElement, name: string): boolean {
  const value = text(element, name);
  assert(value === "true" || value === "false", `${element.name}.${name} must be true or false`);
  return value === "true";
}

function ref(
  element: StructuredElement,
  name: string,
  type: TypeRef,
  resolve: (path: string) => SurfaceResolvedReference | undefined,
): SurfaceResolvedReference {
  const value: MarkupAttributeValue | undefined = element.attributes[name];
  assert(typeof value === "object" && value.kind === "reference", `${element.name}.${name} must be a reference`);
  const result = resolve(value.path);
  assert(result !== undefined && sameType(result.type, type), `${element.name}.${name} has the wrong type`);
  return result;
}

function mediaRef(
  element: StructuredElement,
  name: string,
  role: GenerationMediaRole,
  resolve: (path: string) => SurfaceResolvedReference | undefined,
): SurfaceResolvedReference {
  const result = ref(element, name, blobTypes.blob, resolve);
  if (result.record !== undefined) {
    assert(result.record.value.kind === "blob" && result.record.value.mediaType.startsWith(`${role}/`),
      `${element.name}.${name} must be ${role} media`);
    validateHappyWanMedia(result.record.value);
  }
  return result;
}

function empty(element: StructuredElement): void {
  assert(!element.children.some((item) => item.kind === "element" || item.value.trim()), `${element.name} must be empty`);
}

function selectEndpoint(element: StructuredElement): ExactModelEndpoint {
  const requested = optionalText(element, "model") ?? "happywan";
  if (requested === "standard" || requested === "happywan") return happywanEndpoints.standard!;
  if (requested === "prime" || requested === "happywan-prime") return happywanEndpoints.prime!;
  throw new Error(`${element.name}.model must be standard, happywan, prime or happywan-prime`);
}

function parsePrompt(
  element: StructuredElement,
  resolveReference: (path: string) => SurfaceResolvedReference | undefined,
): SurfaceResolvedReference | undefined {
  if (element.attributes.prompt === undefined) return undefined;
  const prompt = ref(element, "prompt", textTypes.text, resolveReference);
  if (prompt.record !== undefined) {
    assert(prompt.record.value.kind === "inline", `${element.name}.prompt must reference Text`);
    verifyText(prompt.record.value.value);
  }
  return prompt;
}

function parseCommonPorts(element: StructuredElement): Record<string, readonly GenerationPortValue[]> {
  const ports: Record<string, readonly GenerationPortValue[]> = {};
  if (element.attributes.duration !== undefined) {
    ports.duration = [integer(element, "duration")];
  }
  const resolution = optionalText(element, "resolution");
  if (resolution !== undefined) {
    ports.resolution = [resolution.toLowerCase()];
  }
  const aspect = optionalText(element, "aspect-ratio");
  if (aspect !== undefined) {
    ports.aspectRatio = [aspect.toLowerCase()];
  }
  if (element.attributes["generate-audio"] !== undefined) {
    ports.generateAudio = [boolean(element, "generate-audio")];
  }
  if (element.attributes["return-last-frame"] !== undefined) {
    ports.returnLastFrame = [boolean(element, "return-last-frame")];
  }
  const format = optionalText(element, "output-format");
  if (format !== undefined) {
    ports.outputFormat = [format.toLowerCase()];
  }
  if (element.attributes.watermark !== undefined) {
    ports.watermark = [boolean(element, "watermark")];
  }
  return ports;
}

function emitOutput(
  element: StructuredElement,
  endpoint: ExactModelEndpoint,
  prompt: SurfaceResolvedReference | undefined,
  ports: Readonly<Record<string, readonly GenerationPortValue[]>>,
  media: readonly Media[],
) {
  const id = text(element, "id");
  const draft = sealGenerationRequestDraft(endpoint.ports, ports);
  const records: Array<{
    id: string;
    type: TypeRef;
    value: { kind: "inline"; value: CanonicalValue };
    range: StructuredElement["range"];
  }> = [{
    id: `${id}.draft`,
    type: endpoint.draftType,
    value: { kind: "inline", value: draft as unknown as CanonicalValue },
    range: element.range,
  }];
  const inputs: Record<string, SurfaceResolvedReference["ref"] | { kind: "record"; id: string }> = {
    draft: { kind: "record", id: `${id}.draft` },
  };
  const textInputs: Array<{ readonly name: string; readonly port: string }> = [];
  if (prompt !== undefined) {
    inputs[exactModelTextInputName("prompt")] = prompt.ref;
    textInputs.push({ name: "prompt", port: "prompt" });
  }
  const mediaInputs = media.map((item, index): ExactModelMediaInput => {
    const name = `media-${String(index + 1).padStart(4, "0")}`;
    const binding = endpoint.mediaBindings[item.port]!;
    const port = generationPort(endpoint.ports, item.port);
    assert(port.value.kind === "media", `${item.port} is not media`);
    const bindingId = `${id}.${name}.binding`;
    records.push({
      id: bindingId,
      type: binding.type,
      value: { kind: "inline", value: sealGenerationMediaBinding(port as GenerationMediaPort, { role: item.role }) as unknown as CanonicalValue },
      range: element.range,
    });
    const names = exactModelMediaInputNames(name);
    inputs[names.binding] = { kind: "record", id: bindingId };
    inputs[names.artifact] = item.source.ref;
    return { name, port: item.port };
  });
  const fragment = createExactModelPrimaryGenerationFragment(endpoint, mediaInputs, textInputs);
  return {
    records,
    fragments: [fragment],
    components: [{ id, fragment: fragment.id, inputs, outputs: { video: `${id}.video` }, range: element.range }],
  };
}

const commonAttrs = [
  "id", "model", "prompt", "duration", "resolution", "aspect-ratio",
  "generate-audio", "return-last-frame", "output-format", "watermark",
] as const;

export const decodeHappyWanTextVideoSurface: StructuredSurfaceHandler = ({ element, resolveReference }) => {
  exact(element, commonAttrs, ["id", "prompt"]);
  empty(element);
  const endpoint = selectEndpoint(element);
  const prompt = parsePrompt(element, resolveReference)!;
  const ports = parseCommonPorts(element);
  return emitOutput(element, endpoint, prompt, ports, []);
};

export const decodeHappyWanFrameVideoSurface: StructuredSurfaceHandler = ({ element, resolveReference }) => {
  exact(element, [...commonAttrs, "first-frame", "last-frame"], ["id"]);
  empty(element);
  const endpoint = selectEndpoint(element);
  const prompt = parsePrompt(element, resolveReference);
  const ports = parseCommonPorts(element);
  const media: Media[] = [];
  if (element.attributes["first-frame"] !== undefined) {
    media.push({ port: "firstFrame", role: "image", source: mediaRef(element, "first-frame", "image", resolveReference) });
  }
  if (element.attributes["last-frame"] !== undefined) {
    media.push({ port: "lastFrame", role: "image", source: mediaRef(element, "last-frame", "image", resolveReference) });
  }
  assert(media.length > 0, `${element.name} requires first-frame, last-frame, or both`);
  return emitOutput(element, endpoint, prompt, ports, media);
};

export const decodeHappyWanReferenceVideoSurface: StructuredSurfaceHandler = ({ element, resolveReference }) => {
  exact(element, [...commonAttrs, "reference-task-type"], ["id"]);
  const endpoint = selectEndpoint(element);
  const prompt = parsePrompt(element, resolveReference);
  const ports = parseCommonPorts(element);
  const taskType = optionalText(element, "reference-task-type");
  if (taskType !== undefined) {
    ports.referenceTaskType = [taskType.toLowerCase()];
  }
  const media: Media[] = [];
  const mapping = {
    image: ["referenceImage", "image"],
    video: ["referenceVideo", "video"],
    audio: ["referenceAudio", "audio"],
  } as const;
  for (const child of element.children) {
    if (child.kind === "text") {
      assert(child.value.trim().length === 0, `${element.name} accepts only Reference children`);
      continue;
    }
    assert(localName(child.name) === "Reference", `${element.name} accepts only Reference children`);
    const used = Object.keys(mapping).filter((name) => child.attributes[name] !== undefined) as (keyof typeof mapping)[];
    assert(used.length === 1, `${child.name} requires exactly one of image, video or audio`);
    exact(child, [used[0]!], [used[0]!]);
    empty(child);
    const role = used[0]!;
    const [port] = mapping[role];
    media.push({ port, role, source: mediaRef(child, role, role, resolveReference) });
  }
  assert(media.length > 0, `${element.name} requires at least one Reference`);
  for (const port of ["referenceImage", "referenceVideo", "referenceAudio"] as const) {
    assert(media.filter((item) => item.port === port).length <= generationPort(endpoint.ports, port).maxItems,
      `${element.name} has too many ${port} references`);
  }
  assert(media.length <= 70, `${element.name} accepts at most 70 total references`);
  if ((taskType === "edit" || taskType === "extend") && !media.some((item) => item.port === "referenceVideo")) {
    throw new Error(`${element.name} reference-task-type=${taskType} requires at least one video Reference`);
  }
  return emitOutput(element, endpoint, prompt, ports, media);
};
