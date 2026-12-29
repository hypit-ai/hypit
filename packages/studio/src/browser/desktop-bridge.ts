export type DesktopPrompt = {
  /** `draft` fills the Agent composer; `send` fills it and sends the message. */
  readonly action: "draft" | "send";
  readonly text: string;
};

export type DesktopBridge = {
  submitPrompt(prompt: DesktopPrompt): Promise<void>;
};

function readDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const host = (window as Window & { hypitDesktop?: Partial<DesktopBridge> }).hypitDesktop;
  if (typeof host?.submitPrompt !== "function") return undefined;
  return { submitPrompt: async (prompt) => { await host.submitPrompt!(prompt); } };
}

/** Hypit Desktop's preload object, present only when this page runs in a Desktop tab. */
export const desktopBridge = readDesktopBridge();
