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

type MeasurementValue = {
  readonly dependencies: ReadonlyMap<string, string | undefined>;
  readonly extent: { readonly width: number; readonly height: number };
};

/** Bounded, disposable contribution records owned by one project's compilation session. */
export class NleCompilationCache {
  pictureDemandIndices = new WeakMap<NleProject, NlePictureDemandIndex>();
  readonly preparations = new Map<string, { readonly environment: object; readonly files: ProjectFileReads; readonly lowering: NleIncrementalLowering }>();
  readonly picture = new NlePictureCompilationCache();
  readonly #records = new Map<string, RecordValue>();
  readonly #measurements = new Map<string, MeasurementValue>();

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

  readMeasurement(key: string, files: ProjectFileReads): { readonly width: number; readonly height: number } | undefined {
    const previous = this.#measurements.get(key);
    if (previous === undefined || !files.reuse(previous.dependencies)) return undefined;
    this.#measurements.delete(key);
    this.#measurements.set(key, previous);
    return previous.extent;
  }

  writeMeasurement(
    key: string,
    dependencies: ReadonlyMap<string, string | undefined>,
    extent: { readonly width: number; readonly height: number },
  ): void {
    this.#measurements.delete(key);
    this.#measurements.set(key, { dependencies, extent: { width: extent.width, height: extent.height } });
    while (this.#measurements.size > 512) this.#measurements.delete(this.#measurements.keys().next().value!);
  }

  clear(): void { this.#records.clear(); this.#measurements.clear(); this.picture.clear(); this.preparations.clear(); this.pictureDemandIndices = new WeakMap(); }
}
