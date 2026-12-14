import { createContext, useContext } from "react";
import type { ApplicationAccountProjection } from "../api.js";

export type CanvasAppContextValue = {
  readonly account?: ApplicationAccountProjection;
  readonly onSignIn?: () => void;
};

export const CanvasAppContext = createContext<CanvasAppContextValue>({});

export function useCanvasAppContext(): CanvasAppContextValue {
  return useContext(CanvasAppContext);
}
