export type DesktopBridge = {
  insertPrompt(text: string): Promise<void>;
};

function readDesktopBridge(): DesktopBridge | undefined {
  if (typeof window === "undefined") return undefined;
  const host = (window as Window & { hypitDesktop?: Partial<DesktopBridge> }).hypitDesktop;
  if (typeof host?.insertPrompt !== "function") return undefined;
  return { insertPrompt: async (text) => { await host.insertPrompt!(text); } };
}

/** Hypit Desktop's preload object, present only when this page runs in a Desktop tab. */
export const desktopBridge = readDesktopBridge();
