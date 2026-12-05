import { createRoot } from "react-dom/client";
import "@fontsource-variable/hanken-grotesk";
import { CanvasWorkspace } from "./CanvasWorkspace.js";
import { zh } from "./locale.js";

document.documentElement.lang = zh ? "zh-CN" : "en";
const scheme = matchMedia("(prefers-color-scheme: dark)");
const syncTheme = () => { document.documentElement.dataset.theme = scheme.matches ? "dark" : "light"; };
syncTheme();
scheme.addEventListener("change", syncTheme);

createRoot(document.getElementById("root")!).render(
  <CanvasWorkspace apiBase="api/" manageDocumentTitle />,
);
