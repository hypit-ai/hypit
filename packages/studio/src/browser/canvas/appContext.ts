import { createContext, useContext } from "react";
import type { ApplicationAccountProjection, ApplicationByokOverride } from "../api.js";

export type CanvasAppContextValue = {
  readonly account?: ApplicationAccountProjection;
  readonly byok: readonly ApplicationByokOverride[];
  readonly onSignIn?: () => void;
};

export const CanvasAppContext = createContext<CanvasAppContextValue>({
  byok: [],
});

export function useCanvasAppContext(): CanvasAppContextValue {
  return useContext(CanvasAppContext);
}

export function matchingByokOverride(
  rules: readonly ApplicationByokOverride[],
  modelId: string,
): ApplicationByokOverride | undefined {
  return rules.find((rule) =>
    rule.enabled && (rule.models.length === 0 || rule.models.includes("*") || rule.models.includes(modelId)));
}
