import { expect, test } from '@playwright/test';
import type { AudioCore } from '../src/audio/core';
import { clockSeconds, screen, visibleClock, watchErrors } from './helpers';

// Sound (docs/audio.md). Headless browsers cannot be listened to, so these check the plumbing: audio is off by default
// under automation (the rest of the suite stays deterministic and quiet), ?audio=on unlocks an AudioContext on the
// first click (or starts at once where the browser allows audio, with a hint shown while it waits), the crowd samples
// load, the match runs with sound on, and the mute controls work and persist.
// <html data-audio> shows the engine state: off | locked | running.

const audioState = (page: import('@playwright/test').Page) => page.locator('html').getAttribute('data-audio');

test.describe('sound', () => {
  test('off by default under automation: no AudioContext, the game still runs', async ({ page }) => {
    const { errors } = watchErrors(page);
    await page.goto('/');
    await expect(screen(page, 'landing')).toBeVisible();
    expect(await audioState(page)).toBe('off');
    await screen(page, 'landing').getByRole('button', { name: 'Start Match' }).click();
    await expect(visibleClock(page)).toHaveText(/^1:(30|29)$/);
    expect(await audioState(page)).toBe('off');
    expect(errors).toEqual([]);
  });

  test('?audio=on: the first click unlocks audio, samples load, a match plays with sound', async ({ page }) => {
    const { errors } = watchErrors(page);
    const samples: string[] = [];
    page.on('response', (r) => {
      if (/\/audio\/crowd-[a-z]+\.mp3$/.test(r.url()) && r.ok()) samples.push(r.url().split('/').pop()!);
    });
    await page.goto('/?audio=on');
    const landing = screen(page, 'landing');
    await expect(landing).toBeVisible();
    // Either the browser let audio start without a gesture (the menu music plays at once, no hint), or it waits for
    // one: then the "Click anywhere to enable sound" hint shows. Never a silent mystery.
    const hint = page.locator('[data-audio-hint]');
    // Let the page settle past the hint delay (700 ms): an allowed pre-gesture start resolves within it. A documented
    // fixed wait: there is no DOM signal for "the browser will not start audio by itself".
    await page.waitForTimeout(1200);
    const before = await audioState(page);
    expect(['locked', 'running']).toContain(before);
    if (before === 'locked') await expect(hint).toBeVisible();
    else await expect(hint).toBeHidden();
    await expect(landing.getByRole('button', { name: 'Sound: On' })).toBeVisible();
    await expect(landing.getByRole('button', { name: 'Music: On' })).toBeVisible();

    await landing.getByRole('button', { name: 'Start Match' }).click();
    await expect.poll(() => audioState(page)).toBe('running');
    // Running alone does not prove the output graph has rendered any samples.
    const diagnostics = () => page.evaluate(() =>
      (window as unknown as { __sportsball9000AudioCore: AudioCore }).__sportsball9000AudioCore.diag());
    await expect.poll(async () => (await diagnostics()).firstOutputAt).not.toBeNull();
    if (before === 'locked') {
      const diag = await diagnostics();
      expect(diag.firstGestureAt).not.toBeNull();
      expect(diag.runningAt).toBeGreaterThanOrEqual(diag.firstGestureAt!);
      expect(diag.firstOutputAt).toBeGreaterThanOrEqual(diag.runningAt!);
    }
    await expect(hint).toBeHidden();
    await expect.poll(() => samples.sort()).toEqual(['crowd-ambience.mp3', 'crowd-cheer.mp3', 'crowd-groan.mp3']);
    // ...and decode in this engine (MP3 cut on frame boundaries).
    await expect.poll(() => page.locator('html').getAttribute('data-audio-samples')).toBe('3');
    const start = await clockSeconds(page);
    await expect.poll(() => clockSeconds(page), { timeout: 15_000 }).toBeLessThan(start);

    // Pause: the full sound controls; M mutes and the controls follow.
    await page.keyboard.press('Escape');
    const paused = screen(page, 'paused');
    await expect(paused).toBeVisible();
    await expect(paused.locator('[data-sound-volume]')).toHaveCount(3);
    await page.keyboard.press('KeyM');
    await expect(paused.getByRole('button', { name: 'Sound: Off' })).toBeVisible();
    await expect(paused.locator('[data-sound-volume="master"]')).toBeDisabled();
    await paused.getByRole('button', { name: 'Sound: Off' }).click();
    await expect(paused.getByRole('button', { name: 'Sound: On' })).toBeVisible();
    await paused.locator('[data-sound-volume="music"]').fill('20');
    expect(errors).toEqual([]);
  });

  test('settings persist across a reload', async ({ page }) => {
    await page.goto('/?audio=on');
    const landing = screen(page, 'landing');
    await landing.getByRole('button', { name: 'Music: On' }).click();
    await page.keyboard.press('KeyM');
    await expect(landing.getByRole('button', { name: 'Sound: Off' })).toBeVisible();
    await page.reload();
    await expect(screen(page, 'landing').getByRole('button', { name: 'Sound: Off' })).toBeVisible();
    await expect(screen(page, 'landing').getByRole('button', { name: 'Music: Off' })).toBeVisible();
  });
});
