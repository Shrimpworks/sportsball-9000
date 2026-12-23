// Online play across browser engines: two players in two engines, same pair or mixed, against the
// local relay (wrangler dev --local) and the vite dev server, whose window.__online handle lets the test read
// the rollback state. Each pair:
//   - connects (host, guest joins by typed code), both ready up and play about 20 s with scripted keys;
//   - compares the state hash at every verified checkpoint (one per 60 ticks) both clients reached: they must
//     be identical, and neither client may have had a relay desync/resync;
//   - drops the guest's WebSocket for real (WebSocket.close in that engine): the guest reconnects and both
//     keep the same match;
//   - blurs the guest (document.hasFocus() false and a window blur event, which is what a background tab or
//     another focused window gives the page): held keys are cleared (neutral input, by design), the focus
//     banner shows, and the simulation keeps ticking from the worker timer.
// The test launches each engine itself (like the determinism project), so this is its own project.
//
// What this does NOT prove: Playwright's headless engines do not throttle background tabs or minimised
// windows, so real timer throttling is a manual check (docs/browser-support.md).
import { chromium, expect, firefox, test, webkit, type Browser, type BrowserType, type Page } from '@playwright/test';
import { DEV_PORT } from '../playwright.config';

const ENGINES = { chromium, webkit, firefox } as const;
type Engine = keyof typeof ENGINES;
const PAIRS: [Engine, Engine][] = [
  ['chromium', 'chromium'],
  ['webkit', 'webkit'],
  ['firefox', 'firefox'],
  ['chromium', 'webkit'],
  ['chromium', 'firefox'],
  ['webkit', 'firefox'],
];

const BASE = `http://127.0.0.1:${DEV_PORT}`;
const PLAY_MS = 20_000;

const lobby = (page: Page, part: string) => page.locator(`[data-lobby="${part}"]`);
const online = (page: Page, part: string) => page.locator(`[data-online="${part}"]`);

async function launch(engine: Engine): Promise<Browser> {
  const type: BrowserType = ENGINES[engine];
  // See playwright.config.ts: without a GPU, Chromium's software WebGL starves two game loops.
  return type.launch(engine === 'chromium' ? { args: ['--disable-3d-apis'] } : {});
}

async function newPlayer(browser: Browser, errors: string[], label: string): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 } });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => errors.push(`${label} pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`${label} console.error: ${m.text()}`);
  });
  return page;
}

/** What the test reads through window.__online (dev builds only). */
type Probe = {
  state: string | null;
  tick: number;
  resyncs: number;
  epoch: number;
  closed: boolean;
  /** tick -> state hash for the verified checkpoints the client still holds. */
  hashes: [number, string][];
};

const probe = (page: Page): Promise<Probe> =>
  page.evaluate(() => {
    type Rb = { tick: number; verified: Map<number, unknown> };
    type Client = { state: string; rb: Rb | null; stats: { resyncs: number }; epoch: number; closed: boolean };
    type Session = { client: Client | null; sim: { hashSaved(s: unknown): string } | null };
    const s = (window as unknown as { __online?: Session }).__online;
    const c = s?.client ?? null;
    const rb = c?.rb ?? null;
    const sim = s?.sim ?? null;
    return {
      state: c?.state ?? null,
      tick: rb?.tick ?? 0,
      resyncs: c?.stats.resyncs ?? 0,
      epoch: c?.epoch ?? 0,
      closed: c?.closed ?? false,
      hashes: rb && sim ? [...rb.verified.entries()].map(([t, v]) => [t, sim.hashSaved(v)] as [number, string]) : [],
    };
  });

/** Read both clients and merge their verified checkpoint hashes into the running maps. */
async function collect(pages: Page[], seen: Map<number, string>[]): Promise<Probe[]> {
  const probes = await Promise.all(pages.map(probe));
  probes.forEach((p, i) => {
    for (const [t, h] of p.hashes) seen[i]!.set(t, h);
  });
  return probes;
}

/** A few seconds of scripted play on one page: move around, sprint (hold and tap), pass, shoot, switch. */
async function playScript(page: Page, rounds: number, offset: number): Promise<void> {
  const moves = ['KeyD', 'KeyW', 'KeyA', 'KeyS', 'ArrowRight', 'ArrowUp'];
  for (let i = 0; i < rounds; i++) {
    const key = moves[(i + offset) % moves.length]!;
    await page.keyboard.down(key);
    if (i % 3 === 0) await page.keyboard.down('ShiftLeft'); // hold to sprint
    await page.waitForTimeout(220);
    if (i % 3 === 0) await page.keyboard.up('ShiftLeft');
    if (i % 4 === 1) await page.keyboard.press('ShiftLeft'); // tap: toggle the sprint latch
    await page.keyboard.press(['Space', 'KeyJ', 'KeyK', 'KeyL'][(i + offset) % 4]!);
    await page.waitForTimeout(150);
    await page.keyboard.up(key);
  }
}

for (const [hostEngine, guestEngine] of PAIRS) {
  test(`online ${hostEngine} (host) <-> ${guestEngine} (guest): play, identical hashes, reconnect, blur`, async () => {
    test.setTimeout(150_000);
    const errors: string[] = [];
    const hb = await launch(hostEngine);
    const gb = guestEngine === hostEngine ? hb : await launch(guestEngine);
    try {
      const h = await newPlayer(hb, errors, `host(${hostEngine})`);
      const g = await newPlayer(gb, errors, `guest(${guestEngine})`);

      // Connect: host a room, guest joins by typed code.
      await h.goto(`${BASE}/`);
      await h.locator('[data-screen="landing"]').getByRole('button', { name: 'Play Online' }).click();
      await online(h, 'menu').getByRole('button', { name: 'Host a room' }).click();
      await expect(lobby(h, 'title')).toHaveText('Waiting for opponent');
      const code = /Room ([A-HJ-NP-Z2-9]{5,6})$/.exec(((await lobby(h, 'room').textContent()) ?? '').trim())![1]!;
      const howTo = h.getByRole('dialog', { name: 'How to play' });
      await expect(howTo).toBeVisible();
      await h.keyboard.press('Escape');
      await expect(howTo).toBeHidden();

      await g.goto(`${BASE}/`);
      await g.locator('[data-screen="landing"]').getByRole('button', { name: 'Play Online' }).click();
      await online(g, 'menu').getByRole('button', { name: 'Join a room' }).click();
      await online(g, 'code').fill(code);
      await online(g, 'join').getByRole('button', { name: 'Join' }).click();
      for (const p of [h, g]) await expect(lobby(p, 'title')).toHaveText('Opponent joined');

      // Ready up (R on the keyboard) and wait for the match to run on both.
      for (const p of [h, g]) await p.keyboard.press('KeyR');
      await expect.poll(async () => (await Promise.all([h, g].map(probe))).map((p) => p.state), { timeout: 25_000 }).toEqual(['playing', 'playing']);
      await expect.poll(async () => Math.min(...(await Promise.all([h, g].map(probe))).map((p) => p.tick)), { timeout: 15_000 }).toBeGreaterThan(120);

      // About 20 s of scripted play on both sides at once, sampling the verified hashes as it goes.
      const seen = [new Map<number, string>(), new Map<number, string>()];
      const until = Date.now() + PLAY_MS;
      const sampler = (async () => {
        while (Date.now() < until) {
          await collect([h, g], seen);
          await h.waitForTimeout(400);
        }
      })();
      await Promise.all([playScript(h, 40, 0), playScript(g, 40, 3), sampler]);
      await collect([h, g], seen);

      const compare = (): { common: number; diff: number[] } => {
        const common = [...seen[0]!.keys()].filter((t) => seen[1]!.has(t));
        return { common: common.length, diff: common.filter((t) => seen[0]!.get(t) !== seen[1]!.get(t)) };
      };
      const before = compare();
      expect(before.diff, `checkpoints whose hash differs between ${hostEngine} and ${guestEngine}`).toEqual([]);
      expect(before.common).toBeGreaterThanOrEqual(10); // ~20 s at one checkpoint a second
      for (const p of await Promise.all([h, g].map(probe))) {
        expect(p.resyncs, 'relay desync reports').toBe(0);
        expect(p.epoch).toBe(0);
      }

      // Socket drop: close the guest's real WebSocket. The client sees the close, reconnects at once on a NEW
      // socket (then every 2 s, within the 30 s window) and resumes the same match from the relay's input log.
      type Live = { __online: { client: { transport: { close(): void } } }; __dropped?: unknown };
      await g.evaluate(() => {
        const w = window as unknown as Live;
        w.__dropped = w.__online.client.transport;
        w.__online.client.transport.close();
      });
      await expect.poll(() => g.evaluate(() => {
        const w = window as unknown as Live & { __online: { client: { transport: unknown; closed: boolean; state: string; rb: unknown } } };
        const c = w.__online.client;
        return c.transport !== w.__dropped && !c.closed && c.state === 'playing' && c.rb !== null;
      }), { timeout: 20_000 }).toBe(true);
      const tickAfter = (await probe(g)).tick;
      await expect.poll(async () => (await probe(g)).tick, { timeout: 10_000 }).toBeGreaterThan(tickAfter + 120);
      await expect(online(g, 'problem')).toBeHidden();

      // Blur the guest mid-match while a key is held. By design (no pause online, no autopilot), held keys are
      // cleared so the guest sends neutral input, the page asks for focus, and the sim keeps ticking.
      await g.keyboard.down('KeyD');
      const sampleMove = () =>
        g.evaluate(() => (window as unknown as { __online: { d: { sampleInput(): { move: { x: number; y: number } } } } }).__online.d.sampleInput().move);
      await expect.poll(sampleMove).toEqual({ x: 1, y: 0 });
      await g.evaluate(() => {
        Document.prototype.hasFocus = () => false;
        window.dispatchEvent(new Event('blur'));
      });
      await expect(online(g, 'needs-focus')).toBeVisible();
      await expect.poll(sampleMove).toEqual({ x: 0, y: 0 });
      const blurredAt = (await probe(g)).tick;
      await expect.poll(async () => (await probe(g)).tick, { timeout: 10_000 }).toBeGreaterThan(blurredAt + 120);
      await g.keyboard.up('KeyD');
      await g.evaluate(() => {
        Document.prototype.hasFocus = () => true;
        window.dispatchEvent(new Event('focus'));
      });
      await expect(online(g, 'needs-focus')).toBeHidden();

      // Still the same match on both after the drop and the blur: more checkpoints, all identical, no resync.
      const settle = Date.now() + 4_000;
      while (Date.now() < settle) {
        await collect([h, g], seen);
        await h.waitForTimeout(400);
      }
      const after = compare();
      expect(after.diff, 'checkpoint hashes after reconnect and blur').toEqual([]);
      expect(after.common).toBeGreaterThan(before.common);
      for (const p of await Promise.all([h, g].map(probe))) expect(p.resyncs, 'relay desync reports').toBe(0);
      expect(errors).toEqual([]);
      test.info().annotations.push({
        type: 'result',
        description: `${hostEngine} ${hb.version()} <-> ${guestEngine} ${gb.version()}: ${after.common} identical checkpoints (${before.common} before the drop), 0 resyncs`,
      });
    } finally {
      await hb.close();
      if (gb !== hb) await gb.close();
    }
  });
}
