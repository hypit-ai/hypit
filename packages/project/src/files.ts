export type ProjectFile = {
  readonly path: string;
  readonly address: string;
  readonly size: number;
  readonly version: string;
};

/** File access inside one Project Boundary. Paths are relative to the Project root. */
export interface ProjectFiles {
  resolve(path: string): ProjectFile;
  read(path: string, maximumBytes?: number): ProjectFile & { readonly bytes: Uint8Array };
}

/** Records the files actually read or resolved during one preparation. */
export class ProjectFileReads implements ProjectFiles {
  readonly #versions = new Map<string, string | undefined>();

  constructor(readonly files: ProjectFiles) {}

  #record(path: string, file: ProjectFile): void {
    if (this.#versions.has(path) && this.#versions.get(path) !== file.version) {
      throw new Error(`Project file ${path} changed during preparation.`);
    }
    this.#versions.set(path, file.version);
  }

  #version(path: string): string | undefined {
    try { return this.files.resolve(path).version; } catch { return undefined; }
  }

  resolve(path: string): ProjectFile {
    let file;
    try {
      file = this.files.resolve(path);
    } catch (error) {
      if (!this.#versions.has(path)) this.#versions.set(path, undefined);
      throw error;
    }
    this.#record(path, file);
    return file;
  }

  read(path: string, maximumBytes?: number): ReturnType<ProjectFiles["read"]> {
    this.resolve(path);
    const file = this.files.read(path, maximumBytes);
    this.#record(path, file);
    return file;
  }

  isCurrent(): boolean {
    for (const [path, version] of this.#versions) {
      if (this.#version(path) !== version) return false;
    }
    return true;
  }
}
