import { defineConfig } from "vite-plus";

/**
 * Builds the browser auth client into hashed static assets in dist/.
 * The server reads dist/.vite/manifest.json to find the hashed file names.
 * No HTML entry: pages are server-rendered.
 */
export default defineConfig({
  build: {
    outDir: "dist",
    emptyOutDir: true,
    manifest: true,
    target: "es2022",
    rollupOptions: {
      input: { app: "src/app.ts" },
      output: {
        entryFileNames: "assets/[name]-[hash].js",
        chunkFileNames: "assets/[name]-[hash].js",
        assetFileNames: "assets/[name]-[hash][extname]",
      },
    },
  },
  server: {
    // `vp dev` serves the client; API and pages are proxied to the local server.
    proxy: { "^/(?!@|src/|node_modules/).*": { target: "http://localhost:3000" } },
  },
});
