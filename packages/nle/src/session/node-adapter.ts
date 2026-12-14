import type { NleDraftRequest, NleDraftEdit } from "../surface/index.js";
import { spawn } from "node:child_process";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdtemp, rm, stat } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, win32 } from "node:path";
import { pipeline } from "node:stream/promises";
import { serveApplicationEventStream, type NodeApplicationProductAdapter, type NodeApplicationProjectHttpRequest } from "@hypit/application/node";
import { isPicturePreviewRate, isWaveformPreviewResolution, type MediaResource, type PicturePreviewRate } from "@hypit/media";
import { readProjectMediaAssetEdit, readProjectMediaLibraryEdit } from "@hypit/media/asset/service";
import { assertNlePictureCrop, assertNlePictureLayout, nlePictureBlendModes } from "../index.js";
import { NleDocumentConflict } from "../node/index.js";
import type { NleEditingSurfaceCommand } from "../surface/index.js";
import { maximumProjectFontBytes } from "@hypit/project/node";
import { assertExactTemporalValue } from "@hypit/temporal/algebra";
import {
  NleStudioPreviewVersionMismatchError,
  NleStudioProductSession,
  nleStudioProduct,
  readProjectMediaSourcePreview,
  type NleStudioSourcePreviewResult,
} from "./host.js";
import { nleSessionMessage } from "./messages.js";
import { encodePreviewBlocks } from "./preview-wire.js";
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
  NleStudioSourcePreviewRequest,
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
  if (request.kind === "inspector" || request.kind === "component-inputs") {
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
    "inspector" | "component-inputs" | "action" | "timeline-drop" | "media-drop" | "timeline-cuts"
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
  "inspector.invoke": ["item", "section", "collection", "row", "action"],
  "inspector.list": ["item", "section", "collection", "edit"],
  "inspector.curve": ["item", "section", "curve", "edit"],
  "inspector.wheel": ["item", "section", "edit"],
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

function validPictureLayout(value: unknown): boolean {
  try {
    assertNlePictureLayout(value);
    return true;
  } catch {
    return false;
  }
}

function validDropDestination(value: unknown): boolean {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const target = value as Readonly<Record<string, unknown>>;
  return identity(target.track) && Object.keys(target).length === 1
    || target.gap === true && (target.before === undefined || identity(target.before))
      && Object.keys(target).every(key => key === "gap" || key === "before");
}

function operationRequest(value: unknown): NleStudioOperation {
  const request = record(value, "NLE Studio Operation");
  const integer = (entry: unknown, minimum: number) => typeof entry === "number" && Number.isSafeInteger(entry) && entry >= minimum;
  if (!integer(request.expectedProjectRevision, 0)
    || !identity(request.composition)) {
    throw new Error("NLE Studio Operation requires revisions and a Composition.");
  }
  const exact = (entry: unknown, nonnegative = false) => {
    try {
      assertExactTemporalValue(entry as import("@hypit/temporal/algebra").ExactTemporalValue);
      return !nonnegative || BigInt((entry as import("@hypit/temporal/algebra").ExactTemporalValue).ticks) >= 0n;
    } catch { return false; }
  };
  const positiveExact = (entry: unknown) =>
    exact(entry, true) && BigInt((entry as import("@hypit/temporal/algebra").ExactTemporalValue).ticks) > 0n;
  const validAssets = (entry: unknown) => {
    if (entry === undefined) return true;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    return Object.entries(entry).every(([slot, path]) => identity(slot) && identity(path));
  };
  const validAssetPatch = (entry: unknown) => {
    if (entry === undefined) return true;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    return Object.entries(entry).every(([slot, path]) => identity(slot) && (path === null || identity(path)));
  };
  const validBusInputPatch = (entry: unknown) => {
    if (entry === undefined) return true;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    return Object.entries(entry).every(([port, source]) => identity(port) && (source === null || identity(source)));
  };
  const validParamObject = (entry: unknown) =>
    entry === undefined || (typeof entry === "object" && entry !== null && !Array.isArray(entry));
  const validMaskPatch = (entry: unknown) =>
    entry === undefined || entry === null || (typeof entry === "object" && !Array.isArray(entry));
  const validSendsField = (entry: unknown) => entry === undefined || entry === null || (Array.isArray(entry) && entry.every(item => {
    if (item === null || typeof item !== "object" || Array.isArray(item)) return false;
    const send = item as Readonly<Record<string, unknown>>;
    return Object.keys(send).every(key => key === "to" || key === "gain" || key === "animations")
      && identity(send.to)
      && (send.gain === undefined || (typeof send.gain === "number" && Number.isFinite(send.gain) && send.gain >= 0))
      && validParamObject(send.animations);
  }));
  const validCrop = (entry: unknown) => {
    if (entry === undefined || entry === null) return true;
    try { assertNlePictureCrop(entry); return true; } catch { return false; }
  };
  const optionalId = request.id === undefined || identity(request.id);
  const validOfferingOverride = () =>
    validParamObject(request.parameters)
    && (request.name === undefined || (typeof request.name === "string" && request.name.trim().length > 0))
    && validAssets(request.assets);
  const validControlTime = (entry: unknown) => {
    if (entry === undefined) return true;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    const candidate = entry as Readonly<Record<string, unknown>>;
    if ("edge" in candidate) {
      return Object.keys(candidate).length === 3
        && (candidate.edge === "start" || candidate.edge === "end")
        && positiveExact(candidate.duration) && positiveExact(candidate.controlDuration);
    }
    return Object.keys(candidate).every(key => key === "pieces" || key === "controlDuration")
      && Array.isArray(candidate.pieces) && candidate.pieces.length > 0
      && (candidate.controlDuration === undefined || positiveExact(candidate.controlDuration));
  };
  const validActiveRange = (entry: unknown) => {
    if (entry === undefined) return true;
    if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
    const candidate = entry as Readonly<Record<string, unknown>>;
    return Object.keys(candidate).length === 2 && exact(candidate.start, true) && exact(candidate.end, true);
  };
  const exactDuration = request.duration === undefined || positiveExact(request.duration);
  const currentFields = (...fields: readonly string[]) => Object.keys(request).every(key =>
    ["kind", "expectedProjectRevision", "composition", ...fields].includes(key));
  const items = Array.isArray(request.items) && request.items.every(identity) ? request.items : undefined;
  const tracks = Array.isArray(request.tracks) && request.tracks.every(identity) ? request.tracks : undefined;
  const track = request.track === undefined || identity(request.track);
  const placement = track && exact(request.at, true);
  const hasInsertTracks = Array.isArray(request.insertTracks) && request.insertTracks.length > 0 && request.insertTracks.every(identity);
  const insertion = request.insertTracks === undefined || (identity(request.track) && hasInsertTracks);
  const duration = request.durationFrames === undefined || integer(request.durationFrames, 1);
  const durationPair = duration && exactDuration && !(request.durationFrames !== undefined && request.duration !== undefined);
  const offering = identity(request.package) && identity(request.offering);
  const before = request.before === undefined || identity(request.before);
  const process = identity(request.item) && identity(request.process) && (request.medium === "picture" || request.medium === "audio");
  const timedFields = ["at", "durationFrames", "track"];
  let valid: boolean;
  switch (request.kind) {
    case "timeline.drop": {
      const target = record(request.target, "NLE Studio Timeline drop target");
      const location = target.kind === "track"
        ? identity(target.track) && Object.keys(target).length === 2
        : target.kind === "gap" && (target.before === undefined || identity(target.before))
          && Object.keys(target).every(key => key === "kind" || key === "before");
      const alignment = request.alignment === undefined ? undefined : record(request.alignment, "NLE Studio Timeline edge alignment");
      valid = currentFields("anchor", "items", "delta", "target", "alignment")
        && identity(request.anchor) && items?.includes(request.anchor) === true
        && exact(request.delta) && location
        && (alignment === undefined || target.kind === "track" && Object.keys(alignment).length === 3
          && identity(alignment.item) && identity(alignment.neighbor) && (alignment.edge === "start" || alignment.edge === "end"));
      break;
    }
    case "track-lock.set":
      valid = currentFields("track", "locked") && identity(request.track) && typeof request.locked === "boolean";
      break;
    case "track-layout-link.set":
      valid = currentFields("track", "linked") && identity(request.track) && typeof request.linked === "boolean";
      break;
    case "timeline.track-reorder":
      valid = currentFields("track", "before") && identity(request.track) && before;
      break;
    case "timeline.trim":
      valid = currentFields("items", "edge", "at") && items !== undefined && items.length > 0 && exact(request.at, true)
        && (request.edge === "start" || request.edge === "end");
      break;
    case "timeline.slip":
      valid = currentFields("item", "delta") && identity(request.item) && exact(request.delta);
      break;
    case "timeline.retime": {
      const rate = record(request.rate, "NLE Studio source rate");
      valid = currentFields("item", "rate") && identity(request.item) && Object.keys(rate).length === 2
        && Number.isSafeInteger(rate.numerator) && rate.numerator !== 0 && integer(rate.denominator, 1);
      break;
    }
    case "timeline.speed-curve":
      valid = currentFields("item", "points") && identity(request.item)
        && Array.isArray(request.points) && request.points.length >= 2 && request.points.every(value => {
          const point = record(value, "NLE Studio speed curve point");
          const rate = record(point.rate, "NLE Studio curve rate");
          assertExactTemporalValue(point.source as Parameters<typeof assertExactTemporalValue>[0], "NLE Studio curve source");
          return Object.keys(point).length === 2 && Object.keys(rate).length === 2
            && integer(rate.numerator, 1) && integer(rate.denominator, 1);
        });
      break;
    case "timeline.roll":
      valid = currentFields("left", "right", "at") && identity(request.left) && identity(request.right)
        && request.left !== request.right && exact(request.at, true);
      break;
    case "timeline.ripple-trim":
      valid = currentFields("item", "tracks", "at") && identity(request.item)
        && tracks !== undefined && tracks.length > 0 && exact(request.at, true);
      break;
    case "timeline.split":
      valid = currentFields("items", "at") && items !== undefined && items.length > 0 && exact(request.at, true);
      break;
    case "timeline.remove":
    case "clipboard.copy":
    case "clipboard.cut":
      valid = currentFields("items") && items !== undefined && items.length > 0;
      break;
    case "timeline.ripple-remove":
      valid = currentFields("items", "tracks") && items !== undefined && items.length > 0
        && tracks !== undefined && tracks.length > 0;
      break;
    case "timeline.close-gap":
      valid = currentFields("tracks", "at") && tracks !== undefined && tracks.length > 0 && exact(request.at, true);
      break;
    case "clipboard.paste":
      valid = currentFields("at") && exact(request.at, true);
      break;
    case "media.drop":
      valid = currentFields("media", "at", "target") && identity(request.media)
        && exact(request.at, true) && validDropDestination(request.target);
      break;
    case "media.place-on-new-tracks":
      valid = currentFields("media", "at") && exact(request.at, true)
        && Array.isArray(request.media) && request.media.length > 0 && request.media.every(identity);
      break;
    case "media.materialize":
      valid = currentFields("id", "media", "layout", "insertTracks", ...timedFields) && optionalId && placement && duration && insertion
        && identity(request.media)
        && (request.layout === undefined || validPictureLayout(request.layout));
      break;
    case "media.replace":
      valid = currentFields("item", "media", "fit", "sourceStart", "includeGroup")
        && identity(request.item) && identity(request.media)
        && (request.fit === undefined || ["trim", "stretch", "error"].includes(String(request.fit)))
        && (request.sourceStart === undefined || ["zero", "preserve"].includes(String(request.sourceStart)))
        && (request.includeGroup === undefined || typeof request.includeGroup === "boolean");
      break;
    case "attributes.paste": {
      const allowedFields = ["layout", "crop", "opacity", "blendMode", "pictureProcesses", "audioProcesses", "retime"];
      valid = currentFields("source", "targets", "fields", "processMode")
        && identity(request.source)
        && Array.isArray(request.targets) && request.targets.length > 0 && request.targets.every(identity)
        && Array.isArray(request.fields) && request.fields.length > 0 && request.fields.every(f => allowedFields.includes(String(f)))
        && (request.processMode === undefined || request.processMode === "replace" || request.processMode === "append");
      break;
    }
    case "item.patch":
      valid = currentFields("item", "name", "enabled", "layout", "crop", "opacity", "blendMode", "gain", "pan", "parameters", "assets", "mask")
        && identity(request.item)
        && (request.name === undefined || request.name === null || typeof request.name === "string")
        && (request.enabled === undefined || typeof request.enabled === "boolean")
        && (request.layout === undefined || validPictureLayout(request.layout))
        && validCrop(request.crop)
        && (request.opacity === undefined || request.opacity === null || (typeof request.opacity === "number" && Number.isFinite(request.opacity) && request.opacity >= 0 && request.opacity <= 1))
        && (request.blendMode === undefined || request.blendMode === null || (nlePictureBlendModes as readonly string[]).includes(String(request.blendMode)))
        && (request.gain === undefined || request.gain === null || (typeof request.gain === "number" && Number.isFinite(request.gain) && request.gain >= 0))
        && (request.pan === undefined || request.pan === null || (typeof request.pan === "number" && Number.isFinite(request.pan) && request.pan >= -1 && request.pan <= 1))
        && validParamObject(request.parameters)
        && validAssetPatch(request.assets)
        && validMaskPatch(request.mask);
      break;
    case "timeline.rate-stretch":
      valid = currentFields("item", "edge", "at", "includeGroup")
        && identity(request.item)
        && (request.edge === "start" || request.edge === "end")
        && exact(request.at, true)
        && (request.includeGroup === undefined || typeof request.includeGroup === "boolean");
      break;
    case "timeline.slide":
      valid = currentFields("item", "delta") && identity(request.item) && exact(request.delta);
      break;
    case "item.setEnabled":
      valid = currentFields("item", "enabled")
        && identity(request.item)
        && typeof request.enabled === "boolean";
      break;
    case "track.create": {
      const pictureRoles = ["picture", "text", "subtitle", "sticker", "shape", "component", "filter", "effect"];
      if (request.trackKind === "audio") {
        valid = currentFields("id", "trackKind", "name", "before", "audioBus", "gain", "pan")
          && optionalId && before
          && (request.name === undefined || (typeof request.name === "string" && request.name.trim().length > 0))
          && (request.audioBus === undefined || identity(request.audioBus))
          && (request.gain === undefined || (typeof request.gain === "number" && Number.isFinite(request.gain) && request.gain >= 0))
          && (request.pan === undefined || (typeof request.pan === "number" && Number.isFinite(request.pan) && request.pan >= -1 && request.pan <= 1));
      } else {
        valid = currentFields("id", "trackKind", "role", "name", "before")
          && optionalId && before
          && request.trackKind === "picture"
          && pictureRoles.includes(String(request.role))
          && (request.name === undefined || (typeof request.name === "string" && request.name.trim().length > 0));
      }
      break;
    }
    case "track.update":
      valid = currentFields("track", "name", "enabled", "gain", "pan", "animations", "audioBus", "sends")
        && identity(request.track)
        && (request.name === undefined || request.name === null || typeof request.name === "string")
        && (request.enabled === undefined || typeof request.enabled === "boolean")
        && (request.gain === undefined || request.gain === null || (typeof request.gain === "number" && Number.isFinite(request.gain) && request.gain >= 0))
        && (request.pan === undefined || request.pan === null || (typeof request.pan === "number" && Number.isFinite(request.pan) && request.pan >= -1 && request.pan <= 1))
        && (request.animations === undefined || request.animations === null || validParamObject(request.animations))
        && (request.audioBus === undefined || request.audioBus === null || identity(request.audioBus))
        && validSendsField(request.sends);
      break;
    case "track.remove":
      valid = currentFields("track") && identity(request.track);
      break;
    case "composition.create":
      valid = currentFields("id", "name", "width", "height", "before")
        && optionalId && before
        && typeof request.name === "string" && request.name.trim().length > 0
        && (request.width === undefined || integer(request.width, 2))
        && (request.height === undefined || integer(request.height, 2));
      break;
    case "composition.update": {
      const canvas = request.canvas !== null && typeof request.canvas === "object" && !Array.isArray(request.canvas)
        ? request.canvas as Readonly<Record<string, unknown>> : undefined;
      valid = currentFields("target", "name", "canvas")
        && (request.target === undefined || identity(request.target))
        && (request.name === undefined || (typeof request.name === "string" && request.name.trim().length > 0))
        && (request.canvas === undefined
          || (canvas !== undefined && Object.keys(canvas).length === 2
            && integer(canvas.width, 2) && integer(canvas.height, 2)))
        && (request.name !== undefined || request.canvas !== undefined);
      break;
    }
    case "composition.move":
      valid = currentFields("target", "before") && identity(request.target) && before;
      break;
    case "composition.remove":
      valid = currentFields("target") && identity(request.target);
      break;
    case "project.update": {
      const rate = request.editRate !== null && typeof request.editRate === "object" && !Array.isArray(request.editRate)
        ? request.editRate as Readonly<Record<string, unknown>> : undefined;
      valid = currentFields("name", "rootComposition", "editRate")
        && (request.name === undefined || (typeof request.name === "string" && request.name.trim().length > 0))
        && (request.rootComposition === undefined || identity(request.rootComposition))
        && (request.editRate === undefined
          || (rate !== undefined && Object.keys(rate).length === 2
            && integer(rate.numerator, 1) && integer(rate.denominator, 1)))
        && (request.name !== undefined || request.rootComposition !== undefined || request.editRate !== undefined);
      break;
    }
    case "group.link":
      valid = currentFields("id", "items") && optionalId && items !== undefined && items.length >= 2;
      break;
    case "group.unlink":
      valid = currentFields("group", "items") && identity(request.group)
        && (request.items === undefined || (items !== undefined && items.length > 0));
      break;
    case "parameter-record.create": {
      const comp = request.component !== null && typeof request.component === "object" && !Array.isArray(request.component)
        ? request.component as Record<string, unknown> : undefined;
      valid = currentFields("id", "name", "target", "component", "group", "parameters")
        && optionalId
        && typeof request.name === "string" && request.name.trim().length > 0
        && (request.target === undefined || request.target === "component" || request.target === "operator")
        && comp !== undefined && Object.keys(comp).length === 2
        && typeof comp.package === "string" && comp.package.length > 0
        && typeof comp.symbol === "string" && comp.symbol.length > 0
        && identity(request.group)
        && request.parameters !== null && typeof request.parameters === "object" && !Array.isArray(request.parameters)
        && Object.keys(request.parameters).length > 0;
      break;
    }
    case "parameter-record.update":
      valid = currentFields("record", "parameters", "merge")
        && identity(request.record)
        && request.parameters !== null && typeof request.parameters === "object" && !Array.isArray(request.parameters)
        && Object.keys(request.parameters).length > 0
        && (request.merge === undefined || typeof request.merge === "boolean");
      break;
    case "parameter-record.rename":
      valid = currentFields("record", "name")
        && identity(request.record)
        && typeof request.name === "string" && request.name.trim().length > 0;
      break;
    case "parameter-record.remove":
      valid = currentFields("record") && identity(request.record);
      break;
    case "media.freeze":
      valid = currentFields("item", "at", "durationFrames") && identity(request.item)
        && exact(request.at, true) && duration;
      break;
    case "component.materialize": {
      valid = currentFields("id", "package", "offering", "assets", "insertTracks", "at", "durationFrames", "duration", "layout", "target", "parameters", "parameterRefs", "replaceParameters", "name")
        && optionalId && exact(request.at, true) && durationPair && offering
        && (request.target === undefined || validDropDestination(request.target))
        && validOfferingOverride()
        && (request.layout === undefined || validPictureLayout(request.layout))
        && (request.replaceParameters === undefined || typeof request.replaceParameters === "boolean")
        && (request.parameterRefs === undefined || (Array.isArray(request.parameterRefs)
          && request.parameterRefs.every(identity)
          && new Set(request.parameterRefs).size === request.parameterRefs.length))
        && (request.insertTracks === undefined || (hasInsertTracks && request.target !== undefined
          && identity(record(request.target, "NLE Studio Component target").track)));
      break;
    }
    case "adjust.materialize": {
      valid = currentFields("id", "package", "offering", "at", "durationFrames", "duration", "mask", "controlTime", "target", "parameters", "name", "assets")
        && optionalId && exact(request.at, true) && durationPair && offering
        && (request.target === undefined || validDropDestination(request.target))
        && validOfferingOverride() && validParamObject(request.mask) && validControlTime(request.controlTime);
      break;
    }
    case "process.materialize": {
      valid = currentFields("id", "package", "offering", "items", "before", "parameters", "name", "assets", "mask", "controlTime", "activeRange")
        && optionalId && offering && validOfferingOverride() && before
        && validParamObject(request.mask) && validControlTime(request.controlTime) && validActiveRange(request.activeRange)
        && items !== undefined && items.length > 0 && new Set(items).size === items.length
        && (request.before === undefined || items.length === 1);
      break;
    }
    case "process.enable":
      valid = currentFields("item", "medium", "process", "enabled") && process && typeof request.enabled === "boolean";
      break;
    case "process.update":
      valid = currentFields("item", "medium", "process", "enabled", "parameters", "assets", "mask") && process
        && (request.enabled === undefined || typeof request.enabled === "boolean")
        && validParamObject(request.parameters) && validAssetPatch(request.assets) && validMaskPatch(request.mask);
      break;
    case "process.move":
      valid = currentFields("item", "medium", "process", "before") && process && before;
      break;
    case "process.remove":
      valid = currentFields("item", "medium", "process") && process;
      break;
    case "process.timing":
      valid = process && (request.edge === "mapping"
        ? currentFields("item", "medium", "process", "edge")
        : (request.edge === "start" || request.edge === "end")
          && currentFields("item", "medium", "process", "edge", "durationFrames") && duration);
      break;
    case "track-process.materialize":
      valid = currentFields("id", "package", "offering", "track", "before", "parameters", "name", "assets")
        && optionalId && offering && validOfferingOverride() && identity(request.track) && before;
      break;
    case "track-process.enable":
      valid = currentFields("track", "process", "enabled") && identity(request.track) && identity(request.process)
        && typeof request.enabled === "boolean";
      break;
    case "track-process.update":
      valid = currentFields("track", "process", "enabled", "parameters", "assets")
        && identity(request.track) && identity(request.process)
        && (request.enabled === undefined || typeof request.enabled === "boolean")
        && validParamObject(request.parameters) && validAssetPatch(request.assets);
      break;
    case "track-process.move":
      valid = currentFields("track", "process", "before") && identity(request.track) && identity(request.process) && before;
      break;
    case "track-process.remove":
      valid = currentFields("track", "process") && identity(request.track) && identity(request.process);
      break;
    case "bus-process.materialize":
      valid = currentFields("id", "package", "offering", "bus", "before", "parameters", "name", "assets")
        && optionalId && offering && validOfferingOverride() && identity(request.bus) && before;
      break;
    case "bus-process.enable":
      valid = currentFields("bus", "process", "enabled") && identity(request.bus) && identity(request.process)
        && typeof request.enabled === "boolean";
      break;
    case "bus-process.update":
      valid = currentFields("bus", "process", "enabled", "parameters", "assets", "busInputs")
        && identity(request.bus) && identity(request.process)
        && (request.enabled === undefined || typeof request.enabled === "boolean")
        && validParamObject(request.parameters) && validAssetPatch(request.assets) && validBusInputPatch(request.busInputs);
      break;
    case "bus-process.move":
      valid = currentFields("bus", "process", "before") && identity(request.bus) && identity(request.process) && before;
      break;
    case "bus-process.remove":
      valid = currentFields("bus", "process") && identity(request.bus) && identity(request.process);
      break;
    case "bus-process.input":
      valid = currentFields("bus", "process", "port", "source") && identity(request.bus) && identity(request.process)
        && identity(request.port) && (request.source === null || identity(request.source));
      break;
    case "audio-bus.create":
      valid = currentFields("id", "name", "output") && optionalId && typeof request.name === "string" && request.name.trim().length > 0
        && (request.output === undefined || identity(request.output));
      break;
    case "audio-bus.update": {
      valid = currentFields("bus", "name", "enabled", "gain", "pan", "animations", "output", "sends") && identity(request.bus)
        && (request.name === undefined || (typeof request.name === "string" && request.name.trim().length > 0))
        && (request.enabled === undefined || typeof request.enabled === "boolean")
        && (request.gain === undefined || request.gain === null || (typeof request.gain === "number" && Number.isFinite(request.gain) && request.gain >= 0))
        && (request.pan === undefined || request.pan === null || (typeof request.pan === "number" && Number.isFinite(request.pan) && request.pan >= -1 && request.pan <= 1))
        && (request.animations === undefined || request.animations === null || validParamObject(request.animations))
        && (request.output === undefined || request.output === null || identity(request.output))
        && validSendsField(request.sends);
      break;
    }
    case "audio-bus.remove":
      valid = currentFields("bus") && identity(request.bus);
      break;
    case "transition.materialize": {
      const validAudioCrossfade = (entry: unknown) => {
        if (entry === undefined || typeof entry === "boolean") return true;
        if (entry === null || typeof entry !== "object" || Array.isArray(entry)) return false;
        const cfg = entry as Readonly<Record<string, unknown>>;
        return Object.keys(cfg).every(key => key === "durationFrames" || key === "duration" || key === "curve")
          && (cfg.durationFrames === undefined || integer(cfg.durationFrames, 1))
          && (cfg.duration === undefined || positiveExact(cfg.duration))
          && !(cfg.durationFrames !== undefined && cfg.duration !== undefined)
          && (cfg.curve === undefined || cfg.curve === "equal-power" || cfg.curve === "linear");
      };
      valid = durationPair && offering && validOfferingOverride() && validAudioCrossfade(request.audioCrossfade) && (
        currentFields("package", "offering", "items", "durationFrames", "duration", "parameters", "name", "assets", "audioCrossfade") && items?.length === 2 && items[0] !== items[1]
        || currentFields("package", "offering", "track", "at", "durationFrames", "duration", "parameters", "name", "assets", "audioCrossfade") && identity(request.track) && placement
      );
      break;
    }
    case "transition.replace": {
      valid = currentFields("package", "offering", "transition", "durationFrames", "duration", "parameters", "name", "assets")
        && offering && validOfferingOverride() && durationPair && identity(request.transition);
      break;
    }
    case "transition.enable":
      valid = currentFields("transition", "enabled") && identity(request.transition) && typeof request.enabled === "boolean";
      break;
    case "transition.resize":
      valid = currentFields("transition", "duration") && identity(request.transition) && positiveExact(request.duration);
      break;
    case "transition.remove":
      valid = currentFields("transition") && identity(request.transition);
      break;
    case "crossfade.add": {
      const validCurve = request.curve === undefined || request.curve === "equal-power" || request.curve === "linear";
      valid = optionalId && durationPair && validCurve && (
        currentFields("id", "items", "durationFrames", "duration", "curve") && items?.length === 2 && items[0] !== items[1]
        || currentFields("id", "track", "at", "durationFrames", "duration", "curve") && identity(request.track) && placement
      );
      break;
    }
    case "crossfade.update":
      valid = currentFields("crossfade", "durationFrames", "duration", "curve", "enabled")
        && identity(request.crossfade)
        && durationPair
        && (request.curve === undefined || request.curve === "equal-power" || request.curve === "linear")
        && (request.enabled === undefined || typeof request.enabled === "boolean");
      break;
    case "crossfade.remove":
      valid = currentFields("crossfade") && identity(request.crossfade);
      break;
    case "composition.materialize":
      valid = currentFields("source", "at", "track", "insertTracks") && placement && insertion && identity(request.source);
      break;
    case "composition.compound":
      valid = currentFields("items", "name") && items !== undefined && items.length > 0
        && typeof request.name === "string" && request.name.trim().length > 0;
      break;
    case "composition.duplicate":
      valid = currentFields("source") && identity(request.source);
      break;
    case "composition.make-unique":
    case "composition.explode":
      valid = currentFields("item") && identity(request.item);
      break;
    case "composition.select":
      valid = currentFields("target") && identity(request.target);
      break;
    case "composition.enter":
      valid = currentFields("item", "at") && identity(request.item) && exact(request.at, true);
      break;
    case "composition.return":
      valid = currentFields();
      break;
    case "component-media.bind":
      valid = currentFields("item", "slot", "media") && identity(request.item) && identity(request.slot) && identity(request.media);
      break;
    case "component-media.unbind":
      valid = currentFields("item", "slot") && identity(request.item) && identity(request.slot);
      break;
    default:
      throw new Error("NLE Studio Operation kind is invalid.");
  }
  if (!valid) throw new Error(`NLE Studio ${request.kind} fields are invalid.`);
  return request as NleStudioOperation;
}

function applyRequest(value: unknown): NleStudioApplyRequest {
  const body = record(value, "NLE apply request");
  const allowed = ["composition", "expectedProjectRevision", "dryRun", "save", "operations"];
  if (!Object.keys(body).every(key => allowed.includes(key))
    || (body.composition !== undefined && !identity(body.composition))
    || (body.expectedProjectRevision !== undefined && (typeof body.expectedProjectRevision !== "number"
      || !Number.isSafeInteger(body.expectedProjectRevision) || body.expectedProjectRevision < 0))
    || (body.dryRun !== undefined && typeof body.dryRun !== "boolean")
    || (body.save !== undefined && typeof body.save !== "boolean")
    || !Array.isArray(body.operations) || body.operations.length === 0) {
    throw new Error("NLE apply request requires a non-empty operations array.");
  }
  const validated: NleStudioBatchStep[] = body.operations.map((entry, idx) => {
    const step = record(entry, `NLE apply step ${idx}`);
    if (step.kind === "project.transact") {
      if (!Object.keys(step).every(key => key === "kind" || key === "commands") || !Array.isArray(step.commands)) {
        throw new Error(`NLE apply step ${idx} (project.transact) requires a commands array.`);
      }
      return step as NleStudioBatchStep;
    }
    const comp = step.composition === undefined ? (body.composition ?? "__batch__") : step.composition;
    operationRequest({ ...step, composition: comp, expectedProjectRevision: 0 });
    return step as NleStudioBatchStep;
  });
  return {
    ...(body.composition === undefined ? {} : { composition: body.composition as string }),
    ...(body.expectedProjectRevision === undefined ? {} : { expectedProjectRevision: body.expectedProjectRevision as number }),
    ...(body.dryRun === undefined ? {} : { dryRun: body.dryRun as boolean }),
    ...(body.save === undefined ? {} : { save: body.save as boolean }),
    operations: validated,
  };
}

function undoRequest(value: unknown): NleStudioUndoRequest {
  const body = record(value, "NLE undo/redo request");
  if (!Object.keys(body).every(key => key === "steps" || key === "save")
    || (body.steps !== undefined && (typeof body.steps !== "number" || !Number.isSafeInteger(body.steps) || body.steps < 1))
    || (body.save !== undefined && typeof body.save !== "boolean")) {
    throw new Error("NLE undo/redo request fields are invalid.");
  }
  return {
    ...(body.steps === undefined ? {} : { steps: body.steps as number }),
    ...(body.save === undefined ? {} : { save: body.save as boolean }),
  };
}

function inspectRequest(value: unknown): NleStudioInspectRequest {
  const body = record(value, "NLE inspect request");
  const mode = body.mode ?? "overview";
  const comp = body.composition;
  if (comp !== undefined && !identity(comp)) throw new Error("NLE inspect composition is invalid.");
  const compField = comp === undefined ? {} : { composition: comp as string };
  if (mode === "overview" || mode === "mix" || mode === "catalog") {
    if (!Object.keys(body).every(key => key === "mode" || key === "composition")) {
      throw new Error(`NLE inspect mode "${mode}" has unexpected fields.`);
    }
    return { mode, ...compField };
  }
  if (mode === "item") {
    if (!Object.keys(body).every(key => key === "mode" || key === "composition" || key === "item") || !identity(body.item)) {
      throw new Error("NLE inspect item mode requires an item id.");
    }
    return { mode: "item", item: body.item as string, ...compField };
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
  if (!fields(request, "kind", "expectedProjectRevision", "destination", "profile", "composition", "range", "renderer")
    || !identity(request.destination) || !renderer(request.renderer)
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
  const validAudioFormats = ["wav-16", "wav-24", "mp3", "aac", "flac"];
  const validVideoFormats = ["mp4", "mov-prores4444", "webm-vp9"];
  if ("picture" in profile) {
    const picture = record(profile.picture, "NLE Studio delivery Picture profile");
    const rate = record(picture.frameRate, "NLE Studio delivery frame rate");
    const audio = profile.audio === undefined ? undefined : record(profile.audio, "NLE Studio delivery Audio profile");
    if (!fields(profile, "picture", "audio")
      || !fields(picture, "width", "height", "frameRate", "background", "quality", "alpha", "format")
      || !integer(picture.width, 2) || !integer(picture.height, 2)
      || typeof picture.background !== "string" || !/^#[a-f0-9]{6}$/iu.test(picture.background)
      || !["draft", "standard", "high"].includes(String(picture.quality))
      || (picture.alpha !== undefined && picture.alpha !== "opaque" && picture.alpha !== "straight")
      || (picture.format !== undefined && !validVideoFormats.includes(String(picture.format)))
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
    || !validAudioFormats.includes(String(audio.format))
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

export function revealFileInFolderSpawnSpec(
  filePath: string,
  fileExists: boolean,
  platform: NodeJS.Platform = process.platform,
): {
  readonly command: string;
  readonly args: readonly string[];
  readonly windowsVerbatimArguments?: boolean;
} {
  if (platform === "darwin") {
    return {
      command: "open",
      args: fileExists ? ["-R", filePath] : [dirname(filePath)],
    };
  }
  if (platform === "win32") {
    if (fileExists) {
      const normalized = win32.resolve(filePath);
      return {
        command: "explorer.exe",
        args: [`/select,"${normalized}"`],
        windowsVerbatimArguments: true,
      };
    }
    return {
      command: "explorer.exe",
      args: [win32.resolve(dirname(filePath))],
    };
  }
  return {
    command: "xdg-open",
    args: [dirname(filePath)],
  };
}

async function revealFileInFolder(filePath: string): Promise<void> {
  const folderPath = dirname(filePath);
  const fileExists = await stat(filePath).then(info => info.isFile(), () => false);
  if (!fileExists) {
    const folderExists = await stat(folderPath).then(info => info.isDirectory(), () => false);
    if (!folderExists) throw new Error("Exported output folder does not exist.");
  }
  const spec = revealFileInFolderSpawnSpec(filePath, fileExists);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(spec.command, spec.args, {
      detached: true,
      stdio: "ignore",
      windowsHide: false,
      ...(spec.windowsVerbatimArguments === true ? { windowsVerbatimArguments: true } : {}),
    });
    child.once("error", error => reject(error));
    child.once("spawn", () => {
      child.unref();
      resolve();
    });
  });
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
  if (request.method === "GET" && route === "update.json") {
    response.setHeader("access-control-allow-origin", "*");
    sendJson(response, 200, await programme.update(generation, url.searchParams.get("base") ?? "", Number(url.searchParams.get("revision")), url.searchParams.get("window") ?? "", Number(url.searchParams.get("frame"))));
    return true;
  }
  if (request.method === "GET" && route === "prepare-window") {
    response.setHeader("access-control-allow-origin", "*");
    await programme.prepareWindow(generation, Number(url.searchParams.get("frame")));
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
  if (request.method === "GET" && route === "index.html") {
    const assets = new URL("../../programme-assets/", url).href;
    const segments = new URL("../../programme-segments/", url).href;
    const programmeRoot = new URL("../", url).href;
    let html: string;
    try { html = await programme.document(generation, Number(url.searchParams.get("frame"))); }
    catch (error) {
      const message = JSON.stringify(error instanceof Error ? error.message : String(error)).replaceAll("<", "\\u003c");
      html = `<!doctype html><script>addEventListener('message',event=>{
        if(event.source===parent&&event.origin===location.origin&&event.data?.kind==='programme-seek'
          &&event.data.generation===${JSON.stringify(generation)})parent.postMessage({
            kind:'programme-error',generation:event.data.generation,sequence:event.data.sequence,message:${message}
          },location.origin);
      });</script>`;
    }
    response.writeHead(200, {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `sandbox allow-scripts; default-src 'none'; frame-ancestors 'self'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src ${assets} data: blob:; font-src ${assets} data:; media-src ${assets}; connect-src ${assets} ${segments} ${programmeRoot}`,
    }).end(html);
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
  const picture = /^windows\/([0-9]+-[0-9]+)\/source\/([a-zA-Z0-9._:-]+)\/([0-9]+)\.png$/u.exec(route);
  if (request.method === "GET" && picture !== null) {
    response.setHeader("access-control-allow-origin", "*");
    const frame = Number(picture[3]);
    if (!Number.isSafeInteger(frame)) throw new Error("Invalid Programme Picture frame.");
    const controller = new AbortController();
    const abort = () => controller.abort();
    response.once("close", abort);
    try {
      const bytes = await programme.sourceFrame(generation, picture[1]!, picture[2]!, frame, controller.signal);
      response.writeHead(200, {
        "content-type": "image/png", "content-length": bytes.byteLength,
        "cache-control": "no-store", "access-control-allow-origin": "*",
      }).end(bytes);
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

function parseNonNegativeInt(raw: string | null, label: string): number {
  if (raw === null || !/^\d+$/u.test(raw)) throw new Error(`${label} must be a non-negative integer.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0) throw new Error(`${label} must be a safe non-negative integer.`);
  return value;
}

function parsePreviewQuery(url: URL): NleStudioSourcePreviewRequest {
  const params = url.searchParams;
  const kind = params.get("kind");
  const versionParam = params.get("v");
  const version = versionParam !== null && versionParam.length > 0 && versionParam.length <= 512 ? versionParam : undefined;
  if (kind === "media") {
    const preset = params.get("preset");
    const media = params.get("media");
    if (!identity(media)) throw new Error("Media preview requires a valid media path.");
    if (preset === "filmstrip") {
      const sps = parseNonNegativeInt(params.get("sps") ?? "2", "Filmstrip sampling rate");
      if (!isPicturePreviewRate(sps)) throw new Error("Media filmstrip preview requires a supported sampling rate.");
      const block = parseNonNegativeInt(params.get("block"), "Filmstrip block index");
      return {
        kind: "media.filmstrip",
        media,
        ...(version === undefined ? {} : { version }),
        samplesPerSecond: sps as PicturePreviewRate,
        block,
      };
    }
    if (preset === "waveform") {
      const spp = parseNonNegativeInt(params.get("spp"), "Waveform resolution");
      if (!isWaveformPreviewResolution(spp)) throw new Error("Media waveform preview requires a valid PCM resolution.");
      const block = parseNonNegativeInt(params.get("block"), "Waveform block index");
      return {
        kind: "media.waveform",
        media,
        ...(version === undefined ? {} : { version }),
        samplesPerPeak: spp,
        block,
      };
    }
    throw new Error("Media preview requires preset=filmstrip or preset=waveform.");
  }
  if (kind === "picture") {
    if (version === undefined) throw new Error("Rendered Picture preview requires a content version.");
    const targetKind = params.get("target");
    const comp = params.get("comp");
    if (!identity(comp)) throw new Error("Rendered Picture preview requires a valid composition id.");
    const sps = parseNonNegativeInt(params.get("sps") ?? "2", "Picture sampling rate");
    if (!isPicturePreviewRate(sps)) throw new Error("Rendered Picture preview requires a supported sampling rate.");
    const slot = parseNonNegativeInt(params.get("slot"), "Picture preview slot");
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
    if (version === undefined) throw new Error("Rendered Audio preview requires a content version.");
    const comp = params.get("comp");
    if (!identity(comp)) throw new Error("Rendered Audio preview requires a valid composition id.");
    const spp = parseNonNegativeInt(params.get("spp"), "Waveform resolution");
    if (!isWaveformPreviewResolution(spp)) throw new Error("Rendered Audio preview requires a valid PCM resolution.");
    const block = parseNonNegativeInt(params.get("block"), "Waveform block index");
    return {
      kind: "audio.block",
      target: { kind: "composition", composition: comp },
      version,
      samplesPerPeak: spp,
      block,
    };
  }
  throw new Error("Preview request requires kind=media, kind=picture, or kind=audio.");
}

async function sendPreviewBinary(
  response: ServerResponse,
  signal: AbortSignal,
  read: () => Promise<NleStudioSourcePreviewResult>,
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
    const status = error instanceof NleStudioPreviewVersionMismatchError ? 409 : 400;
    sendJson(response, status, {
      error: error instanceof Error ? error.message : String(error),
    } satisfies NleStudioErrorResponse);
  }
}

// The sandboxed programme document has an opaque origin and no Application credentials; its generation and
// content-key addresses authorize only the programme bytes they name.
const programmeCapabilityRoute = /^\/api\/(?:programme\/[0-9a-f-]{36}\/.+|programme-assets\/[a-f0-9]{64}|programme-segments\/[a-f0-9]{32}\.mp4)$/u;

export const nleStudioNodeProductAdapter: NodeApplicationProductAdapter = {
  product: nleStudioProduct,
  capabilityRoute: pathname => programmeCapabilityRoute.test(pathname),
  async handleProject({ request, response, namespace, rest, url, signal, session, openProject }: NodeApplicationProjectHttpRequest) {
    if (namespace !== "previews" || rest !== "" || request.method !== "GET") return false;
    let parsed: NleStudioSourcePreviewRequest;
    try {
      parsed = parsePreviewQuery(url);
    } catch (error) {
      sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) } satisfies NleStudioErrorResponse);
      return true;
    }
    if (session instanceof NleStudioProductSession) {
      await sendPreviewBinary(response, signal, () => session.readSourcePreview(parsed, signal));
      return true;
    }
    if (parsed.kind === "media.filmstrip" || parsed.kind === "media.waveform") {
      await sendPreviewBinary(response, signal, async () => {
        const lease = await openProject();
        try {
          return await readProjectMediaSourcePreview(lease.host, parsed, signal);
        } finally {
          await lease.close().catch(() => undefined);
        }
      });
      return true;
    }
    sendJson(response, 503, { error: "NLE Studio Session is not open for rendered previews." } satisfies NleStudioErrorResponse);
    return true;
  },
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
        const raw = await jsonBody(request).catch(() => ({}));
        sendJson(response, 200, await studio.undoRedo("undo", undoRequest(raw)));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/redo") {
        const raw = await jsonBody(request).catch(() => ({}));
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
      if (pathname === "/api/feedback" && (request.method === "GET" || request.method === "POST")) {
        const composition = url.searchParams.get("composition") ?? "";
        const edit = request.method === "POST" ? record(await jsonBody(request), "Feedback edit") : undefined;
        sendJson(response, 200, await studio.reviewComments(composition, edit));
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
      if (request.method === "GET" && pathname === "/api/previews") {
        let parsed: NleStudioSourcePreviewRequest;
        try {
          parsed = parsePreviewQuery(url);
        } catch (error) {
          sendJson(response, 400, { error: error instanceof Error ? error.message : String(error) } satisfies NleStudioErrorResponse);
          return true;
        }
        const disconnected = new AbortController();
        response.once("close", () => disconnected.abort());
        const previewSignal = AbortSignal.any([signal, disconnected.signal]);
        await sendPreviewBinary(response, previewSignal, () => studio.readSourcePreview(parsed, previewSignal));
        return true;
      }
      if (request.method === "POST" && pathname === "/api/actions") {
        sendJson(response, 202, await studio.startAction(actionRequest(await jsonBody(request))));
        return true;
      }
      if (request.method === "POST"
        && pathname.startsWith("/api/actions/")
        && pathname.endsWith("/open-folder")) {
        const handle = decodeURIComponent(pathname.slice("/api/actions/".length, -"/open-folder".length));
        if (handle.length === 0 || handle.includes("/")) throw new Error("NLE Studio Action handle is invalid.");
        await revealFileInFolder(studio.deliveryOutputPath(handle));
        sendJson(response, 200, { ok: true });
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
        const raw = await jsonBody(request).catch(() => ({}));
        const body = raw !== null && typeof raw === "object" && !Array.isArray(raw)
          ? raw as { readonly force?: unknown }
          : {};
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
      if (request.method === "POST" && pathname === "/api/frames") {
        const body = record(await jsonBody(request), "NLE frame capture request");
        if (!Array.isArray(body.frames) || !body.frames.every(frame => typeof frame === "number" && Number.isSafeInteger(frame) && frame >= 0)) {
          throw new Error("NLE frame capture requires an array of non-negative integer frame indices.");
        }
        const width = body.width === undefined ? undefined : body.width;
        const height = body.height === undefined ? undefined : body.height;
        if (width !== undefined && (typeof width !== "number" || !Number.isSafeInteger(width) || width < 2)) {
          throw new Error("Frame width must be an integer >= 2.");
        }
        if (height !== undefined && (typeof height !== "number" || !Number.isSafeInteger(height) || height < 2)) {
          throw new Error("Frame height must be an integer >= 2.");
        }
        const background = body.background === undefined ? undefined : body.background;
        if (background !== undefined && (typeof background !== "string" || !/^#[a-f0-9]{6}$/iu.test(background))) {
          throw new Error("Frame background must be a 6-digit hex color like #000000.");
        }
        const alpha = body.alpha === undefined ? undefined : body.alpha;
        if (alpha !== undefined && alpha !== "opaque" && alpha !== "straight") {
          throw new Error("Frame alpha must be opaque or straight.");
        }
        sendJson(response, 200, await studio.renderFrames({
          frames: body.frames as readonly number[],
          ...(typeof body.composition === "string" && body.composition.trim().length > 0 ? { composition: body.composition.trim() } : {}),
          ...(width === undefined ? {} : { width: width as number }),
          ...(height === undefined ? {} : { height: height as number }),
          ...(background === undefined ? {} : { background: background as string }),
          ...(alpha === undefined ? {} : { alpha }),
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
      if (request.method === "POST" && pathname === "/api/preview/playhead") {
        const body = record(await jsonBody(request), "Preview playhead report");
        studio.reportPreviewPlayhead({
          ...(typeof body.playheadFrame === "number" ? { playheadFrame: body.playheadFrame } : {}),
          ...(typeof body.slowFrame === "number" ? { slowFrame: body.slowFrame } : {}),
          ...(typeof body.durationMs === "number" ? { durationMs: body.durationMs } : {}),
        });
        response.writeHead(204, { "cache-control": "no-store" }).end();
        return true;
      }
      if (request.method === "POST" && pathname === "/api/preview/cache/clear") {
        await studio.clearPreviewCache();
        response.writeHead(204, { "cache-control": "no-store" }).end();
        return true;
      }
      if ((pathname.startsWith("/api/programme/") || pathname.startsWith("/api/programme-assets/") || pathname.startsWith("/api/programme-segments/")) && await sendProgramme(studio, request, response, url, pathname)) return true;
      return false;
    } catch (error) {
      const documentConflict = error instanceof NleDocumentConflict;
      const conflict = documentConflict || error instanceof Error && error.name.includes("RevisionConflict");
      sendJson(response, conflict ? 409 : 400, {
        error: error instanceof Error ? error.message : String(error),
        ...(documentConflict ? { code: "document-conflict" } : {}),
      } satisfies NleStudioErrorResponse);
      return true;
    }
  },
};
