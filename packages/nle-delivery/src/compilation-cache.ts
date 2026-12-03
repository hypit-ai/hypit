import type { NleIncrementalLowering } from "./compiler/incremental-lowering.js";
import type { NlePictureDemandIndex } from "./compiler/picture-demand.js";
import type { NleProject } from "@hypit/nle";
import { NlePictureCompilationCache } from "./compiler/compile-picture.js";
import type { ProjectFileReads } from "@hypit/project";

type RecordValue = {
  readonly implementation: object;
  readonly inputs: string;
  readonly dependencies: ReadonlyMap<string, string | undefined>;
  readonly value: unknown;
};

/** Bounded, disposable contribution records owned by one project's compilation session. */
export class NleCompilationCache {
  pictureDemandIndices = new WeakMap<NleProject, NlePictureDemandIndex>();
  readonly preparations = new Map<string, { readonly environment: object; readonly files: ProjectFileReads; readonly lowering: NleIncrementalLowering }>();
  readonly picture = new NlePictureCompilationCache();
  readonly #records = new Map<string, RecordValue>();

  evaluate<T>(key: string, implementation: object, inputs: unknown, files: ProjectFileReads, operation: () => T): T {
    const fingerprint = JSON.stringify(inputs);
    const previous = this.#records.get(key);
    if (previous?.implementation === implementation && previous.inputs === fingerprint && files.reuse(previous.dependencies)) {
      this.#records.delete(key);
      this.#records.set(key, previous);
      return structuredClone(previous.value) as T;
    }
    const { value, dependencies } = files.capture(operation);
    this.#records.delete(key);
    this.#records.set(key, { implementation, inputs: fingerprint, dependencies, value: structuredClone(value) });
    while (this.#records.size > 2048) this.#records.delete(this.#records.keys().next().value!);
    return value;
  }

  clear(): void { this.#records.clear(); this.picture.clear(); this.preparations.clear(); this.pictureDemandIndices = new WeakMap(); }
}
