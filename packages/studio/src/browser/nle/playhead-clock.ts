import { useSyncExternalStore } from "react";

/** High-frequency playback clock decoupled from top-level React editing state. */
export type PlayheadClock = {
  readonly read: () => number;
  readonly publish: (frame: number) => void;
  readonly subscribe: (listener: () => void) => () => void;
};

export function createPlayheadClock(initialFrame = 0): PlayheadClock {
  let current = initialFrame;
  const listeners = new Set<() => void>();
  return {
    read: () => current,
    publish(frame: number) {
      if (Object.is(current, frame)) return;
      current = frame;
      for (const listener of listeners) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export function usePlayheadFrame(clock: PlayheadClock): number {
  return useSyncExternalStore(clock.subscribe, clock.read);
}
