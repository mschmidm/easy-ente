import { defineConfig } from "vite";

// `pnpm build` writes dist/, which the Go binary embeds.
// `pnpm dev` serves the UI with hot reload; start the backend with `./easy-ente -dev -no-open`
// (other backend port: EASY_ENTE_PORT=8799 pnpm dev).
export default defineConfig(({ command }) => ({
  build: { outDir: "dist", emptyOutDir: true, chunkSizeWarningLimit: 1000 },
  server: {
    port: 5173,
    proxy: { "/api": { target: `http://127.0.0.1:${process.env.EASY_ENTE_PORT || 8765}`, changeOrigin: true } },
  },
  plugins: [{
    // The Go server puts the per-launch API token into the page; in dev mode it accepts "dev".
    name: "easy-ente-dev-token",
    transformIndexHtml: (html) => (command === "serve" ? html.replace("__API_TOKEN__", "dev") : html),
  }],
}));
