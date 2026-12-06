import { fileURLToPath } from "node:url";
import type { NextConfig } from "next";
import { PHASE_PRODUCTION_BUILD, PHASE_PRODUCTION_SERVER } from "next/constants";
import { resolveDistDir as resolveBuildDist } from "./lib/build-dist";

// Turbopack infers the project root as `frontend/`, but our shared libraries are
// file:-linked from `../packages` (OUTSIDE that inferred root), so Turbopack rejected the
// linked package.json as an out-of-root "Invalid symlink". Point the root at the
// repository root (the common parent of frontend/ and packages/) so the linked package
// sources resolve; transpilePackages has Turbopack transpile their raw TypeScript.
const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

/**
 * distDir isolation is MECHANICAL, not a convention. A `next build` / `next start`
 * ALWAYS writes to a SEPARATE `.next-build` dir from the dev server's `.next`, so a
 * production build can never poison (or be poisoned by) a running dev server's Turbopack
 * cache - which is exactly what corrupted the compiled CSS and 500'd the dev server. The
 * dev server keeps the conventional `.next`. `USEAGENT_BUILD_DIST` still overrides for a
 * caller that wants an explicitly-named isolated dir (e.g. a parallel E2E stack).
 */
function resolveDistDir(phase: string): string {
  return resolveBuildDist(phase === PHASE_PRODUCTION_BUILD || phase === PHASE_PRODUCTION_SERVER);
}

/** How long the /api rewrite waits on a backend response that sends nothing before it
 *  answers a bare 500 (Next's default is 30 s). The backend holds a silent request for up
 *  to 255 s (Bun's maximum idle timeout, backend/src/index.ts) and its slowest routes,
 *  the skill scan and import, answer by 240 s, so just above 255 s the backend always
 *  answers or closes first. Production sends /api from the edge straight to the
 *  backend; this rewrite serves dev, local preview and a self-hosted `next start`. */
const API_PROXY_TIMEOUT_MS = 260_000;

export default function nextConfig(phase: string): NextConfig {
  return {
    output: "standalone",
    // Source maps only for a bundle audit (USEAGENT_BUILD_SOURCEMAPS=1); never in a release image.
    productionBrowserSourceMaps: process.env.USEAGENT_BUILD_SOURCEMAPS === "1",
    turbopack: {
      root: repositoryRoot,
      // root fixes symlink-following into ../packages, but shifts the node_modules base
      // off frontend/; map the bare specifiers straight to the linked package sources.
      // resolveAlias paths are relative to the PROJECT dir (frontend/), not the root.
      resolveAlias: {
        "@useagent/agent-client": "../packages/agent-client/src/index.ts",
        "@useagent/agent-client/wire": "../packages/agent-client/src/wire.ts",
        "@useagent/agent-client/fleet": "../packages/agent-client/src/fleet.ts",
        "@useagent/agent-client/integrations": "../packages/agent-client/src/integrations.ts",
        "@useagent/agent-client/org-changes": "../packages/agent-client/src/org-changes.ts",
        "@useagent/agent-client/provider-connections":
          "../packages/agent-client/src/provider-connections.ts",
        "@useagent/agent-harness": "../packages/agent-harness/src/index.ts",
        "@useagent/agent-harness/canonical": "../packages/agent-harness/src/canonical.ts",
        "@useagent/agent-harness/opencode": "../packages/agent-harness/src/opencode-canonical.ts",
        "@useagent/artifact-workspace": "../packages/artifact-workspace/src/index.ts",
      },
    },
    distDir: resolveDistDir(phase),
    // Barrel-import tree shaking: the lag diagnosis measured the FULL remixicon
    // index riding the shared dev chunks (3227 icons for the handful we use per
    // route). These packages re-export huge surfaces from one entry; rewriting
    // their imports to direct paths keeps route chunks to the icons/components
    // actually referenced.
    experimental: {
      optimizePackageImports: ["@remixicon/react", "react-aria-components"],
      proxyTimeout: API_PROXY_TIMEOUT_MS,
    },
    generateBuildId: async () => process.env.NEXT_PUBLIC_USEAGENT_RELEASE_COMMIT || null,
    // We maintain AGENTS.md by hand — stop Next 16 from regenerating it.
    agentRules: false,
    allowedDevOrigins: ["127.0.0.1"],
    // The port bridge (/api/port-proxy/<thread>/<port>/) needs its trailing
    // slash so a served app's relative links stay inside the bridge; Next's
    // default redirect strips it and loops against the backend's own redirect.
    // proxy.ts keeps the page redirect for every non-API path.
    skipTrailingSlashRedirect: true,
    async rewrites() {
      // Same override lib/backend-fetch.ts honors, so one env var retargets both
      // the server-side fetches and this client-side rewrite (e.g. :3501 locally).
      const origin = process.env.USEAGENT_API_ORIGIN ?? "http://localhost:3201";
      return [
        {
          source: "/api/:path*",
          destination: `${origin}/api/:path*`,
        },
        // The sandbox image registry runners pull through; the backend serves it.
        {
          source: "/v2/:path*",
          destination: `${origin}/v2/:path*`,
        },
      ];
    },
  };
}
