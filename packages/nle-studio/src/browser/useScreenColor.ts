import { useEffect, useRef, useState } from "react";

type EyeDropperConstructor = new () => {
  open: (options: { signal: AbortSignal }) => Promise<{ sRGBHex: string }>;
};

export function useScreenColor() {
  const [unavailable, setUnavailable] = useState(false);
  const pending = useRef<AbortController | undefined>(undefined);
  const EyeDropper = (window as Window & { EyeDropper?: EyeDropperConstructor }).EyeDropper;
  useEffect(() => () => pending.current?.abort(), []);

  if (EyeDropper === undefined || unavailable) return undefined;
  return async () => {
    if (pending.current !== undefined) return;
    const request = new AbortController();
    pending.current = request;
    try {
      const { sRGBHex } = await new EyeDropper().open({ signal: request.signal });
      if (!request.signal.aborted) return sRGBHex;
    } catch (error) {
      if (!request.signal.aborted && (!(error instanceof DOMException) || error.name !== "AbortError")) setUnavailable(true);
    } finally {
      pending.current = undefined;
    }
  };
}
