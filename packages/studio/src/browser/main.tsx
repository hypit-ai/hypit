import { createRoot } from "react-dom/client";
import "@fontsource-variable/hanken-grotesk";
import "@fontsource/dm-mono/latin-400.css";
import "@fontsource/dm-mono/latin-500.css";
import "./shared/theme.css";
import "./shared/motion.css";
import "./shared/controls.css";
import "./shared/dropdowns.css";
import "./style.css";
import { App } from "./App.js";
import { detectSystemLocale } from "./shared/i18n.js";
import { NotificationScope } from "./shared/Notice.js";

if (!document.documentElement.lang) {
  document.documentElement.lang = detectSystemLocale();
}

createRoot(document.getElementById("root")!).render(<NotificationScope><App /></NotificationScope>);
