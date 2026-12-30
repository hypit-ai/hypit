import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import { join } from "node:path";
import {
  openNleProjectService,
  type NleProjectService,
  type RetainedNleHistory,
} from "../index.js";
import type {
  ProjectDocumentStateObservation,
  ProjectHost,
  ProjectHostContext,
  ProjectOwnerProvider,
} from "@hypit/project";
import { resolveNodeProjectFile } from "@hypit/project/node";
import { resolveNleComponentDefinitions } from "../surface/component-definition.js";
import { nleFileStore } from "./files.js";

const maxRetainedDocs = 16;
const maxRetainedKeysPerDoc = 8;
const maxRetainedSteps = 50;

/**
 * Bounded two-level LRU retaining named short-lived caller histories (e.g. `"cli"`, `"mcp:<id>"`)
 * across `closeWhenUnused: true` document reopens. Ephemeral Studio tab sessions are never retained.
 */
const retainedSessionHistories = new Map<string, Map<string, RetainedNleHistory>>();

type ServiceMeta = {
  readonly retainDocKey: string;
  readonly retainedKeys: Set<string>;
};
const serviceMeta = new WeakMap<NleProjectService, ServiceMeta>();

function touchLru<K, V>(map: Map<K, V>, key: K, value: V, limit: number): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > limit) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

function hydrateRetainedHistory(service: NleProjectService, historyKey: string): void {
  const meta = serviceMeta.get(service);
  if (meta === undefined) return;
  meta.retainedKeys.add(historyKey);
  const byKey = retainedSessionHistories.get(meta.retainDocKey);
  const retained = byKey?.get(historyKey);
  if (retained === undefined) return;
  service.restoreSessionHistory(historyKey, retained);
  byKey!.delete(historyKey);
  if (byKey!.size === 0) retainedSessionHistories.delete(meta.retainDocKey);
}

export const nleProjectOwnerProvider: ProjectOwnerProvider<NleProjectService, ProjectHostContext> = {
  owner: "nle.project",
  closeWhenUnused: true,
  async open(context, path) {
    await context.components?.refresh();
    const store = nleFileStore(context, path);
    const initial = await store.read();
    let components = context.componentEnvironment;
    let definitions = resolveNleComponentDefinitions(components);
    const validateBindings = (project: import("../types.js").NleProject) => {
      const current = context.componentEnvironment;
      if (current !== components) {
        definitions = resolveNleComponentDefinitions(current);
        components = current;
      }
      definitions.assertProject(project);
    };
    validateBindings(initial.project);
    const service = openNleProjectService(store, initial, validateBindings);
    const retainDocKey = `${context.boundary.root}\0${path}`;
    serviceMeta.set(service, { retainDocKey, retainedKeys: new Set() });
    const existing = retainedSessionHistories.get(retainDocKey);
    if (existing !== undefined) {
      for (const [key, retained] of [...existing]) {
        if (retained.revision === initial.revision) {
          service.restoreSessionHistory(key, retained);
          serviceMeta.get(service)!.retainedKeys.add(key);
        }
        existing.delete(key);
      }
      if (existing.size === 0) retainedSessionHistories.delete(retainDocKey);
    }
    return service;
  },
  async observeState(service, context, path): Promise<ProjectDocumentStateObservation> {
    const info = await stat(join(context.boundary.root, path)).catch(() => undefined);
    const revision = service.snapshot().revision;
    if (info === undefined || !info.isFile()) return { exists: false, revision };
    return {
      exists: true,
      revision,
      savedAt: info.mtime.toISOString(),
    };
  },
  close(service) {
    const meta = serviceMeta.get(service);
    if (meta === undefined) return;
    if (meta.retainedKeys.size === 0) return;
    const byKey = retainedSessionHistories.get(meta.retainDocKey) ?? new Map<string, RetainedNleHistory>();
    for (const key of meta.retainedKeys) {
      const exported = service.exportSessionHistory(key, maxRetainedSteps);
      if (exported !== undefined) {
        touchLru(byKey, key, exported, maxRetainedKeysPerDoc);
      } else {
        byKey.delete(key);
      }
    }
    if (byKey.size > 0) {
      touchLru(retainedSessionHistories, meta.retainDocKey, byKey, maxRetainedDocs);
    } else {
      retainedSessionHistories.delete(meta.retainDocKey);
    }
  },
};

export type NodeNleProjectLease = {
  readonly path: string;
  readonly service: NleProjectService;
  readonly session: string;
  readonly retainedHistory: boolean;
  close(): void;
};

export async function openNodeNleProject(
  project: ProjectHost,
  document: string,
  options: { readonly historyKey?: string } = {},
): Promise<NodeNleProjectLease> {
  const { path } = await resolveNodeProjectFile(project.boundary.root, document, "NLE document");
  const lease = await project.documents.open(nleProjectOwnerProvider, path);
  const retainedKey = options.historyKey;
  const session = retainedKey ?? randomUUID();
  if (retainedKey !== undefined) {
    hydrateRetainedHistory(lease.service, retainedKey);
  }
  let closed = false;
  return {
    path: lease.path,
    service: lease.service,
    session,
    retainedHistory: retainedKey !== undefined,
    close() {
      if (closed) return;
      closed = true;
      if (retainedKey === undefined) {
        lease.service.endSession(session);
      }
      lease.close();
    },
  };
}

export { nleFileStore } from "./files.js";
export { builtinComponentsDirectory, seedBuiltinComponents } from "./builtin-components.js";
