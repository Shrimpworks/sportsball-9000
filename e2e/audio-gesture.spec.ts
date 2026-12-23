import { expect, test } from '@playwright/test';
import type { AudioCore } from '../src/audio/core';

// Firefox treats Playwright DOM inspections (including trace snapshots) as
// activation. Keep trace events and screenshots, and observe from inside the
// page before the game's capture listener runs. No pre-click page evaluations.
test.use({ trace: { mode: 'on-first-retry', screenshots: true, snapshots: false, sources: true } });

type Point = { x: number; y: number };
type GestureWindow = Window & {
  startReady(point: Point): void;
  beforeClick?: { trusted: boolean; state?: string };
  __sportsball9000AudioCore: AudioCore;
};

test('the first trusted click produces non-silent Web Audio', async ({ page, browserName }) => {
  let ready!: (point: Point) => void;
  const position = new Promise<Point>(resolve => { ready = resolve; });
  await page.exposeFunction('startReady', ready);
  await page.addInitScript(() => {
    const locate = () => {
      const rect = document.querySelector('[data-action="start"]')?.getBoundingClientRect();
      if (!rect?.width || !rect.height) return requestAnimationFrame(locate);
      (window as unknown as GestureWindow).startReady({ x: rect.x + rect.width / 2, y: rect.y + rect.height / 2 });
    };
    requestAnimationFrame(locate);
    window.addEventListener('pointerdown', event => {
      (window as unknown as GestureWindow).beforeClick = { trusted: event.isTrusted, state: document.documentElement.dataset.audio };
    }, { capture: true, once: true });
  });
  await page.goto('/?audio=on');
  const { x, y } = await position;
  await page.mouse.click(x, y);
  await expect(page.getByRole('timer')).toBeVisible();
  const before = await page.evaluate(() => (window as unknown as GestureWindow).beforeClick);
  expect(before?.trusted).toBe(true);
  if (browserName === 'firefox') expect(before?.state).toBe('locked');
  await expect(page.locator('html')).toHaveAttribute('data-audio', 'running');
  const diagnostics = () => page.evaluate(() => (window as unknown as GestureWindow).__sportsball9000AudioCore.diag());
  await expect.poll(async () => (await diagnostics()).firstOutputAt).not.toBeNull();
  if (before?.state === 'locked') {
    const diag = await diagnostics();
    expect(diag.firstGestureAt).not.toBeNull();
    expect(diag.runningAt).toBeGreaterThanOrEqual(diag.firstGestureAt!);
    expect(diag.firstOutputAt).toBeGreaterThanOrEqual(diag.runningAt!);
  }
});
