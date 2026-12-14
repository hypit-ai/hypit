import { randomUUID } from "node:crypto";
import { open, readFile, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import {
  openNleProjectService,
  readNleProject,
  serializeNleProject,
  type NleProject,
  type NleServiceSnapshot,
  NleProjectService,
} from "../index.js";
import type {
  ProjectHost,
  ProjectHostContext,
  ProjectOwnerProvider,
} from "@hypit/project";
import { resolveNodeProjectFile } from "@hypit/project/node";
import { resolveNleComponentDefinitions } from "../surface/component-definition.js";

async function projectFile(context: ProjectHostContext, path: string): Promise<string> {
  const file = await resolveNodeProjectFile(context.boundary.root, path, "NLE document").catch(error => {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") throw new NleDocumentConflict(path);
    throw error;
  });
  if (file.path !== path) throw new NleDocumentConflict(path);
  return file.address;
}

type SavedFile = { readonly address: string; readonly contents: string; readonly modifiedAt: number };
type RetainedHistory = {
  readonly contents: string;
  readonly undo: readonly NleProject[];
  readonly redo: readonly NleProject[];
};
const savedFiles = new WeakMap<NleProjectService, SavedFile>();
const fileOperations = new WeakMap<NleProjectService, Promise<unknown>>();
const retainedHistories = new Map<string, RetainedHistory>();
const maxRetainedHistoryDocs = 16;

function retainServiceHistory(address: string, contents: string, service: NleProjectService): void {
  const { undo, redo } = service.exportHistory(30);
  if (undo.length === 0 && redo.length === 0) {
    retainedHistories.delete(address);
    return;
  }
  retainedHistories.delete(address);
  retainedHistories.set(address, { contents, undo, redo });
  while (retainedHistories.size > maxRetainedHistoryDocs) {
    retainedHistories.delete(retainedHistories.keys().next().value!);
  }
}

function savedFile(service: NleProjectService): SavedFile {
  const file = savedFiles.get(service);
  if (file === undefined) throw new Error("NLE Service has no open document file.");
  return file;
}

export function nodeNleProjectSavedAt(service: NleProjectService): number {
  return savedFile(service).modifiedAt;
}

async function readDocumentFile(context: ProjectHostContext, path: string): Promise<SavedFile> {
  const address = await projectFile(context, path);
  const file = await open(address, "r");
  try {
    const contents = await file.readFile("utf8");
    return { address, contents, modifiedAt: (await file.stat()).mtimeMs };
  } finally {
    await file.close();
  }
}

function acceptReload(service: NleProjectService, file: SavedFile, reload: () => void): void {
  const previous = savedFile(service);
  savedFiles.set(service, file);
  try {
    reload();
  } catch (error) {
    savedFiles.set(service, previous);
    throw error;
  }
}

export class NleDocumentConflict extends Error {
  constructor(readonly path: string, message = `NLE document changed on disk: ${path}`) {
    super(message);
    this.name = "NleDocumentConflict";
  }
}

function serializeFileOperation<Result>(service: NleProjectService, operate: () => Promise<Result>): Promise<Result> {
  const next = (fileOperations.get(service) ?? Promise.resolve()).then(operate);
  fileOperations.set(service, next.then(() => undefined, () => undefined));
  return next;
}

async function saveDocument(
  context: ProjectHostContext,
  file: string,
  service: NleProjectService,
  snapshot: NleServiceSnapshot,
  contents: string,
): Promise<void> {
  const path = await projectFile(context, file);
  const temporary = resolve(dirname(path), `.${basename(path)}.${randomUUID()}.writing`);
  try {
    const output = await open(temporary, "wx");
    try { await output.writeFile(contents, "utf8"); await output.sync(); }
    finally { await output.close(); }
    const { mtimeMs } = await stat(temporary);
    const current = await projectFile(context, file);
    if (current !== path || await readFile(current, "utf8") !== savedFile(service).contents) {
      throw new NleDocumentConflict(file);
    }
    await rename(temporary, path);
    savedFiles.set(service, { address: path, contents, modifiedAt: mtimeMs });
    service.markSaved(snapshot);
    retainServiceHistory(path, contents, service);
  } finally {
    await rm(temporary, { force: true });
  }
}

export type NleProjectOwnerProvider = ProjectOwnerProvider<NleProjectService, ProjectHostContext> & {
  save(context: ProjectHostContext, path: string, service: NleProjectService): Promise<void>;
  reload(context: ProjectHostContext, path: string, service: NleProjectService, options?: { readonly force?: boolean }): Promise<void>;
  reloadIfChangedOnDisk(context: ProjectHostContext, path: string, service: NleProjectService): Promise<boolean>;
};

export const nleProjectOwnerProvider: NleProjectOwnerProvider = {
  owner: "nle.project",
  async open(context, path) {
    await context.components?.refresh();
    const file = await readDocumentFile(context, path);
    let packages = context.packages;
    let definitions = resolveNleComponentDefinitions(packages);
    const service = openNleProjectService(readNleProject(file.contents), project => {
      const current = context.packages;
      if (current !== packages) {
        definitions = resolveNleComponentDefinitions(current);
        packages = current;
      }
      definitions.assertProject(project);
    });
    const retained = retainedHistories.get(file.address);
    if (retained !== undefined) {
      if (retained.contents === file.contents) {
        service.restoreHistory({ undo: retained.undo, redo: retained.redo });
      } else {
        retainedHistories.delete(file.address);
      }
    }
    savedFiles.set(service, file);
    return service;
  },
  close(service) {
    const file = savedFiles.get(service);
    if (file !== undefined && !service.snapshot().dirty) {
      retainServiceHistory(file.address, file.contents, service);
    }
  },
  save(context, path, service) {
    return serializeFileOperation(service, async () => {
      const snapshot = service.captureSave();
      await saveDocument(context, path, service, snapshot, serializeNleProject(snapshot.project));
    });
  },
  reload(context, path, service, options) {
    return serializeFileOperation(service, async () => {
      const snapshot = service.snapshot();
      if (options?.force === false && snapshot.dirty) {
        throw new NleDocumentConflict(
          path,
          `NLE document has unsaved edits in memory: ${path}. Save first or pass --force to discard them.`,
        );
      }
      await context.components?.refresh();
      const file = await readDocumentFile(context, path);
      const project = readNleProject(file.contents);
      acceptReload(service, file, () => service.reload(project, snapshot.revision));
    });
  },
  reloadIfChangedOnDisk(context, path, service) {
    return serializeFileOperation(service, async () => {
      const snapshot = service.snapshot();
      if (snapshot.dirty) return false;
      const file = await readDocumentFile(context, path);
      if (file.contents === savedFile(service).contents) return false;
      const project = readNleProject(file.contents);
      acceptReload(service, file, () => service.reload(project, snapshot.revision));
      return true;
    });
  },
};

export async function openNodeNleProject(project: ProjectHost, document: string) {
  const { path } = await resolveNodeProjectFile(project.boundary.root, document, "NLE document");
  return await project.documents.open(nleProjectOwnerProvider, path);
}

export { acquireNleAutoSave, type NleAutoSaveLease } from "./autosave.js";
