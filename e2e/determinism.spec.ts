// Cross-engine determinism: the same seeded simulation must produce the same state hashes in Node (the
// reference, V8), Chromium (V8), WebKit (JavaScriptCore, Safari's engine) and Firefox (SpiderMonkey). Two
// replays are compared at every 60th tick: (1) six AI-vs-AI matches (src/sim/golden.ts) and (2) a recorded
// two-human input log (src/net/golden/replay-1.json) through the real two-human sim. A mismatch names the
// first diverging tick and, for the two-human log, the first differing state field.
//
// The simulation uses only + - * / sqrt and Math.imul; engines do differ in the last digit of sin, cos, tan,
// log, cbrt and hypot, which is why this check exists: it fails the moment one of those leaks into src/game.
import { build } from 'esbuild';
import { chromium, expect, firefox, test, webkit } from '@playwright/test';
import fixtureJson from '../src/net/golden/replay-1.json' with { type: 'json' };
import { compareGolden, mathProbe, runGoldenReport, type GoldenReport } from '../src/sim/golden';
import { firstDiff, firstMismatch, replay, type GoldenFixture } from '../src/net/golden-replay';

const fixture = fixtureJson as unknown as GoldenFixture;
const ENGINES = { chromium, webkit, firefox } as const;

let bundle = '';
let reference: { solo: GoldenReport; human: ReturnType<typeof replay> };

test.beforeAll(async () => {
  const out = await build({
    entryPoints: [new URL('./determinism-entry.ts', import.meta.url).pathname],
    bundle: true,
    format: 'iife',
    globalName: 'Det',
    write: false,
    target: 'es2020',
    logLevel: 'error',
  });
  bundle = out.outputFiles[0]!.text;
  reference = { solo: runGoldenReport('node'), human: replay(fixture) };
});

test('the reference replays are sane', () => {
  expect(reference.solo.results.length).toBeGreaterThanOrEqual(6);
  expect(reference.solo.results.reduce((n, r) => n + r.checkpoints.length, 0)).toBeGreaterThan(500);
  expect(reference.human.checkpoints.length).toBeGreaterThan(90);
});

// Negative control: if one engine rounded sqrt differently the replay would diverge. Simulate that in
// Chromium and require the comparison to notice, so a passing run above means something.
test('the comparison detects a float difference (negative control)', async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.goto('about:blank');
    await page.addScriptTag({ content: bundle });
    await page.evaluate(`globalThis.F = ${JSON.stringify(fixture)}; const s = Math.sqrt; Math.sqrt = (x) => Math.fround(s(x));`);
    const solo = (await page.evaluate("Det.runGoldenReport('perturbed')")) as GoldenReport;
    const diverged = compareGolden(reference.solo.results, solo.results);
    expect(diverged.length).toBeGreaterThan(0);
    expect(diverged[0]!.tick).toBeGreaterThan(0);
    const human = (await page.evaluate('Det.replay(F)')) as ReturnType<typeof replay>;
    const mm = firstMismatch(reference.human.checkpoints, human.checkpoints);
    expect(mm).not.toBeNull();
    expect(mm!.tick % 60).toBe(0);
  } finally {
    await browser.close();
  }
});

for (const [name, type] of Object.entries(ENGINES)) {
  test(`${name} reproduces the Node reference`, async () => {
    test.setTimeout(120_000);
    const browser = await type.launch();
    try {
      const page = await browser.newPage();
      await page.goto('about:blank');
      await page.addScriptTag({ content: bundle });
      await page.evaluate(`globalThis.F = ${JSON.stringify(fixture)}`);

      // (1) AI-vs-AI golden matches.
      const solo = (await page.evaluate("Det.runGoldenReport('browser')")) as GoldenReport;
      const diverged = compareGolden(reference.solo.results, solo.results);
      expect(diverged, `${name} AI-vs-AI replay diverged: ${diverged.map((d) => `${d.id} at tick ${d.tick} (node ${d.reference}, ${name} ${d.actual})`).join('; ')}`).toEqual([]);

      // (2) Recorded two-human input log, with the first differing state field on a mismatch.
      const human = (await page.evaluate('Det.replay(F)')) as ReturnType<typeof replay>;
      const mm = firstMismatch(reference.human.checkpoints, human.checkpoints);
      if (mm) {
        let where = 'state differs between checkpoints';
        for (let t = Math.max(0, mm.tick - 59); t <= mm.tick; t += 1) {
          const a = JSON.parse(replay(fixture, 60, t).stateJson!) as unknown;
          const b = JSON.parse((await page.evaluate(`Det.replay(F, 60, ${t}).stateJson`)) as string) as unknown;
          const d = firstDiff(a, b);
          if (d) {
            where = `first differing state at tick ${t}: ${d.path} node ${JSON.stringify(d.a)} vs ${name} ${JSON.stringify(d.b)}`;
            break;
          }
        }
        throw new Error(`${name} two-human replay diverged at checkpoint tick ${mm.tick} (node ${mm.expected}, ${name} ${mm.actual}); ${where}`);
      }
      expect(human.checkpoints.length).toBe(reference.human.checkpoints.length);

      // Informational: the engines really do differ on functions the sim must not use.
      const differing = Object.keys(mathProbe()).filter((k) => mathProbe()[k] !== solo.probe[k]);
      test.info().annotations.push({ type: 'math-probe', description: `${differing.length} of ${Object.keys(solo.probe).length} Math results differ from Node (expected for WebKit/Firefox)` });
    } finally {
      await browser.close();
    }
  });
}
