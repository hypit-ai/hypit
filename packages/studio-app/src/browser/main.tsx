import { createRoot } from "react-dom/client";
import "@fontsource-variable/hanken-grotesk";
import "./style.css";
import { App } from "./App.js";

createRoot(document.getElementById("root")!).render(<App />);
