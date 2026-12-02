import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

/**
 * P13 `05` §1: dev proxy only — daemon HTTP/SSE endpoints and `/ws` (WS upgrade)
 * forward to the single-workspace daemon. No dev-time mock backend: the daemon
 * is the real composition.
 */
export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  server: {
    proxy: {
      "/views": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/commands": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/model-setup": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/projects": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/project-resources": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/project-directories": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/conversation-progress": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/runtime": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/host-config": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/host-workspace": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/host-preview": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/host-maintenance": {
        target: "http://127.0.0.1:8787",
        changeOrigin: false,
      },
      "/ws": {
        target: "ws://127.0.0.1:8787",
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
  },
});
