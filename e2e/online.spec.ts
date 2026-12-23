// Online play against a local relay (wrangler dev --local, started by playwright.config.ts) with the
// production build, in two independent browser contexts. Every test uses its own fresh room code.
import { expect, test, type Browser, type BrowserContext, type Page } from '@playwright/test';
import { DEV_PORT } from '../playwright.config';
import { ROOM_CODE_ERRORS } from '../src/net/room-code';
import { DEFAULT_DIFFICULTY } from '../src/game/config';
import { DIFFICULTY_LABELS } from '../src/ui/screens';
import { clockSeconds, openLanding, screen, visibleClock, waitOutResultGuard, watchErrors } from './helpers';

const lobby = (page: Page, part: string) => page.locator(`[data-lobby="${part}"]`);
const online = (page: Page, part: string) => page.locator(`[data-online="${part}"]`);
const clock = visibleClock;
const howTo = (page: Page) => page.getByRole('dialog', { name: 'How to play' });

/**
 * Each player gets its own context on the worker's shared browser, so the test closes them itself (afterEach):
 * a context left open keeps its game page running, and the pages of finished tests pile up. Chromium shrugs
 * that off; WebKit on a 2-CPU, 7 GB CI runner runs out of memory a few tests later.
 */
const contexts: BrowserContext[] = [];
test.afterEach(async () => {
  await Promise.all(contexts.splice(0).map((c) => c.close()));
});

/** `dev`: the Vite dev server, whose build exposes window.__online (rollback state and checkpoint hashes). */
async function newPlayer(browser: Browser, opts: { dev?: boolean } = {}): Promise<Page> {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 720 }, ...(opts.dev ? { baseURL: `http://127.0.0.1:${DEV_PORT}` } : {}) });
  contexts.push(ctx);
  const page = await ctx.newPage();
  watchErrors(page);
  return page;
}

/**
 * The host sees the How to play panel once per session (a modal that swallows every key but Esc).
 * Close it the way a player does: wait for it, press Esc.
 */
async function dismissHowTo(page: Page): Promise<void> {
  await expect(howTo(page)).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(howTo(page)).toBeHidden();
}

/**
 * Landing -> Play Online -> Host a room. Resolves with the room code once the lobby shows it.
 * By default also closes the host's auto-shown How to play panel (see dismissHowTo).
 */
async function host(page: Page, opts: { dismissHowTo?: boolean; ai?: string } = {}): Promise<string> {
  await openLanding(page);
  await screen(page, 'landing').getByRole('button', { name: 'Play Online' }).click();
  await expect(online(page, 'menu')).toBeVisible();
  if (opts.ai) await online(page, 'ai-level').selectOption(opts.ai);
  await online(page, 'menu').getByRole('button', { name: 'Host a room' }).click();
  await expect(lobby(page, 'title')).toHaveText('Waiting for opponent');
  const text = (await lobby(page, 'room').textContent()) ?? '';
  const m = /Room ([A-HJ-NP-Z2-9]{5,6})$/.exec(text.trim());
  expect(m, `room code in "${text}"`).not.toBeNull();
  await expect(lobby(page, 'code')).toHaveText(m![1]!); // the code, large, to read out or type
  if (opts.dismissHowTo !== false) await dismissHowTo(page);
  return m![1]!;
}

/** Landing -> Play Online -> Join a room -> type the code -> Join. */
async function joinByTyping(page: Page, code: string): Promise<void> {
  await openLanding(page);
  await screen(page, 'landing').getByRole('button', { name: 'Play Online' }).click();
  await online(page, 'menu').getByRole('button', { name: 'Join a room' }).click();
  await expect(online(page, 'join')).toBeVisible();
  await online(page, 'code').fill(code);
  await online(page, 'join').getByRole('button', { name: 'Join' }).click();
}

/** The verified checkpoint hashes (tick -> hash, one per 60 ticks) and the match seed, via window.__online (dev builds). */
const checkpoints = (page: Page): Promise<{ seed: number | null; tick: number; resyncs: number; hashes: [number, string][] }> =>
  page.evaluate(() => {
    type Rb = { tick: number; verified: Map<number, unknown> };
    type Client = { rb: Rb | null; params: { seed: number } | null; stats: { resyncs: number } };
    type Session = { client: Client | null; sim: { hashSaved(s: unknown): string } | null };
    const s = (window as unknown as { __online?: Session }).__online;
    const rb = s?.client?.rb ?? null;
    const sim = s?.sim ?? null;
    return {
      seed: s?.client?.params?.seed ?? null,
      tick: rb?.tick ?? 0,
      resyncs: s?.client?.stats.resyncs ?? 0,
      hashes: rb && sim ? [...rb.verified.entries()].map(([t, v]) => [t, sim.hashSaved(v)] as [number, string]) : [],
    };
  });

async function bothInLobby(a: Page, b: Page): Promise<void> {
  for (const p of [a, b]) await expect(lobby(p, 'title')).toHaveText('Opponent joined');
}

/** Both players press R; waits for the 3-2-1 and then for the match HUD with a running clock on both. */
async function readyUpAndPlay(a: Page, b: Page): Promise<void> {
  for (const p of [a, b]) {
    await p.bringToFront();
    await p.keyboard.press('KeyR');
  }
  for (const p of [a, b]) await expect(lobby(p, 'countdown')).toBeVisible({ timeout: 15_000 });
  for (const p of [a, b]) await expect(clock(p)).toHaveText(/^1:(30|29|28)$/, { timeout: 20_000 });
  for (const p of [a, b]) {
    const t = await clockSeconds(p);
    await expect.poll(() => clockSeconds(p), { timeout: 15_000 }).toBeLessThan(t);
  }
}

test.describe('online play (local relay)', () => {
  test('host creates a room, guest joins by typed code, both ready up and play; the away view is flipped', async ({ browser }) => {
    const [h, g] = [await newPlayer(browser), await newPlayer(browser)];
    const code = await host(h);
    await joinByTyping(g, ` ${code.toLowerCase().slice(0, 2)} ${code.toLowerCase().slice(2)} `); // as a friend might type it
    await bothInLobby(h, g);
    // No pick: the shared default AI level (the same as the solo opponent's default), shown in both lobbies.
    for (const p of [h, g]) await expect(lobby(p, 'ai')).toHaveText(`AI teammates: ${DIFFICULTY_LABELS[DEFAULT_DIFFICULTY]}`);
    await expect(lobby(h, 'side')).toContainText('You are Home');
    await expect(lobby(g, 'side')).toContainText('You are Away');

    await readyUpAndPlay(h, g);
    // Host is home with the normal view; the guest (away) sees the flipped HUD so both attack to the right.
    await expect(h.locator('[data-view="away"]')).toHaveCount(0);
    await expect(g.locator('[data-view="away"]')).toHaveCount(1);
    await expect(h.locator('[data-hud="home-you"]:visible')).toHaveCount(1);
    await expect(h.locator('[data-hud="away-you"]:visible')).toHaveCount(0);
    await expect(g.locator('[data-hud="away-you"]:visible')).toHaveCount(1);
    await expect(g.locator('[data-hud="home-you"]:visible')).toHaveCount(0);
  });

  test('guest joins through the invite link (?join=CODE)', async ({ browser }) => {
    const [h, g] = [await newPlayer(browser), await newPlayer(browser)];
    const code = await host(h);
    const link = await lobby(h, 'invite-url').inputValue();
    expect(link).toContain(`join=${code}`);
    await g.goto(link);
    await bothInLobby(h, g);
    await expect(lobby(g, 'room')).toHaveText(`Room ${code}`);
  });

  test("the host's auto-shown How to play panel appears once, blocks keys, and closes with Esc so ready-up works", async ({ browser }) => {
    const [h, g] = [await newPlayer(browser), await newPlayer(browser)];
    const code = await host(h, { dismissHowTo: false });
    // Auto-shown to the host, as a modal dialog, with the "Got it" close button.
    await expect(howTo(h)).toBeVisible();
    await expect(howTo(h).getByRole('button', { name: 'Got it' })).toBeVisible();

    await joinByTyping(g, code);
    await bothInLobby(h, g);
    // The panel is modal: R is swallowed, so the host is still not ready (the Ready button reports aria-pressed).
    await h.bringToFront();
    await h.keyboard.press('KeyR');
    await expect(howTo(h)).toBeVisible();
    await expect(lobby(h, 'ready')).toHaveAttribute('aria-pressed', 'false');

    // Esc closes it; now R readies up (the lobby shows the pressed state).
    await h.keyboard.press('Escape');
    await expect(howTo(h)).toBeHidden();
    await h.keyboard.press('KeyR');
    await expect(lobby(h, 'ready')).toHaveAttribute('aria-pressed', 'true');

    // The Ready button works with the mouse too: the guest readies up by clicking, and the match starts.
    await g.bringToFront();
    await expect(howTo(g)).toHaveCount(0); // only the Home seat gets the auto-shown panel; the Away guest does not
    await lobby(g, 'ready').click();
    for (const p of [h, g]) await expect(lobby(p, 'countdown')).toBeVisible({ timeout: 15_000 });

    // Once the match runs the panel stays closed.
    await expect(howTo(h)).toBeHidden();
  });

  test('the How to play button reopens the panel, and Back closes it without touching the ready state', async ({ browser }) => {
    const [h, g] = [await newPlayer(browser), await newPlayer(browser)];
    const code = await host(h);
    await joinByTyping(g, code);
    await bothInLobby(h, g);
    await lobby(h, 'howto').click();
    await expect(howTo(h)).toBeVisible();
    await h.keyboard.press('Escape');
    await expect(howTo(h)).toBeHidden();
    await lobby(h, 'ready').click();
    await expect(lobby(h, 'ready')).toHaveAttribute('aria-pressed', 'true');
  });

  test('the host can leave the room and return to the menu', async ({ browser }) => {
    const h = await newPlayer(browser);
    await host(h);
    await lobby(h, 'leave').click();
    await expect(screen(h, 'landing')).toBeVisible();
    await expect(screen(h, 'landing').getByRole('button', { name: 'Start Match' })).toBeVisible();

    // The panel is shown once per session: hosting again in the same tab does not reopen it.
    await screen(h, 'landing').getByRole('button', { name: 'Play Online' }).click();
    await online(h, 'menu').getByRole('button', { name: 'Host a room' }).click();
    await expect(lobby(h, 'title')).toHaveText('Waiting for opponent');
    await expect(howTo(h)).toBeHidden();
  });

  test('invalid room codes get a friendly message', async ({ browser }) => {
    const p = await newPlayer(browser);
    await openLanding(p);
    await screen(p, 'landing').getByRole('button', { name: 'Play Online' }).click();
    await online(p, 'menu').getByRole('button', { name: 'Join a room' }).click();
    await online(p, 'code').fill('ABC0O'); // 0 and O are not in the alphabet
    await expect(online(p, 'message')).toHaveText(ROOM_CODE_ERRORS.lookalike);
    await expect(online(p, 'join').getByRole('button', { name: 'Join' })).toBeDisabled();
    // Too short: no nagging while typing, the reason after Enter.
    await online(p, 'code').fill('K7Q');
    await expect(online(p, 'message')).toHaveText('');
    await online(p, 'code').press('Enter');
    await expect(online(p, 'message')).toHaveText(ROOM_CODE_ERRORS.short);

    // A bad code in an invite link lands on the same Join form with the explanation.
    await p.goto('/?join=ZZ');
    await expect(online(p, 'join')).toBeVisible();
    await expect(online(p, 'message')).toHaveText(ROOM_CODE_ERRORS.short);
    await expect(online(p, 'join').getByRole('button', { name: 'Join' })).toBeDisabled();
    await online(p, 'join').getByRole('button', { name: 'Back' }).click();
    await expect(online(p, 'menu')).toBeVisible();
  });

  test('a code nobody hosts says so (no empty waiting room), and Edit the code keeps it with Join enabled', async ({ browser }) => {
    const p = await newPlayer(browser);
    await joinByTyping(p, 'ZZZZZ');
    await expect(online(p, 'problem-title')).toHaveText('No game found for ZZZZZ');
    await expect(lobby(p, 'title')).toBeHidden();
    await online(p, 'problem').getByRole('button', { name: 'Edit the code' }).click();
    await expect(online(p, 'code')).toHaveValue('ZZZZZ');
    await expect(online(p, 'code')).toBeFocused();
    await expect(online(p, 'join').getByRole('button', { name: 'Join' })).toBeEnabled(); // it used to stay "Joining…"
  });

  test('a third player is told the room already has two players, and can host their own room', { tag: '@cpu-heavy' }, async ({ browser }) => {
    const [h, g, extra] = [await newPlayer(browser), await newPlayer(browser), await newPlayer(browser)];
    const code = await host(h);
    await joinByTyping(g, code);
    await bothInLobby(h, g);
    await joinByTyping(extra, code);
    await expect(online(extra, 'problem-title')).toHaveText('This room already has two players');
    await expect(lobby(h, 'title')).toHaveText('Opponent joined'); // the two players are unaffected
    // Try another code: back on the form with the code kept and Join usable (no reload).
    await online(extra, 'problem').getByRole('button', { name: 'Try another code' }).click();
    await expect(online(extra, 'code')).toHaveValue(code);
    await expect(online(extra, 'join').getByRole('button', { name: 'Join' })).toBeEnabled();
    await online(extra, 'code').press('Enter');
    await expect(online(extra, 'problem-title')).toHaveText('This room already has two players');
    // Host your own room: a fresh room of their own.
    await online(extra, 'problem').getByRole('button', { name: 'Host your own room' }).click();
    await expect(lobby(extra, 'title')).toHaveText('Waiting for opponent');
    await expect(lobby(extra, 'code')).not.toHaveText(code);
  });

  test('joining a room whose match has ended says so, and leaves the remaining player alone', { tag: '@cpu-heavy' }, async ({ browser }) => {
    test.setTimeout(240_000);
    const [h, g, late] = [await newPlayer(browser), await newPlayer(browser), await newPlayer(browser)];
    const code = await host(h);
    await joinByTyping(g, code);
    await bothInLobby(h, g);
    await readyUpAndPlay(h, g);
    for (const p of [h, g]) await expect(online(p, 'result')).toBeVisible({ timeout: 150_000 });
    // Both still on the result screen: a newcomer cannot take a seat.
    await joinByTyping(late, code);
    await expect(online(late, 'problem-title')).toHaveText('This room already has two players');
    // The guest leaves; now the room only holds a finished match.
    await waitOutResultGuard(g);
    await online(g, 'result').getByRole('button', { name: 'Leave room' }).click();
    await expect(online(h, 'rematch-note')).toHaveText('Opponent left the room');
    await online(late, 'problem').getByRole('button', { name: 'Try another code' }).click();
    await expect(online(late, 'join').getByRole('button', { name: 'Join' })).toBeEnabled();
    await online(late, 'code').press('Enter');
    await expect(online(late, 'problem-title')).toHaveText('This match has ended');
    await expect(online(h, 'result')).toBeVisible(); // not reset or disconnected under the host
    await expect(online(h, 'rematch-note')).toHaveText('Opponent left the room');
  });

  test('full match, the rematch request shows on the other side, then a swapped-sides countdown starts by itself', { tag: '@cpu-heavy' }, async ({ browser }) => {
    test.setTimeout(240_000); // a real 90 s match plus countdowns and stoppages
    const [h, g] = [await newPlayer(browser, { dev: true }), await newPlayer(browser, { dev: true })];
    const code = await host(h, { ai: 'legend' });
    await joinByTyping(g, code);
    await bothInLobby(h, g);
    for (const p of [h, g]) await expect(lobby(p, 'ai')).toHaveText('AI teammates: Legend'); // the host's pick, on both
    await readyUpAndPlay(h, g);
    const firstSeed = (await checkpoints(h)).seed;

    for (const p of [h, g]) await expect(online(p, 'result')).toBeVisible({ timeout: 150_000 });
    for (const p of [h, g]) expect(await p.locator('[data-online="stats"] tbody tr').count()).toBeGreaterThanOrEqual(4);
    // Same match on both machines: each score is the other one mirrored.
    const hostScore = ((await online(h, 'score').textContent()) ?? '').trim();
    const guestScore = ((await online(g, 'score').textContent()) ?? '').trim();
    const [a, b] = hostScore.split(/[–-]/);
    expect(guestScore).toBe(`${b}–${a}`);

    // The host asks: the guest SEES the request before agreeing; the host waits.
    await waitOutResultGuard(h);
    const hostRematch = online(h, 'result').getByRole('button', { name: 'Rematch' });
    await hostRematch.click();
    await expect(online(h, 'rematch-note')).toHaveText('Waiting for your opponent to accept');
    await expect(online(h, 'result').locator('[data-online-action="rematch"]')).toHaveText('Waiting for opponent…');
    await expect(online(h, 'result').locator('[data-online-action="rematch"]')).toHaveAttribute('aria-disabled', 'true');
    await expect(online(g, 'rematch-note')).toHaveText('Opponent wants a rematch. Press Rematch to accept.');
    await expect(online(g, 'rematch-note')).toHaveAttribute('aria-live', 'polite');
    await expect(online(g, 'result')).toBeVisible(); // nothing starts until the guest accepts
    await expect(lobby(h, 'countdown')).toBeHidden();

    // The guest accepts with the keyboard (focus is on Rematch): straight into the 3-2-1, nobody presses Ready.
    await g.bringToFront();
    await expect(online(g, 'result').getByRole('button', { name: 'Rematch' })).toBeFocused();
    await g.keyboard.press('Enter');
    for (const p of [h, g]) {
      await expect(lobby(p, 'title')).toHaveText('Rematch starting…', { timeout: 5_000 });
      await expect(lobby(p, 'countdown')).toBeVisible();
      await expect(lobby(p, 'ready')).toBeHidden();
      await expect(lobby(p, 'ai')).toHaveText('AI teammates: Legend'); // carried over
    }
    await expect(lobby(h, 'side')).toContainText('You are Away');
    await expect(lobby(g, 'side')).toContainText('You are Home');
    // the guest is Home for the first time, but How to play never opens over the rematch countdown (for anyone).
    for (const p of [h, g]) await expect(howTo(p)).toBeHidden();

    for (const p of [h, g]) await expect(clock(p)).toHaveText(/^1:(30|29|28)$/, { timeout: 10_000 });
    for (const p of [h, g]) {
      const t = await clockSeconds(p);
      await expect.poll(() => clockSeconds(p), { timeout: 15_000 }).toBeLessThan(t);
    }
    await expect(h.locator('[data-view="away"]')).toHaveCount(1);
    await expect(g.locator('[data-view="away"]')).toHaveCount(0);
    for (const p of [h, g]) await expect(howTo(p)).toBeHidden();

    // A fresh match (new seed) and the same state on both machines at every verified checkpoint.
    await expect.poll(async () => (await checkpoints(g)).hashes.length, { timeout: 20_000 }).toBeGreaterThanOrEqual(4);
    const [hc, gc] = [await checkpoints(h), await checkpoints(g)];
    expect(hc.seed).not.toBeNull();
    expect(hc.seed).toBe(gc.seed);
    expect(hc.seed).not.toBe(firstSeed);
    const gh = new Map(gc.hashes);
    const common = hc.hashes.filter(([t]) => gh.has(t));
    expect(common.length).toBeGreaterThanOrEqual(3);
    expect(common.filter(([t, hash]) => gh.get(t) !== hash), 'checkpoints whose hash differs between the two players').toEqual([]);
    expect(hc.resyncs + gc.resyncs).toBe(0);
  });
});
