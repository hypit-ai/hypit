import { createFatalGpuRenderError } from "../../wgsl-params.js";
import { createDeviceLostError } from "./types.js";

/** Liveness and first-error latch shared by both drivers. */
export type DriverState = {
  isAlive(): boolean;
  assertAlive(stage?: string): void;
  /** Record device or context loss and notify the owner unless the driver was already disposed. */
  markLost(reason: string): void;
  /** Returns `false` when the driver was already disposed. */
  markDisposed(): boolean;
  /** Keep the first unreported error until `consumeGpuError` throws it. */
  reportGpuError(message: string): void;
  consumeGpuError(stage?: string): void;
};

export function createDriverState(driver: {
  /** Prefix of the error thrown by `consumeGpuError`, e.g. `WebGL 2 error`. */
  readonly errorLabel: string;
  readonly defaultStage: string;
  readonly onLost: ((reason: string) => void) | null;
  /** Synchronous loss query for APIs whose loss event arrives later. */
  readonly isLost?: () => boolean;
}): DriverState {
  let disposed = false;
  let lost = false;
  let pendingError: string | null = null;
  const isAlive = (): boolean => !disposed && !lost && driver.isLost?.() !== true;

  return {
    isAlive,
    assertAlive(stage): void {
      if (!isAlive()) throw createDeviceLostError(stage);
    },
    markLost(reason): void {
      lost = true;
      if (!disposed) driver.onLost?.(reason);
    },
    markDisposed(): boolean {
      if (disposed) return false;
      disposed = true;
      return true;
    },
    reportGpuError(message): void {
      pendingError ??= message;
    },
    consumeGpuError(stage = driver.defaultStage): void {
      if (pendingError === null) return;
      const message = pendingError;
      pendingError = null;
      throw createFatalGpuRenderError(`${driver.errorLabel} (${stage}): ${message}`);
    },
  };
}
