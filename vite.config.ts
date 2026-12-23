import { defineConfig } from 'vitest/config';
import { netlogMiddleware } from './src/dev/netlog-middleware.ts';
import { thirdPartyNotices } from './scripts/third-party-notices.mjs';

// The project has no @types/node; the config only reads environment variables.
declare const process: { env: Record<string, string | undefined> };

/**
 * DEV MODE (docs/dev-mode.md): the staging-only settings menu exists in `npm run dev` and in builds made with
 * VITE_DEV_MODE=1 (the staging deploy workflow). Everywhere else `__DEV_MODE__` is the literal `false`, so the
 * bundler drops the menu, its lazy chunk and its strings from the production build (a test scans the bundle).
 */
export const devModeEnabled = (command: string, env: Record<string, string | undefined>): boolean =>
  command === 'serve' || env.VITE_DEV_MODE === '1';

export default defineConfig(({ command }) => ({
  define: { __DEV_MODE__: JSON.stringify(devModeEnabled(command, process.env)) },
  plugins: [
    {
      // DEV ONLY: online-play diagnostics upload endpoint (writes /tmp/arena-net-logs). apply:'serve' keeps it out of builds.
      name: 'arena-netlog',
      apply: 'serve',
      configureServer(server) {
        server.middlewares.use(netlogMiddleware() as never); // no @types/node: handler is typed structurally
      },
    },
    // BUILD ONLY: writes dist/THIRD_PARTY_NOTICES.txt from the lockfile and keeps a license header on third-party chunks.
    // Fails the build on a non-permissive or unknown license.
    thirdPartyNotices(),
  ],
  // Relative base so the static build runs from any folder or host path.
  base: './',
  build: {
    // Phaser is a single large dependency; keep the warning meaningful for app code.
    chunkSizeWarningLimit: 2000,
  },
  test: {
    // Pure simulation/AI tests run in node. DOM tests opt in with
    // `// @vitest-environment jsdom` at the top of the file.
    environment: 'node',
    include: ['src/**/*.test.ts', 'server/src/**/*.test.ts', 'scripts/**/*.test.{ts,mjs}'],
  },
}));
