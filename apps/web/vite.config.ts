import { fileURLToPath, URL } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig, type ProxyOptions } from "vite";

const DAEMON_PORT = process.env.ARBOR_HTTP_PORT || "8787";
const DAEMON_HTTP_TARGET = `http://127.0.0.1:${DAEMON_PORT}`;
const DAEMON_WS_TARGET = `ws://127.0.0.1:${DAEMON_PORT}`;

const isLoopbackHostname = (hostname: string): boolean =>
  hostname === "127.0.0.1" ||
  hostname === "localhost" ||
  hostname === "[::1]" ||
  hostname === "::1";

const rewriteLoopbackOrigin = (
  proxyReq: { setHeader(name: string, value: string): void },
  req: { readonly headers: { readonly origin?: string | undefined } },
): void => {
  const origin = req.headers.origin;
  if (typeof origin !== "string") return;
  try {
    const parsed = new URL(origin);
    if (parsed.protocol === "http:" && isLoopbackHostname(parsed.hostname)) {
      proxyReq.setHeader("origin", DAEMON_HTTP_TARGET);
    }
  } catch {
    // Keep non-URL / opaque origins untouched so the daemon rejects them.
  }
};

const daemonHttpProxy = (): ProxyOptions => ({
  target: DAEMON_HTTP_TARGET,
  changeOrigin: true,
  configure: (proxy) => {
    proxy.on("proxyReq", (proxyReq, req) => {
      rewriteLoopbackOrigin(proxyReq, req);
    });
  },
});

const daemonWsProxy = (): ProxyOptions => ({
  target: DAEMON_WS_TARGET,
  changeOrigin: true,
  ws: true,
  configure: (proxy) => {
    proxy.on("proxyReqWs", (proxyReq, req) => {
      rewriteLoopbackOrigin(proxyReq, req);
    });
  },
});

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
      "/api": daemonHttpProxy(),
      "/views": daemonHttpProxy(),
      "/commands": daemonHttpProxy(),
      "/model-setup": daemonHttpProxy(),
      "/projects": daemonHttpProxy(),
      "/project-resources": daemonHttpProxy(),
      "/project-directories": daemonHttpProxy(),
      "/conversation-progress": daemonHttpProxy(),
      "/runtime": daemonHttpProxy(),
      "/host-config": daemonHttpProxy(),
      "/host-workspace": daemonHttpProxy(),
      "/host-preview": daemonHttpProxy(),
      "/host-maintenance": daemonHttpProxy(),
      "/ws": daemonWsProxy(),
    },
  },
  build: {
    outDir: "dist",
    rolldownOptions: {
      output: {
        codeSplitting: {
          groups: [
            {
              name: "vendor-react",
              test: /node_modules[\\/](react|react-dom|scheduler|@radix-ui|@tanstack)[\\/]/,
            },
            {
              name: "vendor-flow",
              test: /node_modules[\\/](@xyflow|@dagrejs|d3-[a-z-]+)[\\/]/,
            },
            {
              name: "vendor-markdown",
              test: /node_modules[\\/](react-markdown|remark-|rehype-|micromark|mdast-|unist-|vfile|hast-)[\\/]/,
            },
          ],
        },
      },
    },
  },
});
