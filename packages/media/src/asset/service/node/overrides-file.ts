import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  parseProjectAssetOverrides,
  projectAssetOverridesFile,
  projectAssetOverridesFormat,
  serializeProjectAssetOverrides,
  type ProjectAssetMetadata,
  type ProjectAssetOverridesDocument,
  type ProjectMediaAssetReinterpretPatch,
} from "../../index.js";
import type { ProjectMediaFiles } from "../types.js";

export type ProjectAssetOverridesSnapshot = {
  readonly existed: boolean;
  readonly raw?: string;
};

export class ProjectAssetOverridesStore {
  readonly #root: string;
  readonly #filePath: string;

  constructor(projectRoot: string) {
    this.#root = projectRoot;
    this.#filePath = join(projectRoot, projectAssetOverridesFile);
  }

  get filePath(): string {
    return this.#filePath;
  }

  async read(files?: ProjectMediaFiles): Promise<ProjectAssetOverridesDocument> {
    if (files !== undefined) {
      // Register `assets.json` (including its absence as `undefined`) in ProjectFileReads so
      // `asset.reinterpret` creating, editing, or deleting `assets.json` invalidates cached NLE compilations.
      try {
        const file = files.read(projectAssetOverridesFile);
        return parseProjectAssetOverrides(new TextDecoder().decode(file.bytes));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException | undefined)?.code;
        if (code === "ENOENT") {
          return { format: projectAssetOverridesFormat, overrides: {} };
        }
        // `files.resolve` may wrap ENOENT in a generic error; verify directly on disk before rethrowing.
        const raw = await readFile(this.#filePath, "utf8").catch((readErr: NodeJS.ErrnoException) => {
          if (readErr.code === "ENOENT") return undefined;
          throw readErr;
        });
        if (raw === undefined) {
          return { format: projectAssetOverridesFormat, overrides: {} };
        }
        throw error;
      }
    }
    const raw = await readFile(this.#filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return undefined;
      throw error;
    });
    return parseProjectAssetOverrides(raw);
  }

  async captureSnapshot(): Promise<ProjectAssetOverridesSnapshot> {
    try {
      const raw = await readFile(this.#filePath, "utf8");
      return { existed: true, raw };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return { existed: false };
      }
      throw error;
    }
  }

  async restoreSnapshot(snapshot: ProjectAssetOverridesSnapshot): Promise<void> {
    if (!snapshot.existed || snapshot.raw === undefined) {
      await rm(this.#filePath, { force: true });
      return;
    }
    await this.#writeRaw(snapshot.raw);
  }

  async write(
    overrides: Readonly<Record<string, ProjectMediaAssetReinterpretPatch>>,
    metadata?: Readonly<Record<string, ProjectAssetMetadata>>,
  ): Promise<void> {
    const hasOverrides = Object.keys(overrides).length > 0;
    const hasMetadata = metadata !== undefined && Object.keys(metadata).length > 0;
    if (!hasOverrides && !hasMetadata) {
      await rm(this.#filePath, { force: true });
      return;
    }
    const serialized = serializeProjectAssetOverrides({
      format: projectAssetOverridesFormat,
      overrides,
      ...(hasMetadata ? { metadata } : {}),
    });
    await this.#writeRaw(serialized);
  }

  async setOverride(relPath: string, patch: ProjectMediaAssetReinterpretPatch): Promise<boolean> {
    const current = await this.read();
    const hadAny = Object.keys(current.overrides).length > 0 || Object.keys(current.metadata ?? {}).length > 0;
    const prevSerialized = !hadAny
      ? ""
      : serializeProjectAssetOverrides(current);
    const nextDoc: ProjectAssetOverridesDocument = {
      format: projectAssetOverridesFormat,
      overrides: {
        ...current.overrides,
        [relPath]: patch,
      },
      ...(current.metadata === undefined ? {} : { metadata: current.metadata }),
    };
    const nextSerialized = serializeProjectAssetOverrides(nextDoc);
    if (nextSerialized === prevSerialized) return false;
    await this.#writeRaw(nextSerialized);
    return true;
  }

  async rewritePaths(rewrites: ReadonlyMap<string, string>): Promise<boolean> {
    if (rewrites.size === 0) return false;
    const current = await this.read();
    const hasOverrides = Object.keys(current.overrides).length > 0;
    const hasMetadata = current.metadata !== undefined && Object.keys(current.metadata).length > 0;
    if (!hasOverrides && !hasMetadata) return false;
    let changed = false;
    const nextOverrides: Record<string, ProjectMediaAssetReinterpretPatch> = {};
    for (const [key, value] of Object.entries(current.overrides)) {
      const mapped = rewrites.get(key);
      if (mapped !== undefined) {
        nextOverrides[mapped] = value;
        changed = true;
      } else {
        nextOverrides[key] = value;
      }
    }
    let nextMetadata: Record<string, ProjectAssetMetadata> | undefined;
    if (hasMetadata) {
      nextMetadata = {};
      for (const [key, value] of Object.entries(current.metadata!)) {
        const mapped = rewrites.get(key);
        if (mapped !== undefined) {
          nextMetadata[mapped] = value;
          changed = true;
        } else {
          nextMetadata[key] = value;
        }
      }
    }
    if (!changed) return false;
    await this.write(nextOverrides, nextMetadata);
    return true;
  }

  async deletePaths(paths: ReadonlySet<string>): Promise<boolean> {
    if (paths.size === 0) return false;
    const current = await this.read();
    const hasOverrides = Object.keys(current.overrides).length > 0;
    const hasMetadata = current.metadata !== undefined && Object.keys(current.metadata).length > 0;
    if (!hasOverrides && !hasMetadata) return false;
    let changed = false;
    const nextOverrides: Record<string, ProjectMediaAssetReinterpretPatch> = {};
    for (const [key, value] of Object.entries(current.overrides)) {
      if (paths.has(key)) {
        changed = true;
      } else {
        nextOverrides[key] = value;
      }
    }
    let nextMetadata: Record<string, ProjectAssetMetadata> | undefined;
    if (hasMetadata) {
      nextMetadata = {};
      for (const [key, value] of Object.entries(current.metadata!)) {
        if (paths.has(key)) {
          changed = true;
        } else {
          nextMetadata[key] = value;
        }
      }
    }
    if (!changed) return false;
    await this.write(nextOverrides, nextMetadata);
    return true;
  }

  async #writeRaw(content: string): Promise<void> {
    const temp = join(this.#root, `.${projectAssetOverridesFile}.${randomUUID()}.tmp`);
    try {
      await writeFile(temp, content, "utf8");
      await rename(temp, this.#filePath);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }
}
