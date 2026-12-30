// Pure contract validators bundled from Hypit's production readers for models/v1 snapshots.
// Only Node built-ins are required at the destination.
import { createHash } from "node:crypto";
import {
  isCapabilityId,
  isCapabilityProtocolId,
  readCapabilityDescriptor,
} from "../packages/execution/src/model.ts";

export {
  isCapabilityId,
  isCapabilityProtocolId,
  readCapabilityDescriptor,
};

export const cdnPointerFormat = "hypit.cdn-pointer.v1";
export const modelsSnapshotFormat = "hypit.models.v1";

const validChannels = new Set(["models/v1"]);

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function requireSha256(value, label = "SHA-256") {
  if (typeof value !== "string" || !/^[0-9a-f]{64}$/u.test(value)) {
    throw new Error(`Expected a 64-character lowercase hex ${label}.`);
  }
  return value;
}

function plainObject(value, label, allowed) {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Expected ${label} to be an object.`);
  }
  if (allowed !== undefined) {
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        throw new Error(`Unexpected field "${key}" in ${label}.`);
      }
    }
  }
  return value;
}

function nonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new Error(`${label} must be a non-empty string.`);
  }
  return value.trim();
}

function requireIsoUtcTimestamp(value, label) {
  const text = nonEmptyString(value, label);
  const parsed = Date.parse(text);
  if (!Number.isFinite(parsed) || new Date(parsed).toISOString() !== text) {
    throw new Error(`${label} must be a canonical ISO-8601 UTC timestamp.`);
  }
  return text;
}

export function validateCdnPointer(value, expectedChannel) {
  const obj = plainObject(value, "CDN pointer", ["format", "channel", "revision", "snapshot", "publishedAt"]);
  if (obj.format !== cdnPointerFormat) {
    throw new Error(`Unsupported CDN pointer format "${String(obj.format)}".`);
  }
  const channel = nonEmptyString(obj.channel, "CDN pointer channel");
  if (!validChannels.has(channel)) {
    throw new Error(`Unknown CDN channel "${channel}".`);
  }
  if (expectedChannel !== undefined && channel !== expectedChannel) {
    throw new Error(`Expected CDN channel "${expectedChannel}", found "${channel}".`);
  }
  const revision = requireSha256(obj.revision, "CDN pointer revision");
  const expectedSnapshot = `snapshots/${revision}.json`;
  if (obj.snapshot !== expectedSnapshot) {
    throw new Error(`CDN pointer snapshot must be "${expectedSnapshot}", found "${String(obj.snapshot)}".`);
  }
  const publishedAt = requireIsoUtcTimestamp(obj.publishedAt, "CDN pointer publishedAt");
  return { format: cdnPointerFormat, channel, revision, snapshot: expectedSnapshot, publishedAt };
}

export function validateModelsSnapshot(value) {
  const obj = plainObject(value, "models snapshot", ["format", "updatedAt", "defaults", "models"]);
  if (obj.format !== modelsSnapshotFormat) {
    throw new Error(`Unsupported models snapshot format "${String(obj.format)}".`);
  }
  const updatedAt = obj.updatedAt === undefined
    ? undefined
    : requireIsoUtcTimestamp(obj.updatedAt, "models snapshot updatedAt");
  if (!Array.isArray(obj.models) || obj.models.length === 0) {
    throw new Error("Models snapshot must contain a non-empty models array.");
  }
  const models = [];
  const byId = new Map();
  for (let i = 0; i < obj.models.length; i += 1) {
    const descriptor = readCapabilityDescriptor(obj.models[i]);
    if (byId.has(descriptor.id)) {
      throw new Error(`Duplicate model descriptor "${descriptor.id}" in models snapshot.`);
    }
    byId.set(descriptor.id, descriptor);
    models.push(descriptor);
  }
  const rawDefaults = plainObject(obj.defaults, "models snapshot defaults");
  const defaults = {};
  for (const [protocol, id] of Object.entries(rawDefaults)) {
    const model = typeof id === "string" ? byId.get(id) : undefined;
    if (!isCapabilityProtocolId(protocol) || model?.protocol !== protocol || model.status !== "active") {
      throw new Error(`Official default for "${protocol}" must name an active model of that protocol.`);
    }
    defaults[protocol] = model.id;
  }
  for (const model of models) {
    if (model.status === "active" && !Object.hasOwn(defaults, model.protocol)) {
      throw new Error(`Missing official default for active protocol "${model.protocol}".`);
    }
  }
  return {
    format: modelsSnapshotFormat,
    ...(updatedAt === undefined ? {} : { updatedAt }),
    defaults,
    models,
  };
}
