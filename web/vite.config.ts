import { defineConfig } from "vite";
import preact from "@preact/preset-vite";

// Dev server proxies the API to a locally running backend (see README.md).
const backend = process.env.FANQIE_BACKEND ?? "http://127.0.0.1:38521";

export default defineConfig({
  plugins: [preact()],
  base: "/",
  build: {
    outDir: "dist",
    emptyOutDir: true,
    target: "es2020",
    assetsInlineLimit: 0,
    sourcemap: false,
  },
  server: {
    proxy: {
      "/api": { target: backend, changeOrigin: false },
    },
  },
});
