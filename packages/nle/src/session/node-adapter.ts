export { nleOfferingDetails } from "./packages.js";
import { isNleSessionOnlyKind } from "./protocol.js";
import { Check, Errors } from "typebox/value";
import { httpStatus, hypitError } from "@hypit/project";
import { definedKind, sessionInputs, operationInput } from "./operations.js";
import { inputField, NleOperationError } from "./input-error.js";
import type { NleDraftRequest, NleDraftEdit } from "../surface/index.js";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { serveApplicationEventStream, type NodeApplicationProductAdapter, type NodeApplicationProjectHttpRequest } from "@hypit/application/node";
import { encodePreviewBlocks, isPicturePreviewRate, isWaveformPreviewResolution, type MediaResource, type PicturePreviewRate } from "@hypit/media";
import { pictureWorkerRuntime } from "@hypit/picture-program";
import { PICTURE_AUDIO_FORMATS, PICTURE_VIDEO_FORMATS } from "@hypit/picture-program/video";
import { readProjectMediaAssetEdit, readProjectMediaLibraryEdit } from "@hypit/media/asset/service";
import { assertNlePictureCropInsets } from "../index.js";
import { NleDocumentConflict } from "../node/index.js";
import type { NleEditingSurfaceCommand } from "../surface/index.js";
import { maximumProjectFontBytes } from "@hypit/project/node";
import { assertExactTemporalValue } from "@hypit/temporal/algebra";
import {
  NleStudioPreviewVersionMismatchError,
  NleStudioProductSession,
  nleStudioProduct,
  type NleStudioRenderedPreviewResult,
} from "./host.js";
import { nleSessionMessage } from "./messages.js";
import { isNleStudioPreviewTier } from "./programme-transport.js";
import type {
  NleStudioActionRequest,
  NleStudioApplyRequest,
  NleStudioBatchStep,
  NleStudioErrorResponse,
  NleStudioInspectRequest,
  NleStudioObservationRequest,
  NleStudioOperation,
  NleStudioOperationReceipt,
  NleStudioRenderedPreviewRequest,
  NleStudioUndoRequest,
} from "./protocol.js";

async function requestBytes(request: IncomingMessage, maximum: number, diagnostic: string): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > maximum) throw new Error(diagnostic);
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function jsonBody(request: IncomingMessage): Promise<unknown> {
  const body = await requestBytes(request, 1024 * 1024, "NLE Studio request exceeds one megabyte.");
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new Error("NLE Studio request body must be JSON.");
  }
}

async function optionalJsonBody(request: IncomingMessage): Promise<unknown> {
  const body = await requestBytes(request, 1024 * 1024, "NLE Studio request exceeds one megabyte.");
  if (body.length === 0) return {};
  try {
    return JSON.parse(body.toString("utf8")) as unknown;
  } catch {
    throw new Error("NLE Studio request body must be JSON.");
  }
}

function singleObservationRequest(value: unknown): import("./protocol.js").NleStudioSingleObservationRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("NLE Studio observation request must be an object.");
  }
  const request = record(value, "NLE Studio observation request");
  if (request.kind === "action") {
    const action = value as { readonly handle?: unknown };
    if (Object.keys(value).length !== 2 || !identity(action.handle)) {
      throw new Error("NLE Studio Action observation requires one handle.");
    }
    return { kind: "action", handle: action.handle };
  }
  const keys = Object.keys(value);
  if (request.kind === "timeline-drop") {
    const drop = operationRequest(request.drop);
    if (keys.length !== 2 || drop.kind !== "timeline.drop") throw new Error("NLE Studio Timeline drop observation is invalid.");
    return { kind: "timeline-drop", drop };
  }
  if (request.kind === "media-drop") {
    const drop = operationRequest(request.drop);
    if (keys.length !== 2 || drop.kind !== "media.drop") throw new Error("NLE Studio Media drop observation is invalid.");
    return { kind: "media-drop", drop };
  }
  if (request.kind === "timeline-cuts") {
    const input = record(request.cut, "NLE Studio Timeline cuts");
    const operation = operationRequest({ ...input, kind: "timeline.split" });
    if (keys.length !== 2 || "kind" in input || operation.kind !== "timeline.split") {
      throw new Error("NLE Studio Timeline cuts observation is invalid.");
    }
    const { composition, expectedProjectRevision, items, at } = operation;
    return { kind: "timeline-cuts", cut: { composition, expectedProjectRevision, items, at } };
  }
  if (request.kind === "timeline-speed") {
    const edit = operationRequest(request.edit);
    if (keys.length !== 2 || (edit.kind !== "timeline.retime" && edit.kind !== "timeline.speed-curve")) {
      throw new Error("NLE Studio Timeline speed observation requires a speed edit.");
    }
    return { kind: "timeline-speed", edit };
  }
  if (request.kind === "composition-actions") {
    const input = record(request.selection, "NLE Studio Composition selection");
    const operation = operationRequest({ ...input, kind: "composition.compound", name: "Compound clip" });
    if (keys.length !== 2 || "kind" in input || "name" in input || operation.kind !== "composition.compound") {
      throw new Error("NLE Studio Composition actions observation is invalid.");
    }
    const { composition, expectedProjectRevision, items } = operation;
    return { kind: "composition-actions", selection: { composition, expectedProjectRevision, items } };
  }
  if (request.kind === "inspector") {
    if (keys.some((key) => key !== "kind" && key !== "item") || typeof request.item !== "string"
      || request.item.length === 0) {
      throw new Error(`NLE Studio ${request.kind} observation requires one Item id.`);
    }
    return { kind: request.kind, item: request.item };
  }
  if (request.kind === "transition-inspector") {
    if (keys.length !== 2 || !identity(request.transition)) {
      throw new Error("NLE Studio Transition Inspector requires one Transition id.");
    }
    return { kind: request.kind, transition: request.transition };
  }
  if (request.kind === "track-inspector") {
    if (keys.length !== 2 || !identity(request.track)) {
      throw new Error("NLE Studio Track Inspector requires one Track id.");
    }
    return { kind: request.kind, track: request.track };
  }
  if (request.kind === "audio-mix-inspector") {
    if (keys.length !== 1) {
      throw new Error("NLE Studio Audio Mix Inspector takes no extra fields.");
    }
    return { kind: request.kind };
  }
  if (request.kind === "media.playable") {
    if (keys.length !== 2 || !identity(request.media)) {
      throw new Error("NLE Studio playable media observation requires a media path.");
    }
    return { kind: "media.playable", media: request.media };
  }
  if (request.kind === "preview") {
    const { tier } = request;
    if (keys.some(key => key !== "kind" && key !== "tier")
      || (tier !== undefined && !isNleStudioPreviewTier(tier))) {
      throw new Error("NLE Studio preview observation has an invalid output tier.");
    }
    return { kind: "preview", ...(tier === undefined ? {} : { tier }) };
  }
  const kinds = new Set(["open", "project", "status", "timeline", "canvas", "media", "media-library", "catalog", "delivery", "clipboard"]);
  if (keys.length !== 1 || typeof request.kind !== "string" || !kinds.has(request.kind)) {
    throw new Error("NLE Studio observation kind is invalid.");
  }
  return { kind: request.kind as Exclude<import("./protocol.js").NleStudioSingleObservationRequest["kind"],
    "inspector" | "action" | "timeline-drop" | "media-drop" | "timeline-cuts" | "media.playable"
    | "timeline-speed" | "composition-actions" | "transition-inspector" | "track-inspector" | "audio-mix-inspector"> };
}

function observationRequest(value: unknown): NleStudioObservationRequest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error("NLE Studio observation request must be an object.");
  }
  const request = record(value, "NLE Studio observation request");
  if (request.kind === "batch") {
    if (Object.keys(request).length !== 2 || !Array.isArray(request.requests)
      || request.requests.length === 0 || request.requests.length > 32) {
      throw new Error("NLE Studio batch observation requires 1 to 32 requests.");
    }
    return { kind: "batch", requests: request.requests.map(singleObservationRequest) };
  }
  return singleObservationRequest(value);
}

function record(value: unknown, subject: string): Readonly<Record<string, unknown>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`${subject} must be an object.`);
  }
  return value as Readonly<Record<string, unknown>>;
}

function identity(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

const commandFields = {
  "project.transact": ["commands"],
  "project.undo": [],
  "project.redo": [],
  "inspector.edit": ["item", "section", "field", "value"],
  "inspector.invoke": ["target", "section", "collection", "row", "action"],
  "inspector.list": ["target", "section", "collection", "edit"],
  "inspector.curve": ["target", "section", "curve", "edit"],
  "inspector.wheel": ["target", "section", "edit"],
  "transition-inspector.edit": ["transition", "section", "field", "value"],
  "track-inspector.edit": ["track", "process", "section", "field", "value"],
  "audio-mix-inspector.edit": ["bus", "process", "section", "field", "value"],
  "spatial.edit": ["item", "edit"],
} satisfies Record<NleEditingSurfaceCommand["kind"], readonly string[]>;

function commandRequest(value: unknown): NleEditingSurfaceCommand {
  const envelope = record(value, "NLE Studio Command envelope");
  if (Object.keys(envelope).length !== 1) throw new Error("NLE Studio Command requires one command.");
  const request = record(envelope.command, "NLE Studio Command");
  const kind = request.kind;
  const revision = request.expectedProjectRevision;
  if (typeof kind !== "string" || !Object.hasOwn(commandFields, kind)
    || typeof revision !== "number" || !Number.isSafeInteger(revision) || revision < 0) {
    throw new Error("NLE Studio Command requires a current kind and a Project revision.");
  }
  const fields = commandFields[kind as keyof typeof commandFields];
  if (Object.keys(request).length !== fields.length + 2 || !fields.every(field => Object.hasOwn(request, field))) {
    throw new Error(`NLE Studio Command ${kind} fields are invalid.`);
  }
  return request as NleEditingSurfaceCommand;
}

function draftRequest(value: unknown): NleDraftRequest {
  const input = record(value, "NLE draft request");
  if (!identity(input.id)) throw new Error("NLE draft requires an identity.");
  if (input.kind === "begin" && Object.keys(input).length === 3 && Number.isSafeInteger(input.expectedProjectRevision)
    && Number(input.expectedProjectRevision) >= 0) return input as NleDraftRequest;
  if (input.kind === "cancel" && Object.keys(input).length === 2) return input as NleDraftRequest;
  if ((input.kind !== "replace" && input.kind !== "commit") || !Number.isSafeInteger(input.sequence) || Number(input.sequence) <= 0
    || !Array.isArray(input.edits) || input.edits.length === 0 || input.edits.length > 256
    || Object.keys(input).length !== (input.kind === "commit" ? 5 : 4)
    || input.kind === "commit" && !identity(input.operationId)) throw new Error("NLE draft request is invalid.");
  const edits = input.edits.map(value => {
    const edit = record(value, "NLE draft edit");
    if ("expectedProjectRevision" in edit) throw new Error("NLE draft edits use their pinned base revision.");
    const command = commandRequest({ command: { ...edit, expectedProjectRevision: 0 } });
    if (command.kind === "project.undo" || command.kind === "project.redo") throw new Error("NLE history operations require a document command.");
    const { expectedProjectRevision: _revision, ...intent } = command;
    return intent as NleDraftEdit;
  });
  return input.kind === "commit"
    ? { kind: "commit", id: input.id, sequence: Number(input.sequence), edits, operationId: String(input.operationId) }
    : { kind: "replace", id: input.id, sequence: Number(input.sequence), edits };
}

function operationRequest(value: unknown): NleStudioOperation;
function operationRequest(value: unknown, batch: true): NleStudioBatchStep;
function operationRequest(value: unknown, batch = false): NleStudioOperation | NleStudioBatchStep {
  const request = record(value, "NLE Studio Operation");
  const integer = (entry: unknown, minimum: number) => typeof entry === "number" && Number.isSafeInteger(entry) && entry >= minimum;
  const { expectedProjectRevision, ...input } = request;
  if (batch) {
    for (const key of ["expectedProjectRevision", "expectedRevision"]) {
      if (Object.hasOwn(request, key)) throw new NleOperationError("invalid-request", "unexpected-field",
        "A revision condition applies to the whole batch. Use --if-revision in the CLI.", { pointer: inputField(key) });
    }
    if (request.composition !== undefined && !identity(request.composition)) {
      throw new NleOperationError("invalid-request", "invalid-field", "Expected a composition id.", { pointer: "/composition" });
    }
    if (isNleSessionOnlyKind(request.kind)) {
      throw new NleOperationError("invalid-request", "session-only", `${request.kind} requires an interactive session.`, { pointer: "/kind" });
    }
  } else if (!integer(expectedProjectRevision, 0) || !identity(request.composition)) {
    throw new Error("NLE Studio Operation requires revisions and a Composition.");
  }
  const kind = request.kind;
  if (!isNleSessionOnlyKind(kind) && (!definedKind(kind) || (!batch && kind === "project.transact"))) {
    throw new NleOperationError("invalid-request", "invalid-kind", "Unknown NLE operation kind.", { pointer: "/kind" });
  }
  const schema = isNleSessionOnlyKind(kind) ? sessionInputs[kind] : operationInput(kind, input);
  const issue = Check(schema, input) ? undefined : Errors(schema, input)[0];
  if (issue) {
    const missing = issue.keyword === "required" ? issue.params.requiredProperties[0]
      : issue.keyword === "dependentRequired" ? issue.params.dependencies[0] : undefined;
    const extra = issue.keyword === "additionalProperties" ? issue.params.additionalProperties[0] : undefined;
    type Rule = { required?: string[]; not?: { required?: string[] } };
    const rules = schema as Rule & { allOf?: Rule[]; anyOf?: Rule[] };
    const keys = [rules, ...(rules.allOf ?? [])].map(rule => rule.not?.required)
      .find(fields => fields?.every(field => Object.hasOwn(input, field)));
    if (issue.keyword === "not" && !issue.instancePath && keys?.length) {
      throw new NleOperationError("invalid-request", "exclusive-fields", `${request.kind} accepts only one of ${keys.join(", ")}.`,
        { pointer: inputField(keys.at(-1)!) });
    }
    if (missing !== undefined && !issue.instancePath && rules.anyOf?.every(rule => rule.required?.length === 1)) {
      const choices = rules.anyOf.flatMap(rule => rule.required!);
      if (choices.includes(missing) && choices.every(field => !Object.hasOwn(input, field))) {
        throw new NleOperationError("invalid-request", "missing-field", kind + " requires at least one of " + choices.join(", ") + ".");
      }
    }
    const key = missing ?? extra;
    const pointer = issue.instancePath + (key === undefined ? "" : inputField(key));
    const unexpected = extra !== undefined || issue.schemaPath.endsWith("/additionalProperties") || issue.keyword === "boolean";
    const message = unexpected ? "is not accepted for this variant." : missing !== undefined ? "is required." : issue.message;
    throw new NleOperationError("invalid-request", missing !== undefined ? "missing-field" : unexpected ? "unexpected-field" : "invalid-field",
      `${request.kind}${pointer} ${message}`, { pointer });
  }
  if (request.kind === "item.patch" && request.frame != null && typeof request.frame === "object") {
    const f = request.frame as Readonly<Record<string, unknown>>;
    const insets = {
      ...(typeof f.cropLeft === "number" ? { cropLeft: f.cropLeft } : {}),
      ...(typeof f.cropTop === "number" ? { cropTop: f.cropTop } : {}),
      ...(typeof f.cropRight === "number" ? { cropRight: f.cropRight } : {}),
      ...(typeof f.cropBottom === "number" ? { cropBottom: f.cropBottom } : {}),
    };
    try { assertNlePictureCropInsets(insets); }
    catch { throw new NleOperationError("invalid-request", "invalid-crop", "Crop insets must leave positive source area.", { pointer: "/frame" }); }
  }
  if (kind === "timeline.drop" && !(input.items as string[]).includes(input.anchor as string)) {
    throw new NleOperationError("invalid-request", "invalid-field", "The anchor must be in items.", { pointer: "/anchor" });
  }
  if (kind === "timeline.roll" && input.left === input.right) {
    throw new NleOperationError("invalid-request", "invalid-field", "A roll requires two distinct items.", { pointer: "/right" });
  }
  return request as NleStudioOperation | NleStudioBatchStep;
}

function applyRequest(value: unknown): NleStudioApplyRequest {
  const body = record(value, "NLE apply request");
  const allowed = ["composition", "expectedProjectRevision", "expectedRevision", "dryRun", "save", "operations"];
  const unexpected = Object.keys(body).find(key => !allowed.includes(key));
  if (unexpected !== undefined) throw new NleOperationError("invalid-request", "unexpected-field",
    `Unknown batch field "${unexpected}".`, { pointer: inputField(unexpected) });
  if ((body.composition !== undefined && !identity(body.composition))
    || (body.expectedProjectRevision !== undefined && (typeof body.expectedProjectRevision !== "number"
      || !Number.isSafeInteger(body.expectedProjectRevision) || body.expectedProjectRevision < 0))
    || (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
    || (body.expectedRevision !== undefined && !identity(body.expectedRevision))
    || (body.save !== undefined && typeof body.save !== "boolean")
    || !Array.isArray(body.operations) || body.operations.length === 0) {
    throw new Error("NLE apply request requires a non-empty operations array.");
  }
  const validated: NleStudioBatchStep[] = body.operations.map((entry, idx) => {
    const kind = (entry as { kind?: unknown } | null)?.kind;
    try {
      const step = record(entry, `NLE apply step ${idx}`);
      return operationRequest(step, true);
    } catch (cause) {
      const error = cause instanceof NleOperationError ? cause
        : new NleOperationError("invalid-request", "invalid-step", cause instanceof Error ? cause.message : String(cause));
      throw error.atStep(idx, kind);
    }
  });
  return {
    ...(body.composition === undefined ? {} : { composition: body.composition as string }),
    ...(body.expectedProjectRevision === undefined ? {} : { expectedProjectRevision: body.expectedProjectRevision as number }),
    ...(body.dryRun === undefined ? {} : { dryRun: body.dryRun as boolean }),
    ...(body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision as string }),
    ...(body.save === undefined ? {} : { save: body.save as boolean }),
    operations: validated,
  };
}

function undoRequest(value: unknown): NleStudioUndoRequest {
  const body = record(value, "NLE undo/redo request");
  if (!Object.keys(body).every(key => key === "steps" || key === "save" || key === "expectedRevision")
    || (body.steps !== undefined && (typeof body.steps !== "number" || !Number.isSafeInteger(body.steps) || body.steps < 1))
    || (body.expectedRevision !== undefined && !identity(body.expectedRevision))
    || (body.save !== undefined && typeof body.save !== "boolean")) {
    throw new Error("NLE undo/redo request fields are invalid.");
  }
  return {
    ...(body.steps === undefined ? {} : { steps: body.steps as number }),
    ...(body.expectedRevision === undefined ? {} : { expectedRevision: body.expectedRevision as string }),
    ...(body.save === undefined ? {} : { save: body.save as boolean }),
  };
}

function inspectRequest(value: unknown): NleStudioInspectRequest {
  const body = record(value, "NLE inspect request");
  const mode = body.mode ?? "overview";
  const comp = body.composition;
  if (comp !== undefined && !identity(comp)) throw new Error("NLE inspect composition is invalid.");
  const compField = comp === undefined ? {} : { composition: comp as string };
  if (mode === "overview" || mode === "mix" || mode === "document") {
    if (!Object.keys(body).every(key => key === "mode" || key === "composition")) {
      throw new Error(`NLE inspect mode "${mode}" has unexpected fields.`);
    }
    return { mode, ...compField };
  }
  if (mode === "item") {
    if (!Object.keys(body).every(key => key === "mode" || key === "composition" || key === "item" || key === "compact")
      || (body.compact !== undefined && typeof body.compact !== "boolean") || !identity(body.item)) {
      throw new Error("NLE inspect item mode requires an item id.");
    }
    return { mode: "item", item: body.item as string, ...compField, ...(body.compact === true ? { compact: true } : {}) };
  }
  if (mode === "track") {
    if (!Object.keys(body).every(key => key === "mode" || key === "composition" || key === "track") || !identity(body.track)) {
      throw new Error("NLE inspect track mode requires a track id.");
    }
    return { mode: "track", track: body.track as string, ...compField };
  }
  if (mode === "at") {
    if (!Object.keys(body).every(key => key === "mode" || key === "composition" || key === "at")) {
      throw new Error("NLE inspect at mode requires a temporal position.");
    }
    assertExactTemporalValue(body.at as import("@hypit/temporal/algebra").ExactTemporalValue, "NLE inspect at");
    if (BigInt((body.at as import("@hypit/temporal/algebra").ExactTemporalValue).ticks) < 0n) {
      throw new Error("NLE inspect at position cannot be negative.");
    }
    return { mode: "at", at: body.at as import("@hypit/temporal/algebra").ExactTemporalValue, ...compField };
  }
  throw new Error(`Unknown NLE inspect mode "${String(mode)}".`);
}

function actionRequest(value: unknown): NleStudioActionRequest {
  const request = record(value, "NLE Studio Action request");
  const fields = (entry: Readonly<Record<string, unknown>>, ...keys: readonly string[]) =>
    Object.keys(entry).every(key => keys.includes(key));
  const integer = (entry: unknown, minimum = 0) =>
    typeof entry === "number" && Number.isSafeInteger(entry) && entry >= minimum;
  const renderer = (entry: unknown) => entry === undefined || entry === "chromium";
  const exact = (entry: unknown) => {
    const temporal = record(entry, "NLE Studio Media time");
    const base = record(temporal.timeBase, "NLE Studio Media time base");
    if (!fields(temporal, "ticks", "timeBase") || !fields(base, "numerator", "denominator")
      || typeof temporal.ticks !== "string" || typeof base.numerator !== "number" || typeof base.denominator !== "number") {
      throw new Error("NLE Studio Media time fields are invalid.");
    }
    assertExactTemporalValue({
      ticks: temporal.ticks, timeBase: { numerator: base.numerator, denominator: base.denominator },
    }, "NLE Studio Media time");
  };
  if (!integer(request.expectedProjectRevision)) throw new Error("NLE Studio Action requires a Project revision.");
  if (request.kind !== "delivery") throw new Error("NLE Studio Action kind is invalid.");
  if (!fields(request, "kind", "expectedProjectRevision", "destination", "profile", "composition", "range", "renderer", "overwrite")
    || !identity(request.destination) || !renderer(request.renderer)
    || (request.overwrite !== undefined && typeof request.overwrite !== "boolean")
    || (request.composition !== undefined && !identity(request.composition))) {
    throw new Error("NLE Studio delivery Action fields are invalid.");
  }
  if (request.range !== undefined) {
    const range = record(request.range, "NLE Studio delivery range");
    if (!fields(range, "start", "end")) throw new Error("NLE Studio delivery range fields are invalid.");
    exact(range.start);
    exact(range.end);
  }
  const profile = record(request.profile, "NLE Studio delivery profile");
  if ("picture" in profile) {
    const picture = record(profile.picture, "NLE Studio delivery Picture profile");
    const rate = record(picture.frameRate, "NLE Studio delivery frame rate");
    const audio = profile.audio === undefined ? undefined : record(profile.audio, "NLE Studio delivery Audio profile");
    const sheet = picture.sheet === undefined ? undefined : record(picture.sheet, "NLE Studio delivery contact sheet");
    const validFrames = picture.frames === undefined || (
      Array.isArray(picture.frames)
      && picture.frames.length >= 1
      && picture.frames.length <= 2048
      && picture.frames.every((frame, index) => integer(frame, 0)
        && (index === 0 || (frame as number) > (picture.frames as readonly number[])[index - 1]!))
    );
    const validSheet = sheet === undefined || (
      fields(sheet, "columns", "rows", "cellWidth", "cellHeight", "labels")
      && integer(sheet.columns, 1) && (sheet.columns as number) <= 32
      && integer(sheet.rows, 1) && (sheet.rows as number) <= 32
      && (sheet.cellWidth === undefined || integer(sheet.cellWidth, 16))
      && (sheet.cellHeight === undefined || integer(sheet.cellHeight, 16))
      && (sheet.labels === undefined || typeof sheet.labels === "boolean")
    );
    if (!fields(profile, "picture", "audio")
      || !fields(picture, "width", "height", "frameRate", "background", "quality", "alpha", "format", "loop", "smartRender", "frames", "sheet")
      || !integer(picture.width, 2) || !integer(picture.height, 2)
      || typeof picture.background !== "string" || !/^#[a-f0-9]{6}$/iu.test(picture.background)
      || !["draft", "standard", "high"].includes(String(picture.quality))
      || (picture.alpha !== undefined && picture.alpha !== "opaque" && picture.alpha !== "straight")
      || (picture.format !== undefined && !(PICTURE_VIDEO_FORMATS as readonly string[]).includes(String(picture.format)))
      || (picture.loop !== undefined && !integer(picture.loop, 0))
      || (picture.smartRender !== undefined && typeof picture.smartRender !== "boolean")
      || !validFrames
      || !validSheet
      || !fields(rate, "numerator", "denominator") || !integer(rate.numerator, 1) || !integer(rate.denominator, 1)
      || (audio !== undefined && (!fields(audio, "sampleRate", "channels") || !integer(audio.sampleRate, 1)
        || (audio.channels !== 1 && audio.channels !== 2)))) {
      throw new Error("NLE Studio delivery Action fields are invalid.");
    }
    return request as NleStudioActionRequest;
  }
  const audio = record(profile.audio, "NLE Studio delivery Audio profile");
  const isStems = profile.stems === true;
  if ((isStems ? !fields(profile, "stems", "audio", "buses") : !fields(profile, "audio"))
    || !fields(audio, "sampleRate", "channels", "format", "bitrateKbps")
    || !integer(audio.sampleRate, 1)
    || (audio.channels !== 1 && audio.channels !== 2)
    || !(PICTURE_AUDIO_FORMATS as readonly string[]).includes(String(audio.format))
    || (audio.bitrateKbps !== undefined && (!integer(audio.bitrateKbps, 32) || (audio.bitrateKbps as number) > 512))
    || (isStems && profile.buses !== undefined && (!Array.isArray(profile.buses) || !profile.buses.every(identity)))) {
    throw new Error("NLE Studio audio delivery Action fields are invalid.");
  }
  return request as NleStudioActionRequest;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
  const body = `${JSON.stringify(value)}\n`;
  response.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body),
    "cache-control": "no-store",
  });
  response.end(body);
}

type ByteRange = { readonly start: number; readonly end: number };

function byteRange(value: string | undefined, size: number): ByteRange | undefined {
  if (value === undefined) return undefined;
  const match = /^bytes=(\d*)-(\d*)$/u.exec(value);
  if (match === null || size === 0) throw new Error("NLE Studio resource Range is invalid.");
  const startText = match[1]!;
  const endText = match[2]!;
  let start: number;
  let end: number;
  if (startText.length === 0) {
    const suffix = Number(endText);
    if (!Number.isSafeInteger(suffix) || suffix <= 0) throw new Error("NLE Studio resource Range is invalid.");
    start = Math.max(0, size - suffix);
    end = size - 1;
  } else {
    start = Number(startText);
    end = endText.length === 0 ? size - 1 : Number(endText);
  }
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end)
    || start < 0 || end < start || start >= size) {
    throw new Error("NLE Studio resource Range is outside the current file.");
  }
  return { start, end: Math.min(end, size - 1) };
}

async function sendResource(
  resource: MediaResource,
  request: IncomingMessage,
  response: ServerResponse,
  cors = false,
  immutable = false,
): Promise<void> {
  const information = await stat(resource.address);
  if (!information.isFile()) throw new Error("NLE Studio resource is not a file.");
  let range: ByteRange | undefined;
  try {
    range = byteRange(typeof request.headers.range === "string" ? request.headers.range : undefined,
      information.size);
  } catch {
    response.writeHead(416, {
      "content-range": `bytes */${information.size}`,
      "accept-ranges": "bytes",
      "cache-control": "no-store",
      ...(cors ? {
        "access-control-allow-origin": "*",
        "access-control-expose-headers": "content-range, content-length, accept-ranges",
      } : {}),
    });
    response.end();
    return;
  }
  const status = range === undefined ? 200 : 206;
  const length = range === undefined ? information.size : range.end - range.start + 1;
  response.writeHead(status, {
    "content-type": resource.mediaType,
    "content-length": length,
    "accept-ranges": "bytes",
    "cache-control": immutable ? "public, max-age=31536000, immutable" : "no-store",
    ...(cors ? {
      "access-control-allow-origin": "*",
      "access-control-expose-headers": "content-range, content-length, accept-ranges",
    } : {}),
    ...(range === undefined ? {} : { "content-range": `bytes ${range.start}-${range.end}/${information.size}` }),
  });
  if (request.method === "HEAD") {
    response.end();
    return;
  }
  const stream = createReadStream(resource.address, range === undefined ? undefined : {
    start: range.start,
    end: range.end,
  });
  response.once("close", () => stream.destroy());
  stream.on("error", (error) => response.destroy(error));
  stream.pipe(response);
}

async function sendProgramme(
  studio: NleStudioProductSession, request: IncomingMessage, response: ServerResponse, url: URL, pathname: string,
): Promise<boolean> {
  const programme = studio.programme;
  if (pathname === "/api/programme-runtime/picture-worker.js" && (request.method === "GET" || request.method === "HEAD")) {
    const assets = new URL("../programme-assets/", url).href;
    const segments = new URL("../programme-segments/", url).href;
    const programmeRoot = new URL("../programme/", url).href;
    const body = Buffer.from(pictureWorkerRuntime, "utf8");
    response.writeHead(200, {
      "content-type": "text/javascript; charset=utf-8",
      "content-length": body.byteLength,
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'self' 'unsafe-eval' ${assets}; img-src ${assets} data: blob:; font-src ${assets} data:; media-src ${assets}; connect-src ${assets} ${segments} ${programmeRoot}`,
    });
    if (request.method === "HEAD") response.end();
    else response.end(body);
    return true;
  }
  const resourceKey = /^\/api\/programme-assets\/([a-f0-9]{64})$/u.exec(pathname)?.[1];
  if (programme !== undefined && resourceKey !== undefined && (request.method === "GET" || request.method === "HEAD")) {
    await sendResource(programme.resourceByKey(resourceKey), request, response, true, true);
    return true;
  }
  const segmentSignature = /^\/api\/programme-segments\/([a-f0-9]{32})\.mp4$/u.exec(pathname)?.[1];
  if (programme !== undefined && segmentSignature !== undefined && (request.method === "GET" || request.method === "HEAD")) {
    const resource = await programme.segments.segmentResource(segmentSignature);
    if (resource === undefined) {
      response.writeHead(404, { "cache-control": "no-store", "access-control-allow-origin": "*" }).end();
      return true;
    }
    await sendResource(resource, request, response, true, true);
    return true;
  }
  const match = /^\/api\/programme\/([0-9a-f-]{36})\/(.+)$/u.exec(pathname);
  if (programme === undefined || match === null) return false;
  const generation = match[1]!;
  const route = match[2]!;
  const rawClientId = url.searchParams.get("clientId")?.trim();
  const clientId = rawClientId && rawClientId.length > 0 ? rawClientId : undefined;
  if (request.method === "GET" && route === "update.json") {
    response.setHeader("access-control-allow-origin", "*");
    sendJson(response, 200, await programme.update(generation, url.searchParams.get("base") ?? "", Number(url.searchParams.get("revision")), url.searchParams.get("window") ?? "", Number(url.searchParams.get("frame")), clientId));
    return true;
  }
  if (request.method === "GET" && route === "prepare-window") {
    response.setHeader("access-control-allow-origin", "*");
    await programme.prepareWindow(generation, Number(url.searchParams.get("frame")), clientId);
    response.writeHead(204, { "cache-control": "no-store" }).end();
    return true;
  }
  if (request.method === "POST" && route === "installed") {
    response.setHeader("access-control-allow-origin", "*");
    programme.installed(generation, url.searchParams.get("window") ?? "");
    response.writeHead(204).end();
    return true;
  }
  if (request.method === "GET" && route === "transition-pictures.json") {
    sendJson(response, 200, await programme.transitionPictures(generation));
    return true;
  }
  if (request.method === "GET" && route === "renditions.json") {
    response.setHeader("access-control-allow-origin", "*");
    sendJson(response, 200, await programme.renditions(generation, url.searchParams.get("window") ?? ""));
    return true;
  }
  if (request.method === "POST" && route === "activate") {
    programme.activate(generation);
    response.writeHead(204).end();
    return true;
  }
  if (request.method === "GET" && route === "state.json") {
    response.setHeader("access-control-allow-origin", "*");
    const rawFrame = Number(url.searchParams.get("frame") ?? "0");
    sendJson(response, 200, await programme.state(generation, Number.isFinite(rawFrame) ? rawFrame : 0, clientId));
    return true;
  }
  if (request.method === "GET" && route === "audio/plan.json") {
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once("close", abort);
    try {
      const plan = await programme.audioPlan(generation, controller.signal);
      const payload = Buffer.from(JSON.stringify(plan), "utf8");
      response.writeHead(200, {
        "content-type": "application/json; charset=utf-8",
        "content-length": payload.byteLength,
        "cache-control": "no-store",
      }).end(payload);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      response.off("close", abort);
    }
    return true;
  }
  const audio = /^audio\/([0-9]+)\.wav$/u.exec(route);
  if (request.method === "GET" && audio !== null) {
    const frame = Number(audio[1]);
    if (!Number.isSafeInteger(frame)) throw new Error("Invalid Programme audio frame.");
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once("close", abort);
    try {
      const bytes = await programme.audioBuffer(generation, frame, controller.signal);
      if (bytes === undefined) response.writeHead(204, { "cache-control": "no-store" }).end();
      else response.writeHead(200, { "content-type": "audio/wav", "content-length": bytes.byteLength,
        "cache-control": "no-store" }).end(bytes);
    } catch (error) {
      if (!controller.signal.aborted) throw error;
    } finally {
      response.off("close", abort);
    }
    return true;
  }
  return false;
}

async function receiveMediaFile(
  studio: NleStudioProductSession,
  request: IncomingMessage,
  name: string,
  folder: string | null,
): Promise<NleStudioOperationReceipt> {
  if (name.length === 0) throw new Error("NLE Studio Media import requires a filename.");
  const directory = await mkdtemp(join(tmpdir(), "hypit-media-upload-"));
  const source = join(directory, "source");
  try {
    await pipeline(request, createWriteStream(source, { flags: "wx" }));
    const information = await stat(source);
    if (information.size === 0) throw new Error(`NLE Studio Media import ${name} is empty.`);
    return await studio.importMediaFile({ sourcePath: source, sourceName: name, ...(folder === null ? {} : { folder }) });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

// Programme state, runtime Worker, and content-key asset addresses are capability-scoped to their session.
const programmeCapabilityRoute = /^\/api\/(?:programme\/[0-9a-f-]{36}\/.+|programme-assets\/[a-f0-9]{64}|programme-segments\/[a-f0-9]{32}\.mp4|programme-runtime\/picture-worker\.js)$/u;

export const nleStudioNodeProductAdapter: NodeApplicationProductAdapter = {
  product: nleStudioProduct,
  capabilityRoute: pathname => programmeCapabilityRoute.test(pathname),
  async handle({ request, response, session, pathname, url, signal }) {
    if (!(session instanceof NleStudioProductSession)) {
      throw new Error("NLE Studio adapter received another Product Session kind.");
    }
    const studio = session;
    try {
      if (request.method === "GET" && pathname === "/api/events") {
        serveApplicationEventStream(
          response,
          AbortSignal.any([signal, studio.closed]),
          studio.subscribe.bind(studio),
          (emit) => {
            const segments = studio.observeSegments();
            emit({ scope: "segment-cache", composition: segments.composition, segments });
          },
        );
        return true;
      }
      if (request.method === "POST" && pathname === "/api/observe") {
        const requestedLocale = url.searchParams.get("locale");
        const locale = requestedLocale === null ? undefined : new Intl.Locale(requestedLocale).baseName;
        sendJson(response, 200, await studio.observe(observationRequest(await jsonBody(request)), locale));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/draft") {
        sendJson(response, 200, studio.draft(draftRequest(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/command") {
        sendJson(response, 200, await studio.command(commandRequest(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/operate") {
        sendJson(response, 200, await studio.operate(operationRequest(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/apply") {
        sendJson(response, 200, await studio.applyBatch(applyRequest(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/undo") {
        const raw = await jsonBody(request);
        sendJson(response, 200, await studio.undoRedo("undo", undoRequest(raw)));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/redo") {
        const raw = await jsonBody(request);
        sendJson(response, 200, await studio.undoRedo("redo", undoRequest(raw)));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/inspect") {
        const requestedLocale = url.searchParams.get("locale");
        const locale = requestedLocale === null ? undefined : new Intl.Locale(requestedLocale).baseName;
        const raw = await jsonBody(request).catch(() => ({}));
        sendJson(response, 200, await studio.inspectDetailed(inspectRequest(raw), locale));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/media/import") {
        sendJson(response, 200, await receiveMediaFile(studio, request, url.searchParams.get("name") ?? "", url.searchParams.get("folder")));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/fonts/catalog") {
        const query = record(await jsonBody(request), "Font catalog query");
        if (Object.keys(query).length !== 1 || !Array.isArray(query.sources) || !query.sources.every(identity)) {
          throw new Error("Font catalog requires an array of authored font sources.");
        }
        sendJson(response, 200, await studio.observeFonts(query.sources));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/fonts/import") {
        const locale = url.searchParams.get("locale") ?? request.headers["accept-language"]?.split(",")[0];
        const bytes = await requestBytes(request, maximumProjectFontBytes, nleSessionMessage(locale, "fontTooLarge"));
        sendJson(response, 200, await studio.importFontFile(url.searchParams.get("name") ?? "", bytes));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/media/library") {
        sendJson(response, 200, await studio.editMediaLibrary(readProjectMediaLibraryEdit(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/media/asset") {
        sendJson(response, 200, await studio.editMediaAsset(readProjectMediaAssetEdit(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/actions") {
        sendJson(response, 202, await studio.startAction(actionRequest(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/delivery/client-download") {
        const body = record(await jsonBody(request), "NLE Studio client download request");
        const validated = actionRequest({
          kind: "delivery",
          expectedProjectRevision: body.expectedProjectRevision,
          destination: "exports/client-download.mp4",
          profile: body.profile,
          ...(body.composition === undefined ? {} : { composition: body.composition }),
          ...(body.range === undefined ? {} : { range: body.range }),
        });
        if (!("picture" in validated.profile)) {
          throw new Error("Browser local download requires a video delivery profile.");
        }
        const clientId = typeof body.clientId === "string" && body.clientId.trim().length > 0
          ? body.clientId.trim()
          : undefined;
        const plan = await studio.prepareClientDownload({
          expectedProjectRevision: validated.expectedProjectRevision,
          profile: validated.profile,
          ...(validated.composition === undefined ? {} : { composition: validated.composition }),
          ...(validated.range === undefined ? {} : { range: validated.range }),
          ...(clientId === undefined ? {} : { clientId }),
        });
        sendJson(response, 200, plan);
        return true;
      }
      if (request.method === "DELETE" && pathname.startsWith("/api/delivery/client-download/")) {
        const sessionId = decodeURIComponent(pathname.slice("/api/delivery/client-download/".length));
        if (sessionId.length === 0 || sessionId.includes("/")) {
          throw new Error("NLE Studio client download sessionId is invalid.");
        }
        await studio.releaseClientDownload(sessionId);
        response.writeHead(204, { "cache-control": "no-store" });
        response.end();
        return true;
      }
      if ((request.method === "GET" || request.method === "DELETE")
        && pathname.startsWith("/api/actions/")) {
        const handle = decodeURIComponent(pathname.slice("/api/actions/".length));
        if (handle.length === 0 || handle.includes("/")) throw new Error("NLE Studio Action handle is invalid.");
        sendJson(response, 200, request.method === "DELETE"
          ? studio.cancelAction(handle)
          : studio.observeAction(handle));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/save") {
        sendJson(response, 200, await studio.save());
        return true;
      }
      if (request.method === "POST" && pathname === "/api/reload") {
        const body = record(await optionalJsonBody(request), "NLE reload request");
        if (body.force !== undefined && typeof body.force !== "boolean") {
          throw new Error("NLE reload force option must be a boolean.");
        }
        sendJson(response, 200, await studio.reload(
          body.force === undefined ? undefined : { force: body.force },
        ));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/validate") {
        const raw = await jsonBody(request).catch(() => ({}));
        const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
          ? raw as { readonly composition?: unknown }
          : {};
        sendJson(response, 200, await studio.validate({
          ...(typeof body.composition === "string" && body.composition.trim().length > 0 ? { composition: body.composition.trim() } : {}),
          signal,
        }));
        return true;
      }
      if ((request.method === "GET" || request.method === "HEAD") && pathname.startsWith("/api/resources/")) {
        const token = decodeURIComponent(pathname.slice("/api/resources/".length));
        if (token.length === 0 || token.includes("/")) throw new Error("NLE Studio resource token is invalid.");
        await sendResource(studio.resource(token), request, response);
        return true;
      }
      if (request.method === "GET" && pathname === "/api/preview/segments") {
        sendJson(response, 200, studio.observeSegments());
        return true;
      }
      if (request.method === "POST" && pathname === "/api/preview/lease") {
        const body = record(await jsonBody(request), "Preview lease update");
        await studio.updatePreviewLease({
          ...(typeof body.busy === "boolean" ? { busy: body.busy } : {}),
          ...(body.pressure === "interactive" || body.pressure === "sustained" ? { pressure: body.pressure } : {}),
          ...(typeof body.playheadFrame === "number" ? { playheadFrame: body.playheadFrame } : {}),
          ...(typeof body.cooldownMs === "number" ? { cooldownMs: body.cooldownMs } : {}),
          ...(typeof body.slowFrame === "number" ? { slowFrame: body.slowFrame } : {}),
          ...(typeof body.durationMs === "number" ? { durationMs: body.durationMs } : {}),
          ...(body.action === "clear" ? { action: body.action } : {}),
        });
        response.writeHead(204, { "cache-control": "no-store" }).end();
        return true;
      }
      if ((pathname.startsWith("/api/programme/") || pathname.startsWith("/api/programme-assets/") || pathname.startsWith("/api/programme-segments/") || pathname === "/api/programme-runtime/picture-worker.js") && await sendProgramme(studio, request, response, url, pathname)) return true;
      return false;
    } catch (error) {
      const documentConflict = error instanceof NleDocumentConflict;
      const conflict = documentConflict || error instanceof Error && error.name.includes("RevisionConflict");
      const { message, ...failure } = hypitError(error, "nle", conflict ? "conflict" :
        error instanceof TypeError || error instanceof ReferenceError ? "internal" : "invalid-request");
      sendJson(response, httpStatus(failure.category), {
        ...failure, error: message,
        ...(conflict ? { code: documentConflict ? "document-conflict" : "revision-conflict" } : {}),
      } satisfies NleStudioErrorResponse);
      return true;
    }
  },
  async handleProject({ request, response, namespace, rest, url, signal, session }: NodeApplicationProjectHttpRequest): Promise<boolean> {
    if (namespace !== "nle" || rest !== "/preview" || request.method !== "GET") return false;
    if (!(session instanceof NleStudioProductSession)) {
      const { message, ...failure } = hypitError(
        new Error("Rendered NLE previews require an active NLE Studio session."),
        "nle",
        "unavailable",
      );
      sendJson(response, 503, { ...failure, error: message } satisfies NleStudioErrorResponse);
      return true;
    }
    let parsed: NleStudioRenderedPreviewRequest;
    try {
      parsed = parseRenderedPreviewQuery(url);
    } catch (error) {
      const { message, ...failure } = hypitError(error, "nle", "invalid-request");
      sendJson(response, 400, { ...failure, error: message } satisfies NleStudioErrorResponse);
      return true;
    }
    await sendPreviewBinary(response, signal, () => session.readRenderedPreview(parsed, signal));
    return true;
  },
};

function parseNonNegativePreviewInt(raw: string | null, label: string): number {
  if (raw === null || !/^\d+$/u.test(raw)) {
    throw new Error(`${label} must be a non-negative integer.`);
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a safe non-negative integer.`);
  }
  return value;
}

function parseRenderedPreviewQuery(url: URL): NleStudioRenderedPreviewRequest {
  const params = url.searchParams;
  const kind = params.get("kind");
  const versionParam = params.get("v");
  const version = versionParam !== null && versionParam.length > 0 && versionParam.length <= 512 ? versionParam : undefined;
  if (version === undefined) throw new Error("Rendered NLE preview requires a content version.");
  if (kind === "picture") {
    const targetKind = params.get("target");
    const comp = params.get("comp");
    if (!identity(comp)) throw new Error("Rendered Picture preview requires a valid composition id.");
    const sps = parseNonNegativePreviewInt(params.get("sps") ?? "2", "Picture sampling rate");
    if (!isPicturePreviewRate(sps)) throw new Error("Rendered Picture preview requires a supported sampling rate.");
    const slot = parseNonNegativePreviewInt(params.get("slot"), "Picture preview slot");
    if (targetKind === "composition") {
      return {
        kind: "picture.slot",
        target: { kind: "composition", composition: comp },
        version,
        samplesPerSecond: sps as PicturePreviewRate,
        slot,
      };
    }
    if (targetKind === "component") {
      const item = params.get("item");
      if (!identity(item)) throw new Error("Rendered Component preview requires a valid item id.");
      return {
        kind: "picture.slot",
        target: { kind: "component", composition: comp, item },
        version,
        samplesPerSecond: sps as PicturePreviewRate,
        slot,
      };
    }
    throw new Error("Rendered Picture preview requires target=composition or target=component.");
  }
  if (kind === "audio") {
    const comp = params.get("comp");
    if (!identity(comp)) throw new Error("Rendered Audio preview requires a valid composition id.");
    const spp = parseNonNegativePreviewInt(params.get("spp"), "Waveform resolution");
    if (!isWaveformPreviewResolution(spp)) throw new Error("Rendered Audio preview requires a valid PCM resolution.");
    const block = parseNonNegativePreviewInt(params.get("block"), "Waveform block index");
    return {
      kind: "audio.block",
      target: { kind: "composition", composition: comp },
      version,
      samplesPerPeak: spp,
      block,
    };
  }
  throw new Error("Rendered NLE preview requires kind=picture or kind=audio.");
}

async function sendPreviewBinary(
  response: ServerResponse,
  signal: AbortSignal,
  read: () => Promise<NleStudioRenderedPreviewResult>,
): Promise<void> {
  try {
    const result = await read();
    if (signal.aborted || response.destroyed) return;
    const payload = encodePreviewBlocks(result.blocks);
    response.writeHead(200, {
      "content-type": "application/octet-stream",
      "content-length": payload.byteLength,
      "cache-control": result.immutable ? "public, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
    });
    response.end(payload);
  } catch (error) {
    if (signal.aborted || response.destroyed) return;
    const conflict = error instanceof NleStudioPreviewVersionMismatchError;
    const { message, ...failure } = hypitError(error, "nle", conflict ? "conflict" : "invalid-request");
    sendJson(response, conflict ? 409 : 400, {
      ...failure,
      error: message,
      ...(conflict ? { code: "preview-version-mismatch" } : {}),
    } satisfies NleStudioErrorResponse);
  }
}
