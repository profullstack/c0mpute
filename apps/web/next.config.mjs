import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  // better-sqlite3 is a native module; keep it out of the bundle.
  // quickjs-emscripten loads its .wasm at runtime (lib/mosh/sandbox.ts): keep it out of the bundle.
  // The Akash SDK (lib/gpu-cloud/akash-chain.ts) is large and picks its own build at runtime.
  serverExternalPackages: ["@akashnetwork/chain-sdk", "@cosmjs/amino", "@cosmjs/proto-signing", "better-sqlite3", "@dbml/core", "quickjs-emscripten", "quickjs-emscripten-core", "@jitl/quickjs-wasmfile-release-sync"],
  // c0mpute.com landing — served at the apex. Per-plugin dashboards
  // (transcode, coinpay, infernet) will mount as separate Next apps
  // under /transcode, /coinpay, /infernet once we build them; for v1
  // the CLI is the entire UX.
  trailingSlash: false,

  // Bun monorepo: Turbopack can't infer the workspace root reliably,
  // so pin it to the repo root explicitly. Without this, Next 16 errors
  // with "We couldn't find the Next.js package" on Railway builds.
  turbopack: {
    root: path.resolve(__dirname, "..", ".."),
  },

  async redirects() {
    return [
      // www.c0mpute.com → c0mpute.com (any path).
      {
        source: "/:path*",
        has: [{ type: "host", value: "www.c0mpute.com" }],
        destination: "https://c0mpute.com/:path*",
        permanent: true,
      },
      // The node handbook lives at /book; the old landing path 301s there.
      // Only the exact path: /books/run-a-c0mpute-node/download (emailed links) stays.
      { source: "/books/run-a-c0mpute-node", destination: "/book", permanent: true },
      // /vpn and /openvpn → the Scallion Network page (the only VPN docs).
      // Temporary: a working VPN may get its own page later.
      { source: "/vpn", destination: "/scallion", permanent: false },
      { source: "/openvpn", destination: "/scallion", permanent: false },
      // /releases/latest/<artifact> → GitHub Releases latest download.
      // GitHub maintains the redirect from `latest/download/<file>` to
      // whichever the most recent release is, so we don't have to track
      // versions on c0mpute.com.
      {
        source: "/releases/latest/:artifact",
        destination:
          "https://github.com/profullstack/c0mpute/releases/latest/download/:artifact",
        permanent: false,
      },
      // /releases/<version>/<artifact> → GitHub Releases pinned version.
      {
        source: "/releases/:version/:artifact",
        destination:
          "https://github.com/profullstack/c0mpute/releases/download/:version/:artifact",
        permanent: false,
      },
    ];
  },
};

export default nextConfig;
