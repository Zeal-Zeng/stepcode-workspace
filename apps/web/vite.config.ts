import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const proxy = {
  "/api": { target: "http://localhost:8787", changeOrigin: true },
  "/ws": { target: "ws://localhost:8787", ws: true },
};

export default defineConfig(({ mode }) => ({
  // Deployment sub-path (gateway prefix). Baked into asset URLs at build time and
  // re-read by `vite preview` at runtime, so build and preview must share the value.
  base: loadEnv(mode, ".", "VITE_").VITE_BASE_PATH ?? "/",
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { port: 4173, proxy },
}));
