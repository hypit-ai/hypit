import { isNlePictureSpace, isNlePictureStack, type NlePictureLayer, type NleProject } from "./types.js";

export type NleProjectPath = readonly string[];
type Version = { readonly parent?: WeakRef<Version>; readonly paths: readonly NleProjectPath[] };
const versions = new WeakMap<NleProject, Version>();
function freeze<T>(value: T): T {
  if (value !== null && typeof value === "object" && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) freeze(child);
    Object.freeze(value);
  }
  return value;
}

/** An immutable owner snapshot can be shared across callers without copying or losing its lineage. */
export function snapshotNleProject(project: NleProject): NleProject {
  if (versions.has(project)) return project;
  const snapshot = freeze(structuredClone(project));
  versions.set(snapshot, { paths: [] });
  return snapshot;
}

/** Changed addresses between related snapshots, including sibling draft candidates and undo. */
export function nleProjectChanges(before: NleProject, after: NleProject): readonly NleProjectPath[] | undefined {
  if (!versions.has(before) || !versions.has(after)) return undefined;
  if (before === after) return [];
  const ancestors = new Map<Version, number>();
  const left: NleProjectPath[] = [];
  let cursor: Version | undefined = versions.get(before)!;
  for (let count = 0; cursor !== undefined && count < 256; count++, cursor = cursor.parent?.deref()) {
    ancestors.set(cursor, left.length);
    left.push(...cursor.paths);
  }
  const right: NleProjectPath[] = [];
  cursor = versions.get(after)!;
  for (let count = 0; cursor !== undefined && count < 256; count++, cursor = cursor.parent?.deref()) {
    const common = ancestors.get(cursor);
    if (common !== undefined) {
      const unique = new Map([...left.slice(0, common), ...right].map(path => [JSON.stringify(path), path]));
      return [...unique.values()];
    }
    right.push(...cursor.paths);
  }
  return undefined;
}

type Addresses = { readonly items: ReadonlyMap<string, NleProjectPath>; readonly records: ReadonlyMap<string, NleProjectPath> };
const addresses = new WeakMap<Version, Addresses>();
function index(project: NleProject): Addresses {
  const revision = versions.get(project);
  const existing = revision === undefined ? undefined : addresses.get(revision);
  if (existing !== undefined) return existing;
  const items = new Map<string, NleProjectPath>();
  project.compositions.forEach((composition, c) => {
    const walkPicture = (layers: readonly NlePictureLayer[], prefix: readonly string[]) => {
      layers.forEach((layer, idx) => {
        const layerPath = [...prefix, String(idx)];
        if (isNlePictureStack(layer)) {
          walkPicture(layer.tracks, [...layerPath, "tracks"]);
        } else if (isNlePictureSpace(layer)) {
          if (layer.camera !== undefined) {
            layer.camera.items.forEach((item, i) => items.set(item.id, [...layerPath, "camera", "items", String(i)]));
          }
          walkPicture(layer.tracks, [...layerPath, "tracks"]);
        } else {
          layer.items.forEach((item, i) => items.set(item.id, [...layerPath, "items", String(i)]));
        }
      });
    };
    walkPicture(composition.picture.tracks, ["compositions", String(c), "picture", "tracks"]);
    (composition.picture.signals ?? []).forEach((signal, s) =>
      signal.items.forEach((item, i) => items.set(item.id, ["compositions", String(c), "picture", "signals", String(s), "items", String(i)])));
    (composition.picture.rigs ?? []).forEach((rig, r) =>
      rig.items.forEach((item, i) => items.set(item.id, ["compositions", String(c), "picture", "rigs", String(r), "items", String(i)])));
    composition.audio.tracks.forEach((track, t) =>
      track.items.forEach((item, i) => items.set(item.id, ["compositions", String(c), "audio", "tracks", String(t), "items", String(i)])));
  });
  const records = new Map((project.parameterRecords ?? []).map((record, i) => [record.id, ["parameterRecords", String(i)]]));
  const result = { items, records };
  if (revision !== undefined) addresses.set(revision, result);
  return result;
}

/** Owner transaction effects. Container membership/order changes invalidate their address space. */
export function recordNleProjectTransaction(before: NleProject, after: NleProject,
  commands: readonly import("./transaction.js").NleCommand[]): NleProject {
  const paths: NleProjectPath[] = [];
  let stableAddresses = true;
  const changedItem = (id: string) => {
    const path = index(before).items.get(id);
    if (path === undefined) { paths.push([]); stableAddresses = false; }
    else paths.push(path);
  };
  for (const command of commands) switch (command.kind) {
    case "picture-item.replace":
    case "camera-shot.replace":
    case "rig-item.replace":
    case "audio-item.replace":
      changedItem(command.item.id); break;
    case "item.update": case "item.trim": case "item.slip": case "item.retime":
      changedItem(command.id); break;
    case "picture-process.add": case "picture-process.move": case "picture-process.replace": case "picture-process.retime": case "picture-process.remove":
    case "audio-item-process.add": case "audio-item-process.move": case "audio-item-process.replace": case "audio-item-process.retime": case "audio-item-process.remove":
      changedItem(command.item); break;
    case "parameter-record.update": case "parameter-record.rename": {
      const path = index(before).records.get(command.id);
      if (path === undefined) { paths.push([]); stableAddresses = false; }
      else paths.push(path);
      break;
    }
    case "project.update":
      for (const key of ["name", "rootComposition", "editRate"] as const) if (command[key] !== undefined) paths.push([key]);
      break;
    default: paths.push([]); stableAddresses = false;
  }
  const parent = versions.get(before);
  const revision = { ...(parent === undefined ? {} : { parent: new WeakRef(parent) }), paths };
  freeze(after);
  versions.set(after, revision);
  if (stableAddresses && parent !== undefined) addresses.set(revision, index(before));
  return after;
}
