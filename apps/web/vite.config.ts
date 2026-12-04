import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  server: {
    port: 5173,
    proxy: { "/api": { target: "http://127.0.0.1:8080", ws: true } },
  },
  // assetsInlineLimit 0: never inline fonts/images as data: URIs (CSP allows only 'self').
  build: { sourcemap: false, chunkSizeWarningLimit: 800, assetsInlineLimit: 0 },
});
