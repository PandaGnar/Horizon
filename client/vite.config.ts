import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  plugins: [react()],
  server: {
    // IPv4 loopback, like the API: Node resolves "localhost" to ::1 only, so 127.0.0.1:5173 would refuse connections.
    host: "127.0.0.1",
    port: 5173,
    strictPort: true,
    // Names this app is reached by besides localhost (PUBLIC_HOSTS, from .env.local or the environment).
    allowedHosts: (process.env.PUBLIC_HOSTS ?? "").split(",").map(h => h.trim().replace(/:\d+$/, "")).filter(Boolean),
    // Keeps the browser's Host header, so the API's same-site check sees the name the page was loaded from.
    // API_PORT: where scripts/dev.mjs runs the API (4320 unless set, as scripts/test.env does).
    proxy: { "/api": { target: `http://127.0.0.1:${process.env.API_PORT || 4320}`, changeOrigin: false } },
  },
  build: { outDir: "dist", emptyOutDir: true },
});
