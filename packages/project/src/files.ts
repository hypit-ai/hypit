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
  /** Deterministic opaque version fingerprint for any Host-resolved resource address, or undefined if missing. */
  resourceVersion(address: string): string | undefined;
}

/** Records the files actually read or resolved during one preparation. */
export class ProjectFileReads implements ProjectFiles {
  readonly #versions = new Map<string, string | undefined>();
  readonly #captures = new Set<Map<string, string | undefined>>();

  constructor(readonly files: ProjectFiles) {}

  #record(path: string, file: ProjectFile): void {
    if (this.#versions.has(path) && this.#versions.get(path) !== file.version) {
      throw new Error(`Project file ${path} changed during preparation.`);
    }
    this.#versions.set(path, file.version);
    for (const capture of this.#captures) capture.set(path, file.version);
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
      for (const capture of this.#captures) capture.set(path, undefined);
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

  resourceVersion(address: string): string | undefined {
    return this.files.resourceVersion(address);
  }

  isCurrent(): boolean {
    for (const [path, version] of this.#versions) {
      if (this.#version(path) !== version) return false;
    }
    return true;
  }

  /** Carry unchanged preparation dependencies into a successor revision. */
  inherit(previous: ProjectFileReads): boolean { return this.reuse(previous.#versions); }

  /** Synchronous contribution reads, including unsuccessful optional resource probes. */
  capture<T>(operation: () => T): { readonly value: T; readonly dependencies: ReadonlyMap<string, string | undefined> } {
    const dependencies = new Map<string, string | undefined>();
    this.#captures.add(dependencies);
    try { return { value: operation(), dependencies }; }
    finally { this.#captures.delete(dependencies); }
  }

  /** Validate a reusable record and incorporate its reads into this preparation. */
  reuse(dependencies: ReadonlyMap<string, string | undefined>): boolean {
    for (const [path, version] of dependencies) if (this.#version(path) !== version) return false;
    for (const [path, version] of dependencies) {
      if (version === undefined) {
        if (this.#versions.has(path) && this.#versions.get(path) !== undefined) {
          throw new Error(`Project file ${path} changed during preparation.`);
        }
        this.#versions.set(path, undefined);
        for (const capture of this.#captures) capture.set(path, undefined);
      } else if (this.resolve(path).version !== version) return false;
    }
    return true;
  }
}
