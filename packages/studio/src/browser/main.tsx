import { createRoot } from "react-dom/client";
import "@fontsource-variable/hanken-grotesk";
import "./shared/theme.css";
import "./shared/motion.css";
import "./shared/controls.css";
import "./shared/dropdowns.css";
import "./style.css";
import { App } from "./App.js";
import { NotificationScope } from "./shared/Notice.js";

createRoot(document.getElementById("root")!).render(<NotificationScope><App /></NotificationScope>);
