import { defineConfig, devices } from '@playwright/test';

// End-to-end suite. Runs in CI on pushes to main only (see .github/workflows/e2e.yml), never on pull requests.
//   npm run e2e               chromium project: solo, spectate, online (needs `npm run build` with VITE_RELAY_URL; the script does it)
//   npm run e2e:browsers      webkit and firefox projects (same specs) plus online-engines (two players across engine pairs)
//   npm run e2e:determinism   golden replay hashes across Node, Chromium, WebKit and Firefox
// The project has no @types/node; the config only reads environment variables.
declare const process: { env: Record<string, string | undefined> };

const CI = !!process.env.CI;

export const PREVIEW_PORT = 4173; // vite preview of the production build
export const DEV_PORT = 5174; // vite dev server: only for the one spec that needs dev hooks (window.__arena)
export const RELAY_PORT = 8787; // wrangler dev --local (server/)

// The determinism project needs no servers; E2E_NO_SERVERS=1 keeps them from starting.
const servers = process.env.E2E_NO_SERVERS
  ? []
  : [
      {
        command: `npm run preview -- --host 127.0.0.1 --port ${PREVIEW_PORT} --strictPort`,
        url: `http://127.0.0.1:${PREVIEW_PORT}/`,
        reuseExistingServer: !CI,
        timeout: 60_000,
      },
      {
        command: `npm run dev -- --host 127.0.0.1 --port ${DEV_PORT} --strictPort`,
        url: `http://127.0.0.1:${DEV_PORT}/`,
        reuseExistingServer: !CI,
        timeout: 60_000,
      },
      {
        command: `npx --prefix server wrangler dev --local --port ${RELAY_PORT} --config server/wrangler.jsonc`,
        url: `http://127.0.0.1:${RELAY_PORT}/health`,
        reuseExistingServer: !CI,
        timeout: 120_000,
      },
    ];

export default defineConfig({
  testDir: 'e2e',
  fullyParallel: false,
  forbidOnly: CI,
  retries: CI ? 1 : 0,
  workers: CI ? 2 : undefined,
  timeout: 60_000,
  expect: { timeout: 10_000 },
  reporter: CI ? [['list'], ['html', { open: 'never' }]] : [['list']],
  outputDir: 'test-results',
  use: {
    baseURL: `http://127.0.0.1:${PREVIEW_PORT}`,
    viewport: { width: 1280, height: 720 },
    trace: 'on-first-retry',
    screenshot: 'only-on-failure',
    video: 'off',
  },
  webServer: servers,
  projects: [
    {
      name: 'chromium',
      testIgnore: /(determinism|online-engines)\.spec\.ts/,
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1280, height: 720 },
        // CI runners have no GPU, so WebGL means software rendering (SwiftShader) at full CPU per page; with
        // two or three pages open (online tests) the game loops starve. Without WebGL, Phaser.AUTO falls
        // back to its Canvas renderer, which this simple court draws cheaply. Behaviour under test is the same.
        launchOptions: { args: ['--disable-3d-apis'] },
      },
    },
    {
      // Same app specs in Playwright's WebKit build (Safari's engine, not Safari itself). Not a required check.
      name: 'webkit',
      testIgnore: /(determinism|online-engines)\.spec\.ts/,
      use: { ...devices['Desktop Safari'], viewport: { width: 1280, height: 720 } },
    },
    {
      // Same app specs in Playwright's Firefox build. Not a required check.
      name: 'firefox',
      testIgnore: /(determinism|online-engines)\.spec\.ts/,
      use: {
        ...devices['Desktop Firefox'],
        viewport: { width: 1280, height: 720 },
        launchOptions: {
          firefoxUserPrefs: {
            // Require user activation, including for Web Audio. Silence only the final device output.
            'media.autoplay.default': 5,
            'media.autoplay.block-webaudio': true,
            'media.autoplay.blocking_policy': 0,
            'media.volume_scale': '0.0',
          },
        },
      },
    },
    {
      // Two players in two engines (same or mixed) against the local relay; launches each engine itself.
      name: 'online-engines',
      testMatch: /online-engines\.spec\.ts/,
    },
    {
      // Launches Chromium, WebKit and Firefox itself (one test per engine); no page of the app is involved.
      name: 'determinism',
      testMatch: /determinism\.spec\.ts/,
    },
  ],
});
