// Bundled (esbuild, IIFE, global `Det`) and run inside Chromium, WebKit and Firefox by determinism.spec.ts.
import { runGoldenReport } from '../src/sim/golden';
import { replay } from '../src/net/golden-replay';

export { runGoldenReport, replay };
