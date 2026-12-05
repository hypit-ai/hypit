import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  root: "src/browser",
  base: "/",
  plugins: [react()],
  build: {
    outDir: "../../dist/browser",
    emptyOutDir: true,
    sourcemap: false,
  },
});
