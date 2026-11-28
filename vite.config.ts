import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { execSync } from "node:child_process";

const host = (globalThis as { process?: { env?: Record<string, string | undefined> } }).process?.env?.TAURI_DEV_HOST;

let commit = "dev";
try { commit = execSync("git rev-parse --short HEAD", { stdio: ["ignore", "pipe", "ignore"] }).toString().trim(); } catch {}

export default defineConfig(async () => ({
  plugins: [react(), tailwindcss()],
  define: { __KAPTAN_COMMIT__: JSON.stringify(commit) },

  build: {
    chunkSizeWarningLimit: 900,
    rollupOptions: {
      output: {
        manualChunks: {
          "vendor-react": ["react", "react-dom", "react-dom/client"],
          "vendor-codemirror": [
            "@uiw/react-codemirror",
            "@codemirror/lang-yaml",
            "@codemirror/view",
            "@codemirror/state",
            "@codemirror/language",
          ],
          "vendor-xterm": ["@xterm/xterm", "@xterm/addon-fit"],
          "vendor-data": ["@tanstack/react-query", "@tanstack/react-virtual", "yaml"],
        },
      },
    },
  },

  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:7311",
        changeOrigin: true,
        ws: true,
      },
    },
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      ignored: ["**/src-tauri/**"],
    },
  },
}));
