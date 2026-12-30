import { defineConfig } from "vite";

// `npm run dev` serves the page with hot reload and sends /api to a running stack.
export default defineConfig({
  server: { proxy: { "/api": "http://localhost:8080" } },
  build: {
    target: "es2020",
    assetsInlineLimit: 0,
    rollupOptions: { input: { main: "index.html", tools: "tools.html" } },
  },
});
