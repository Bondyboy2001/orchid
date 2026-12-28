import { svelte } from "@sveltejs/vite-plugin-svelte";
import { defineConfig } from "vite";

// `tauri ios dev` on a real iPhone sets TAURI_DEV_HOST to the Mac's address.
const host = process.env.TAURI_DEV_HOST;

export default defineConfig({
  plugins: [svelte()],
  clearScreen: false,
  server: {
    port: 1430,
    strictPort: true,
    host: host || false,
    hmr: host ? { protocol: "ws", host, port: 1431 } : undefined,
  },
  build: {
    // WKWebView on iOS 16+.
    target: "safari16",
    chunkSizeWarningLimit: 1500,
  },
});
