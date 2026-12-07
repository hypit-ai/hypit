import { createRoot } from "react-dom/client";
import "@fontsource-variable/hanken-grotesk";
import "./shared/theme.css";
import "./shared/motion.css";
import "./shared/controls.css";
import "./shared/dropdowns.css";
import "./style.css";
import { App } from "./App.js";
import { detectBrowserLocale } from "./locale.js";
import { NotificationScope } from "./shared/Notice.js";

if (!document.documentElement.lang) {
  document.documentElement.lang = detectBrowserLocale();
}
if (!document.documentElement.dataset.theme) {
  document.documentElement.dataset.theme = matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

createRoot(document.getElementById("root")!).render(<NotificationScope><App /></NotificationScope>);
