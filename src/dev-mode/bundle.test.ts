// The production guarantee (docs/dev-mode.md): a default `vite build` contains none of the DEV MODE menu's code or
// strings, and a VITE_DEV_MODE=1 build (staging) does. Builds the real app twice into node_modules/.cache.
import { describe, expect, it } from 'vitest';
import { build } from 'vite';
import { devModeEnabled } from '../../vite.config';
import { DEV_MODE_ATTR, DEV_MODE_TITLE, DEV_STORAGE_KEY } from './registry';

// The project has no @types/node; reach fs/env through process (as styles.test.ts does).
type Fs = { readdirSync(p: string, o: { recursive: true }): string[]; readFileSync(p: string, enc: 'utf8'): string; statSync(p: string): { isFile(): boolean } };
type Proc = { env: Record<string, string | undefined>; getBuiltinModule(id: 'node:fs'): Fs };
const proc = (globalThis as unknown as { process: Proc }).process;
const fs = proc.getBuiltinModule('node:fs');

/** Strings that exist only in the DEV MODE menu. */
const MARKERS = [DEV_MODE_TITLE, DEV_MODE_ATTR, DEV_STORAGE_KEY, 'deviceGateBypass', '__arenaDev', 'dev-mode-panel', 'aistylehome'];

async function buildWith(flag: string | undefined, dir: string): Promise<string> {
  const before = proc.env.VITE_DEV_MODE;
  if (flag === undefined) delete proc.env.VITE_DEV_MODE;
  else proc.env.VITE_DEV_MODE = flag;
  const outDir = new URL(`../../node_modules/.cache/${dir}/`, import.meta.url).pathname;
  try {
    await build({ configFile: new URL('../../vite.config.ts', import.meta.url).pathname, mode: 'production', logLevel: 'silent', build: { outDir, emptyOutDir: true } });
  } finally {
    if (before === undefined) delete proc.env.VITE_DEV_MODE;
    else proc.env.VITE_DEV_MODE = before;
  }
  return fs
    .readdirSync(outDir, { recursive: true })
    .map((f) => `${outDir}${f}`)
    .filter((f) => fs.statSync(f).isFile() && /\.(js|css|html)$/.test(f))
    .map((f) => fs.readFileSync(f, 'utf8'))
    .join('\n');
}

describe('DEV MODE is compiled out of production builds', () => {
  it('the flag: on for the dev server and VITE_DEV_MODE=1 builds only', () => {
    expect(devModeEnabled('serve', {})).toBe(true);
    expect(devModeEnabled('build', {})).toBe(false);
    expect(devModeEnabled('build', { VITE_DEV_MODE: '1' })).toBe(true);
    for (const v of ['0', 'true', 'yes', '']) expect(devModeEnabled('build', { VITE_DEV_MODE: v }), v).toBe(false);
  });

  it('a default (production) build has none of the menu strings; a staging (VITE_DEV_MODE=1) build has them', async () => {
    const prod = await buildWith(undefined, 'dev-mode-prod');
    expect(prod.length).toBeGreaterThan(100_000); // really the app
    for (const m of MARKERS) expect(prod.includes(m), `production bundle contains "${m}"`).toBe(false);
    const staging = await buildWith('1', 'dev-mode-staging');
    for (const m of MARKERS) expect(staging.includes(m), `staging bundle lacks "${m}"`).toBe(true);
  }, 120_000);
});
