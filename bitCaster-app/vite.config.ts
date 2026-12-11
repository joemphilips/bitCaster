import path from "path";
import { createRequire } from "node:module";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { nodePolyfills } from "vite-plugin-node-polyfills";
import { VitePWA } from "vite-plugin-pwa";
import { CONTENT_SECURITY_POLICY_DIGEST } from "./content-security-policy.js";

const require = createRequire(import.meta.url);

export default defineConfig({
  plugins: [
    react(),
    {
      // The service worker serves the precached index.html with the server headers that it
      // cached. The policy digest makes a policy change also change index.html, so that
      // the service worker fetches index.html, and its policy, again.
      name: "bitcaster-csp-revision",
      transformIndexHtml: () => [
        {
          tag: "meta",
          attrs: { name: "bitcaster-csp", content: CONTENT_SECURITY_POLICY_DIGEST },
          injectTo: "head",
        },
      ],
    },
    nodePolyfills({
      include: ["buffer", "process"],
      globals: {
        Buffer: true,
        global: false,
        process: true,
      },
      protocolImports: false,
    }),
    VitePWA({
      registerType: "autoUpdate",
      includeAssets: ["favicon.ico", "favicon.svg", "apple-touch-icon.png"],
      manifest: {
        name: "bitCaster – Bitcoin Prediction Markets",
        short_name: "bitCaster",
        description:
          "Free, privacy-focused, Bitcoin-native prediction markets powered by Cashu ecash",
        theme_color: "#f7931a",
        background_color: "#0a0a0a",
        display: "standalone",
        scope: "/",
        start_url: "/",
        icons: [
          {
            src: "pwa-192x192.png",
            sizes: "192x192",
            type: "image/png",
          },
          {
            src: "pwa-512x512.png",
            sizes: "512x512",
            type: "image/png",
          },
          {
            // The mark fills the full square, inside the safe zone of a mask.
            src: "pwa-maskable-512x512.png",
            sizes: "512x512",
            type: "image/png",
            purpose: "maskable",
          },
        ],
      },
      workbox: {
        globPatterns: ["**/*.{js,css,html,ico,png,svg,woff2}"],
        maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/.*\/v1\//,
            handler: "NetworkFirst",
            options: {
              cacheName: "mint-api-cache",
              expiration: {
                maxEntries: 50,
                maxAgeSeconds: 60 * 5,
              },
            },
          },
        ],
      },
    }),
  ],
  build: {
    rollupOptions: {
      output: {
        manualChunks(id) {
          // Keep the React runtime in one static, cacheable chunk. This leaves
          // room for app code without raising the per-asset precache limit.
          if (
            id.includes("/node_modules/react/") ||
            id.includes("/node_modules/react-dom/") ||
            id.includes("/node_modules/scheduler/")
          ) {
            return "react-runtime";
          }
          // Keep the real-time client below the same per-asset precache limit.
          // This remains a static import and retains one SignalR module instance.
          if (id.includes("/node_modules/@microsoft/signalr/")) {
            return "signalr";
          }
          // Keep static translation data in its own cacheable asset. This does
          // not defer language setup or add a runtime translation request.
          if (id.includes("/src/i18n/locales/") && id.endsWith(".json")) {
            return "translations";
          }
          // Split chart code from the entry to retain the per-asset precache limit.
          // Both chunks stay in the static module graph and match the precache glob.
          if (
            id.includes("/node_modules/chart.js/") ||
            id.includes("/node_modules/@kurkle/color/")
          ) {
            return "chart";
          }
          // Split the Markdown renderer from the entry to retain the per-asset precache
          // limit. The chunk stays in the static module graph and matches the precache glob.
          if (
            /\/node_modules\/(react-markdown|unified|remark-[^/]+|micromark[^/]*|mdast-util-[^/]+|hast-util-[^/]+|unist-util-[^/]+|vfile[^/]*|html-url-attributes)\//.test(
              id,
            )
          ) {
            return "markdown";
          }
        },
      },
    },
  },
  resolve: {
    alias: [
      { find: "@", replacement: "/src" },
      {
        find: /^@bitcaster\/client-sdk\/(.+)$/,
        replacement: path.resolve(__dirname, "../bitcaster-client-sdk/src/$1"),
      },
      {
        find: /^@bitcaster\/client-sdk$/,
        replacement: path.resolve(__dirname, "../bitcaster-client-sdk/src/index.ts"),
      },
      {
        find: /^@cashu\/cashu-ts$/,
        replacement: path.resolve(__dirname, "../cashu-ts/lib/cashu-ts.es.js"),
      },
      {
        find: /^@noble\/curves\/secp256k1\.js$/,
        replacement: require.resolve("@noble/curves/secp256k1.js"),
      },
      {
        find: /^@noble\/hashes\/sha2\.js$/,
        replacement: require.resolve("@noble/hashes/sha2.js"),
      },
      // NDK uses the tseep event emitter. Its default build calls listeners through
      // functions that it makes with eval, and the server's Content Security Policy
      // blocks eval. This module keeps the default build without eval.
      {
        find: /^tseep$/,
        replacement: path.resolve(__dirname, "src/lib/tseepWithoutEval.ts"),
      },
    ],
  },
  // kormir-wasm is imported with a relative path (`./kormir-wasm-pkg/kormir_wasm`),
  // so it naturally bypasses Vite's dep optimizer — no `optimizeDeps.exclude`
  // needed. The ~3MB .wasm sibling is loaded at runtime via the generated ES
  // shim's `fetch()` call and Vite picks it up as an asset automatically.
  server: {
    port: parseInt(process.env.PORT || "5273"),
    strictPort: true,
    host: true,
    allowedHosts: "all",
    proxy: (() => {
      // BITCASTER_SERVER_URL lets parallel worktree runners point /api and /hubs
      // at a per-slot matching engine (e.g. http://localhost:5100). Falls back to
      // the Aspire-provided env var for the single-worktree workflow, then to
      // the default localhost:5000.
      const serverTarget =
        process.env.BITCASTER_SERVER_URL ??
        process.env.services__apiservice__http__0 ??
        "http://localhost:5000";
      const mintTarget =
        process.env.BITCASTER_MINT_URL ??
        process.env.services__mintd__mint_api__0 ??
        "http://localhost:8085";
      return {
        "/v1": {
          target: mintTarget,
          changeOrigin: true,
          ws: true,
        },
        "/api": {
          target: serverTarget,
          changeOrigin: true,
          xfwd: true,
        },
        "/hubs": {
          target: serverTarget,
          changeOrigin: true,
          xfwd: true,
          ws: true,
        },
      };
    })(),
  },
});
