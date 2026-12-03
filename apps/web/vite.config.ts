import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

const proxy = {
  "/api": { target: "http://localhost:8787", changeOrigin: true },
  "/ws": { target: "ws://localhost:8787", ws: true },
};

export default defineConfig({
  plugins: [react()],
  server: { port: 5173, proxy },
  preview: { port: 4173, proxy },
});
