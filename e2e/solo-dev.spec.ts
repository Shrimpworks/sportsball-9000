// The one spec that needs dev hooks (window.__arena exists only in `vite` dev): it proves keyboard input
// reaches the simulation. Everything else drives the production build.
import { expect, test } from '@playwright/test';
import { DEV_PORT } from '../playwright.config';
import { startSoloWithKeyboard } from './helpers';

test.use({ baseURL: `http://127.0.0.1:${DEV_PORT}` });

type Arena = {
  state: {
    tick: number;
    controlledId: { home: number | null };
    ball: { carrierId: number | null; position: { x: number; y: number }; velocity: { x: number; y: number } };
    athletes: { id: number; team: string; recoveryTicks: number; facing: { x: number; y: number }; position: { x: number; y: number }; stamina: number }[];
  } | null;
};
const controlled = (page: import('@playwright/test').Page) =>
  page.evaluate(() => {
    const s = (window as unknown as { __arena: Arena }).__arena.state!;
    const a = s.athletes.find((x) => x.id === s.controlledId.home)!;
    return { id: a.id, x: a.position.x, y: a.position.y, stamina: a.stamina };
  });

test.describe('keyboard reaches the simulation (dev hooks)', () => {
  test('WASD moves the controlled athlete and Shift spends stamina', async ({ page }) => {
    await page.goto('/');
    await startSoloWithKeyboard(page);
    const start = await controlled(page);

    await page.keyboard.down('KeyD');
    await expect.poll(async () => (await controlled(page)).x, { timeout: 10_000 }).toBeGreaterThan(start.x + 20);
    await page.keyboard.up('KeyD');

    await page.keyboard.down('KeyW');
    const mid = await controlled(page);
    await expect.poll(async () => (await controlled(page)).y, { timeout: 10_000 }).toBeLessThan(mid.y - 20);
    await page.keyboard.up('KeyW');

    await page.keyboard.down('KeyS');
    await page.keyboard.down('ShiftLeft');
    await expect.poll(async () => (await controlled(page)).stamina, { timeout: 10_000 }).toBeLessThan(0.9);
    await page.keyboard.up('ShiftLeft');
    await page.keyboard.up('KeyS');
  });

  // Shift tap-toggle end to end, so each engine's key events (code, repeat, timing) are covered,
  // not just the unit-tested input layer.
  test('a Shift tap latches sprint: moving without Shift held spends stamina', async ({ page }) => {
    await page.goto('/');
    await startSoloWithKeyboard(page);
    await page.keyboard.press('ShiftLeft'); // a tap (well under SPRINT_TAP_MS)
    await page.keyboard.down('KeyS');
    await expect.poll(async () => (await controlled(page)).stamina, { timeout: 10_000 }).toBeLessThan(0.9);
    await page.keyboard.up('KeyS');
  });

  for (const how of ['Esc pause', 'window blur'] as const) {
    test(`a latched sprint is cleared by ${how}: after resuming, moving does not spend stamina`, async ({ page }) => {
      await page.goto('/');
      await startSoloWithKeyboard(page);
      // Pin control to one athlete for the whole check. Otherwise a teammate collects the kickoff ball,
      // control follows it, and the athlete measured below is then AI-driven and may sprint on its own
      // The controlled athlete carries and the opponents are frozen, so control cannot move.
      const meId = await page.evaluate(() => {
        const s = (window as unknown as { __arena: Arena }).__arena.state!;
        const me = s.athletes.find((a) => a.id === s.controlledId.home)!;
        for (const a of s.athletes) if (a.team === 'away') a.recoveryTicks = 1_000_000;
        s.ball.carrierId = me.id;
        s.ball.velocity = { x: 0, y: 0 };
        s.ball.position = { x: me.position.x + me.facing.x * 16, y: me.position.y + me.facing.y * 16 };
        return me.id;
      });
      await page.keyboard.press('ShiftLeft'); // latch
      if (how === 'Esc pause') await page.keyboard.press('Escape');
      else await page.evaluate(() => window.dispatchEvent(new Event('blur')));
      const paused = page.locator('[data-screen="paused"]');
      await expect(paused).toBeVisible();
      await paused.getByRole('button', { name: 'Resume' }).click();
      await expect(paused).toBeHidden();
      const me = await controlled(page);
      expect(me.id).toBe(meId);
      const sim = () =>
        page.evaluate((id) => {
          const s = (window as unknown as { __arena: Arena }).__arena.state!;
          return { tick: s.tick, ctl: s.controlledId.home, carrier: s.ball.carrierId, stamina: s.athletes.find((a) => a.id === id)!.stamina };
        }, me.id);
      await page.keyboard.down('KeyS');
      await expect.poll(async () => (await controlled(page)).y, { timeout: 10_000 }).toBeGreaterThan(me.y + 20);
      // Walk for 90 more simulation ticks (1.5 s of play), counted in ticks rather than wall-clock time:
      // a still-latched sprint drains stamina well past 0.01 in that time (the tap test above).
      const from = (await sim()).tick;
      await expect.poll(async () => (await sim()).tick, { timeout: 10_000 }).toBeGreaterThanOrEqual(from + 90);
      const end = await sim();
      expect(end.ctl).toBe(me.id); // still the athlete we measure, so the stamina below is the human's
      expect(end.carrier).toBe(me.id);
      expect(end.stamina).toBeGreaterThanOrEqual(me.stamina - 0.01);
      await page.keyboard.up('KeyS');
    });
  }
});

// The keeper hold hint takes the legend's own box: it must never touch the court and must
// keep the legend's margin under it, at every window size (one-row legend and the wrapped fallback alike).
type Staged = { state: { athletes: { id: number; team: string; role: string; holdTicks: number; position: { x: number; y: number }; facing: { x: number; y: number } }[]; controlledId: { home: number | null }; ball: { carrierId: number | null; velocity: { x: number; y: number }; position: { x: number; y: number } } } | null };

for (const viewport of [
  { width: 1280, height: 720 },
  { width: 1366, height: 768 },
  { width: 1024, height: 600 },
  { width: 700, height: 600 },
]) {
  test.describe(`keeper hold hint at ${viewport.width}x${viewport.height}`, () => {
    test.use({ viewport });

    test('sits in the legend box: not on the court, with room under it', async ({ page }) => {
      await page.goto('/');
      await startSoloWithKeyboard(page);
      await page.evaluate(() => {
        const s = (window as unknown as { __arena: Staged }).__arena.state!;
        const k = s.athletes.find((a) => a.team === 'home' && a.role === 'keeper')!;
        s.controlledId.home = k.id;
        s.ball.carrierId = k.id;
        s.ball.velocity = { x: 0, y: 0 };
        s.ball.position = { x: k.position.x + k.facing.x * 16, y: k.position.y + k.facing.y * 16 };
        k.holdTicks = 200;
      });
      const hint = page.locator('[data-hud="keeper"]');
      await expect(hint).toBeVisible();
      const box = (await hint.boundingBox())!;
      const legend = (await page.locator('.arena-legend').boundingBox())!;
      const canvas = (await page.locator('.arena-court-stage canvas').boundingBox())!;
      // Inside the legend box (and so inside the viewport, with the legend's own margin under it).
      expect(box.x).toBeGreaterThanOrEqual(legend.x - 1);
      expect(box.x + box.width).toBeLessThanOrEqual(legend.x + legend.width + 1);
      expect(box.y).toBeGreaterThanOrEqual(legend.y - 1);
      expect(box.y + box.height).toBeLessThanOrEqual(legend.y + legend.height + 1);
      expect(viewport.height - (box.y + box.height)).toBeGreaterThanOrEqual(8);
      // Never over the court.
      expect(canvas.y + canvas.height).toBeLessThanOrEqual(box.y);
      // The controls row is hidden while it shows, so no legend fragments peek out beside it.
      await expect(page.locator('.arena-legend > ul')).toHaveCSS('visibility', 'hidden');
    });
  });
}
