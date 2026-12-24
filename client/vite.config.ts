import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const vennEsm = path.resolve(
  __dirname,
  "../node_modules/@upsetjs/venn.js/build/venn.esm.js",
);

export default defineConfig({
  root: path.resolve(__dirname),
  plugins: [react()],
  resolve: {
    alias: {
      // Evita "Failed to resolve entry" si npm deja el paquete sin metadata usable.
      "@upsetjs/venn.js": vennEsm,
    },
  },
  server: {
    port: 5178,
    proxy: {
      "/api": "http://localhost:8788",
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
