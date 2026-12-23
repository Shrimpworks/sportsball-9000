// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi, type Mock } from 'vitest';
import { DEFAULT_DIFFICULTY } from '../game/config';
import { ROOM_CODE_ERROR, ROOM_CODE_ERRORS } from '../net/room-code';
import type { OnlineActions, OnlineHud, OnlineProblem, OnlineResultView, OnlineUi, OnlineView } from '../online/types';
import { lobbyModel } from './lobby';
import {
  CHROMIUM_NOTICE,
  hudCopy,
  mountOnline,
  problemCopy,
  resultCopy,
} from './online';
import { RESULT_INPUT_GUARD_MS } from './screens';
import { HOWTO_HIDE_KEY, HOWTO_SEEN_KEY, type StorageLike } from './howto';

const PROBLEMS: OnlineProblem[] = [
  { kind: 'bad-code', code: 'K0QXM' },
  { kind: 'room-full' },
  { kind: 'unreachable' },
  { kind: 'reconnecting', secondsLeft: 24 },
  { kind: 'forfeit-loss' },
  { kind: 'peer-gone', secondsLeft: 20 },
  { kind: 'forfeit-win' },
  { kind: 'version' },
  { kind: 'aborted' },
  { kind: 'busy' },
  { kind: 'room-timeout' },
  { kind: 'room-not-found', code: 'ZZZZZ' },
  { kind: 'in-match' },
  { kind: 'match-ended' },
  { kind: 'rate-limited' },
];

const hud = (over: Partial<OnlineHud> = {}): OnlineHud => ({
  room: 'K7QXM',
  side: 'away',
  rttMs: 55,
  quality: 'good',
  opponent: 'ok',
  hasFocus: true,
  ...over,
});

const resultView = (over: Partial<OnlineResultView> = {}): OnlineResultView => ({
  side: 'home',
  score: { home: 3, away: 1 },
  rows: [
    { label: 'Shots', home: '7', away: '4' },
    { label: 'Passes completed', home: '9/12', away: '5/10' },
    { label: 'Checks', home: '3', away: '6' },
    { label: 'Possession', home: '60%', away: '40%' },
  ],
  rematch: 'idle',
  opponentLeft: false,
  connection: 'ok',
  forfeit: false,
  ...over,
});

describe('problemCopy (player-facing)', () => {
  it('has a title, body and primary action for every kind, with no dev jargon', () => {
    for (const p of PROBLEMS) {
      const v = problemCopy(p);
      expect(v.title.length).toBeGreaterThan(3);
      expect(v.body.length).toBeGreaterThan(3);
      expect(v.primary.label.length).toBeGreaterThan(1);
      for (const text of [v.title, v.body]) expect(text).not.toMatch(/websocket|relay|tick|rollback|exception|undefined|NaN/i);
    }
  });

  it('matches the agreed wording', () => {
    expect(problemCopy({ kind: 'bad-code', code: 'x' }).body).toBe(ROOM_CODE_ERROR);
    expect(problemCopy({ kind: 'unreachable' }).title).toBe('Couldn’t reach the game server');
    expect(problemCopy({ kind: 'unreachable' }).primary).toEqual({ label: 'Try again', action: 'retry' });
    expect(problemCopy({ kind: 'reconnecting', secondsLeft: 30 })).toMatchObject({
      title: 'Reconnecting…',
      body: '30 s left to get back into the match.',
    });
    expect(problemCopy({ kind: 'forfeit-loss' }).title).toBe('Connection lost: match forfeited');
    expect(problemCopy({ kind: 'peer-gone', secondsLeft: 30 })).toMatchObject({
      title: 'Opponent disconnected',
      body: 'They have 30 s to reconnect.',
    });
    expect(problemCopy({ kind: 'forfeit-win' }).title).toBe('You win by forfeit');
    expect(problemCopy({ kind: 'version' }).body).toBe('Your game version differs from your opponent. Refresh to update.');
    expect(problemCopy({ kind: 'version' }).primary.action).toBe('refresh');
  });

  it('join refusals say what happened and offer a next step (never "Room unavailable")', () => {
    expect(problemCopy({ kind: 'room-full' })).toMatchObject({
      title: 'This room already has two players',
      primary: { label: 'Host your own room', action: 'host' },
      secondary: { label: 'Try another code', action: 'openJoin' },
    });
    expect(problemCopy({ kind: 'in-match' })).toMatchObject({ title: 'A match is already being played in this room', primary: { action: 'host' } });
    expect(problemCopy({ kind: 'match-ended' })).toMatchObject({ title: 'This match has ended', primary: { action: 'host' }, secondary: { action: 'openJoin' } });
    expect(problemCopy({ kind: 'room-not-found', code: 'ZZZZZ' })).toMatchObject({
      title: 'No game found for ZZZZZ',
      primary: { label: 'Edit the code', action: 'openJoin' },
      secondary: { label: 'Try again', action: 'retry' },
    });
    expect(problemCopy({ kind: 'room-not-found', code: 'ZZZZZ' }).body).toMatch(/typo/);
    expect(problemCopy({ kind: 'rate-limited' })).toMatchObject({ title: 'Too many tries', primary: { action: 'retry' }, secondary: { action: 'menu' } });
    for (const p of PROBLEMS) expect(problemCopy(p).title).not.toMatch(/unavailable/i);
    // "Back to menu" means the Play Online menu everywhere (it used to drop the player on the landing screen).
    for (const p of PROBLEMS) {
      const c = problemCopy(p);
      for (const b of [c.primary, c.secondary]) if (b?.label === 'Back to menu') expect(b.action).toBe('menu');
    }
  });

  it('rounds seconds up and never shows a negative or odd value', () => {
    expect(problemCopy({ kind: 'reconnecting', secondsLeft: 29.2 }).body).toContain('30 s');
    expect(problemCopy({ kind: 'reconnecting', secondsLeft: -3 }).body).toContain('0 s');
    expect(problemCopy({ kind: 'peer-gone', secondsLeft: Number.NaN }).body).toContain('0 s');
  });
});

describe('hudCopy / resultCopy', () => {
  it('formats the badge, ping and banners', () => {
    expect(hudCopy(hud({ rttMs: 42.4 }))).toMatchObject({
      badge: 'Online · room K7QXM · you are AWAY',
      ping: '42 ms',
      quality: 'good',
      opponentBanner: null,
      needsFocus: false,
    });
    expect(hudCopy(hud({ side: 'home', rttMs: null, quality: 'unknown' }))).toMatchObject({
      badge: 'Online · room K7QXM · you are HOME',
      ping: '— ms',
    });
    expect(hudCopy(hud({ opponent: 'silent' })).opponentBanner).toBe('Opponent not responding…');
    expect(hudCopy(hud({ opponent: 'gone' })).opponentBanner).toBe('Opponent disconnected');
    expect(hudCopy(hud({ hasFocus: false })).needsFocus).toBe(true);
  });

  it('reads the result from your seat, you first', () => {
    const home = resultCopy(resultView());
    expect(home).toMatchObject({ headline: 'You win', score: '3–1' });
    expect(home.rows[0]).toEqual({ label: 'Shots', you: '7', them: '4' });
    const away = resultCopy(resultView({ side: 'away' }));
    expect(away).toMatchObject({ headline: 'You lose', score: '1–3' });
    expect(away.rows[0]).toEqual({ label: 'Shots', you: '4', them: '7' });
    expect(away.rows[3]).toEqual({ label: 'Possession', you: '40%', them: '60%' });
    expect(resultCopy(resultView({ score: { home: 1, away: 1 } })).headline).toBe('Draw');
  });

  it('picks the note: own connection > opponent left > rematch state > forfeit', () => {
    expect(resultCopy(resultView({ connection: 'closed', opponentLeft: true })).note).toBe('The room has closed, so a rematch is not possible');
    expect(resultCopy(resultView({ connection: 'reconnecting', rematch: 'waiting' })).note).toBe('Connection lost. Reconnecting…');
    expect(resultCopy(resultView({ opponentLeft: true, rematch: 'waiting' })).note).toBe('Opponent left the room');
    expect(resultCopy(resultView({ rematch: 'opponent-ready' })).note).toBe('Opponent wants a rematch. Press Rematch to accept.');
    expect(resultCopy(resultView({ rematch: 'waiting' })).note).toBe('Waiting for your opponent to accept');
    expect(resultCopy(resultView({ forfeit: true })).note).toBe('The match ended by forfeit');
    expect(resultCopy(resultView()).note).toBe('');
  });
});

describe('mountOnline', () => {
  let host: HTMLElement;
  let ui: OnlineUi;
  let act: Record<keyof OnlineActions, Mock>;
  let reload: Mock;

  const q = <T extends HTMLElement = HTMLElement>(s: string): T => {
    const e = host.querySelector<T>(s);
    if (!e) throw new Error(`missing ${s}`);
    return e;
  };
  const visible = (e: HTMLElement): boolean => {
    for (let n: HTMLElement | null = e; n; n = n.parentElement) if (n.hidden) return false;
    return true;
  };
  const action = (name: string) => q<HTMLButtonElement>(`[data-online-action="${name}"]`);
  const field = () => q<HTMLInputElement>('[data-online="code"]');
  const type = (value: string) => {
    const input = field();
    input.value = value;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    return input;
  };
  const submit = () => q<HTMLFormElement>('form').dispatchEvent(new Event('submit', { cancelable: true, bubbles: true }));
  const key = (k: string, target: Element = document.activeElement ?? document.body) => {
    const e = new KeyboardEvent('keydown', { key: k, bubbles: true, cancelable: true });
    target.dispatchEvent(e);
    return e;
  };
  const show = (v: OnlineView) => ui.setView(v);
  const joinView = (over: Partial<Extract<OnlineView, { kind: 'join' }>> = {}): OnlineView => ({
    kind: 'join',
    code: '',
    error: null,
    busy: false,
    ...over,
  });

  beforeEach(() => {
    host = document.createElement('div');
    document.body.append(host);
    act = {
      host: vi.fn(),
      openJoin: vi.fn(),
      join: vi.fn(),
      back: vi.fn(),
      retry: vi.fn(),
      ready: vi.fn(),
      rematch: vi.fn(),
      leave: vi.fn(),
      menu: vi.fn(),
    };
    reload = vi.fn();
    ui = mountOnline(host, act as unknown as OnlineActions, { reload });
  });
  afterEach(() => {
    vi.useRealTimers();
    ui.destroy();
    host.remove();
  });

  describe('menu', () => {
    it('offers Host, Join and Back with the Chrome notice, focusing Host', () => {
      show({ kind: 'menu', chromiumNotice: true });
      expect(q('[data-online="menu"] h2').textContent).toBe('Play Online');
      expect(['host', 'open-join', 'back'].map((n) => action(n).textContent)).toEqual(['Host a room', 'Join a room', 'Back']);
      expect(q('[data-online="browser-notice"]').textContent).toBe(CHROMIUM_NOTICE);
      expect(CHROMIUM_NOTICE).toMatch(/Chrome or Edge/);
      expect(document.activeElement).toBe(action('host'));
    });

    it('hides the notice when the view says so', () => {
      show({ kind: 'menu', chromiumNotice: false });
      expect(visible(q('[data-online="browser-notice"]'))).toBe(false);
    });

    it('host picks the AI level for the other eight athletes: the shared default (as solo), all five levels', () => {
      show({ kind: 'menu', chromiumNotice: true });
      const select = q<HTMLSelectElement>('[data-online="ai-level"]');
      expect(host.querySelector(`label[for="${select.id}"]`)!.textContent).toBe('AI teammates');
      expect([...select.options].map((o) => o.value)).toEqual(['rookie', 'amateur', 'pro', 'allstar', 'legend']);
      expect([...select.options].map((o) => o.textContent)).toEqual(['Rookie', 'Amateur', 'Pro', 'All-Star', 'Legend']);
      expect(select.value).toBe(DEFAULT_DIFFICULTY);
      expect(select.value).toBe('amateur');
      action('host').click();
      expect(act.host).toHaveBeenCalledWith(DEFAULT_DIFFICULTY);
    });

    it('Host a room passes the chosen level and the choice survives re-renders and re-entry', () => {
      show({ kind: 'menu', chromiumNotice: true });
      const select = q<HTMLSelectElement>('[data-online="ai-level"]');
      select.value = 'legend';
      select.dispatchEvent(new Event('change', { bubbles: true }));
      show({ kind: 'menu', chromiumNotice: true });
      expect(select.value).toBe('legend');
      show({ kind: 'join', code: '', error: null, busy: false });
      show({ kind: 'menu', chromiumNotice: true });
      expect(select.value).toBe('legend');
      action('host').click();
      expect(act.host).toHaveBeenLastCalledWith('legend');
    });

    it('Join does not carry the level, and the select does not hijack Esc or arrow keys', () => {
      show({ kind: 'menu', chromiumNotice: true });
      const select = q<HTMLSelectElement>('[data-online="ai-level"]');
      select.focus();
      expect(key('ArrowDown').defaultPrevented).toBe(false);
      expect(key('Escape').defaultPrevented).toBe(false);
      expect(act.back).not.toHaveBeenCalled();
      action('open-join').click();
      expect(act.openJoin).toHaveBeenCalledWith();
    });

    it('routes host, openJoin and back', () => {
      show({ kind: 'menu', chromiumNotice: true });
      action('host').click();
      action('open-join').click();
      action('back').click();
      expect([act.host, act.openJoin, act.back].map((m) => m.mock.calls.length)).toEqual([1, 1, 1]);
      expect(act.join).not.toHaveBeenCalled();
    });

    it('arrow keys, Home and End move focus; Esc goes back', () => {
      show({ kind: 'menu', chromiumNotice: true });
      key('ArrowDown');
      expect(document.activeElement).toBe(action('open-join'));
      key('End');
      expect(document.activeElement).toBe(action('back'));
      key('ArrowDown');
      expect(document.activeElement).toBe(action('host'));
      key('ArrowUp');
      expect(document.activeElement).toBe(action('back'));
      key('Home');
      expect(document.activeElement).toBe(action('host'));
      expect(key('Escape').defaultPrevented).toBe(true);
      expect(act.back).toHaveBeenCalledTimes(1);
    });
  });

  describe('join', () => {
    it('shows a labelled code field, focused, with a live message region and Join disabled', () => {
      show(joinView());
      const input = field();
      expect(document.activeElement).toBe(input);
      expect(host.querySelector(`label[for="${input.id}"]`)!.textContent).toBe('Room code');
      expect(q('[data-online="message"]').getAttribute('role')).toBe('alert');
      expect(input.getAttribute('autocapitalize')).toBe('characters');
      expect(action('join').disabled).toBe(true);
    });

    it('uppercases and strips separators as the player types', () => {
      show(joinView());
      expect(type('k7q xm').value).toBe('K7QXM');
      expect(type('k7q-xm').value).toBe('K7QXM');
    });

    it('enables Join only for a valid code, and joins with the field text', () => {
      show(joinView());
      type('K7QX');
      expect(action('join').disabled).toBe(true);
      type('k7qxm');
      expect(action('join').disabled).toBe(false);
      submit();
      expect(act.join).toHaveBeenCalledWith('K7QXM');
      act.join.mockClear();
      action('join').click(); // a click on the enabled submit button submits the form once
      expect(act.join).toHaveBeenCalledTimes(1);
      expect(act.join).toHaveBeenCalledWith('K7QXM');
    });

    it('accepts a pasted invite link', () => {
      show(joinView());
      expect(type('https://play.example.com/?join=h4mnp').value).toBe('H4MNP');
      expect(action('join').disabled).toBe(false);
      submit();
      expect(act.join).toHaveBeenCalledWith('H4MNP');
    });

    it('shows the live parser message and marks the field, clearing when valid', () => {
      show(joinView());
      const input = type('K0QXM');
      expect(q('[data-online="message"]').textContent).toBe(ROOM_CODE_ERRORS.lookalike);
      expect(input.getAttribute('aria-invalid')).toBe('true');
      expect(action('join').disabled).toBe(true);
      submit();
      expect(act.join).not.toHaveBeenCalled();
      type('K7QXM');
      expect(q('[data-online="message"]').textContent).toBe('');
      expect(input.hasAttribute('aria-invalid')).toBe(false);
    });

    it('a code that is only too short is not nagged about while typing: only after Enter or leaving the field', () => {
      show(joinView());
      const input = type('k7q');
      expect(q('[data-online="message"]').textContent).toBe('');
      expect(input.hasAttribute('aria-invalid')).toBe(false);
      expect(action('join').disabled).toBe(true);
      // Enter in the field: with Join disabled the browser would not submit the form, so the field handles it.
      input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      expect(act.join).not.toHaveBeenCalled();
      expect(q('[data-online="message"]').textContent).toBe(ROOM_CODE_ERRORS.short);
      submit(); // and a form submit does the same
      expect(input.getAttribute('aria-invalid')).toBe('true');
      type('k7qx');
      expect(q('[data-online="message"]').textContent).toBe(ROOM_CODE_ERRORS.short); // still touched
      type('k7qxm');
      expect(q('[data-online="message"]').textContent).toBe('');
      type('');
      type('ab');
      expect(q('[data-online="message"]').textContent).toBe(''); // emptied: fresh start
      input.dispatchEvent(new Event('blur'));
      expect(q('[data-online="message"]').textContent).toBe(ROOM_CODE_ERRORS.short);
    });

    it('does not message an empty field, and does not join it', () => {
      show(joinView());
      type('');
      expect(q('[data-online="message"]').textContent).toBe('');
      submit();
      expect(act.join).not.toHaveBeenCalled();
    });

    it('prefills from view.code (?join=CODE) once and leaves later typing alone', () => {
      show(joinView({ code: 'k7qxm' }));
      expect(field().value).toBe('K7QXM');
      expect(action('join').disabled).toBe(false);
      type('H4MNP');
      show(joinView({ code: 'k7qxm' }));
      expect(field().value).toBe('H4MNP');
      show(joinView({ code: 'ZZZZZ' })); // the session changed the code
      expect(field().value).toBe('ZZZZZ');
      show({ kind: 'menu', chromiumNotice: true });
      show(joinView({ code: 'k7qxm' })); // re-entering applies again
      expect(field().value).toBe('K7QXM');
    });

    it('a session that echoes the field back does not disturb typing', () => {
      show(joinView());
      type('k7');
      show(joinView({ code: 'K7' }));
      expect(field().value).toBe('K7');
      type('k7qxm');
      show(joinView({ code: 'K7QXM' }));
      expect(field().value).toBe('K7QXM');
    });

    it('shows the host-side error when the code itself is fine', () => {
      show(joinView({ code: 'K7QXM', error: 'That room is not open yet.' }));
      expect(q('[data-online="message"]').textContent).toBe('That room is not open yet.');
      type('K0QXM');
      expect(q('[data-online="message"]').textContent).toBe(ROOM_CODE_ERRORS.lookalike);
    });

    it('busy disables Join, relabels it and blocks submit', () => {
      show(joinView({ code: 'K7QXM', busy: true }));
      expect(action('join').disabled).toBe(true);
      expect(action('join').textContent).toBe('Joining…');
      submit();
      expect(act.join).not.toHaveBeenCalled();
      show(joinView({ code: 'K7QXM', busy: false }));
      expect(action('join').textContent).toBe('Join');
      expect(action('join').disabled).toBe(false);
    });

    it('Esc and Back go back; Join and Back are arrow-navigable', () => {
      show(joinView({ code: 'K7QXM' }));
      expect(key('Escape').defaultPrevented).toBe(true);
      const back = q<HTMLButtonElement>('[data-online="join"] [data-online-action="back"]');
      back.click();
      expect(act.back).toHaveBeenCalledTimes(2);
      action('join').focus();
      key('ArrowRight');
      expect(document.activeElement).toBe(back);
    });
  });

  describe('lobby', () => {
    const lobbyView = (phase: 'waiting' | 'readyup'): OnlineView => ({
      kind: 'lobby',
      role: 'host',
      input: {
        state: 'lobby',
        side: 'home',
        room: 'K7QXM',
        link: 'https://x.test/?join=K7QXM',
        lobby: {
          phase,
          seats: { home: { present: true, ready: false }, away: { present: phase === 'readyup', ready: false } },
          remainingMs: 12000,
        },
        lobbyAt: 0,
        now: 0,
      },
    });

    it('wraps the lobby overlay: shown for the lobby view, hidden otherwise', () => {
      show(lobbyView('readyup'));
      expect(visible(q('.lobby'))).toBe(true);
      expect(q('[data-lobby="title"]').textContent).toBe('Opponent joined');
      show({ kind: 'menu', chromiumNotice: true });
      expect(visible(q('.lobby'))).toBe(false);
    });

    it('routes Ready and Leave room to the actions', () => {
      show(lobbyView('readyup'));
      q<HTMLButtonElement>('[data-lobby="ready"]').click();
      expect(act.ready).toHaveBeenCalledWith(true);
      q<HTMLButtonElement>('[data-lobby="leave"]').click();
      expect(act.leave).toHaveBeenCalledTimes(1);
    });

    it('builds the model from the session input each frame (countdown ticks in place)', () => {
      const v = lobbyView('readyup');
      show(v);
      const timer = q('[data-lobby="timer-text"]');
      if (v.kind === 'lobby') show({ ...v, input: { ...v.input, now: 3000 } });
      expect(q('[data-lobby="timer-text"]')).toBe(timer);
      expect(timer.textContent).toBe('Auto-start in 9 s');
    });
  });

  describe('how to play (lobby)', () => {
    const mem = (): StorageLike & { data: Map<string, string> } => {
      const data = new Map<string, string>();
      return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
    };
    /** A lobby from `side`'s seat; the room's creator is the host unless `role` says otherwise (a rematch swaps seats). */
    const lobbyAs = (
      side: 'home' | 'away',
      phase: 'waiting' | 'readyup' | 'countdown' = 'waiting',
      role: 'host' | 'guest' = side === 'home' ? 'host' : 'guest',
    ): OnlineView => ({
      kind: 'lobby',
      role,
      input: {
        state: 'lobby',
        side,
        room: 'K7QXM',
        link: 'https://x.test/?join=K7QXM',
        lobby: {
          phase,
          seats: { home: { present: true, ready: phase === 'countdown' }, away: { present: phase !== 'waiting', ready: phase === 'countdown' } },
          remainingMs: 12000,
          ...(phase === 'countdown' ? { startsInMs: 3000 } : {}),
        },
        lobbyAt: 0,
        now: 0,
        ...(phase === 'countdown' ? { rematch: true } : {}),
      },
    });
    let storage: { session: ReturnType<typeof mem>; local: ReturnType<typeof mem> };
    const mountWith = (): void => {
      ui.destroy();
      host.replaceChildren();
      ui = mountOnline(host, act as unknown as OnlineActions, { reload, storage });
    };
    const dialogOpen = () => visible(q('.howto-panel'));
    beforeEach(() => {
      storage = { session: mem(), local: mem() };
      mountWith();
    });

    it('the host sees it automatically the first time their lobby appears, with the online rules', () => {
      show(lobbyAs('home'));
      expect(dialogOpen()).toBe(true);
      expect(visible(q('[data-howto="rules"]'))).toBe(true);
      expect(visible(q('[data-howto="dont-show-row"]'))).toBe(true);
      expect(q('[data-howto="close"]').textContent).toBe('Got it');
      expect(storage.session.data.get(HOWTO_SEEN_KEY)).toBe('1');
      // Per-frame updates do not re-open or steal focus once dismissed.
      document.dispatchEvent(new Event('x'));
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      expect(dialogOpen()).toBe(false);
      show(lobbyAs('home'));
      show(lobbyAs('home', 'readyup'));
      expect(dialogOpen()).toBe(false);
    });

    it('only once per session, and never for the guest', () => {
      show(lobbyAs('away'));
      expect(dialogOpen()).toBe(false);
      show({ kind: 'hidden' });
      show(lobbyAs('home'));
      expect(dialogOpen()).toBe(true);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      show({ kind: 'hidden' });
      show(lobbyAs('home'));
      expect(dialogOpen()).toBe(false);
    });

    it('Do not show again persists across sessions', () => {
      show(lobbyAs('home'));
      q<HTMLInputElement>('[data-howto="dont-show"]').click();
      q<HTMLButtonElement>('[data-howto="close"]').click();
      expect(storage.local.data.get(HOWTO_HIDE_KEY)).toBe('1');
      storage = { session: mem(), local: storage.local };
      mountWith();
      show(lobbyAs('home'));
      expect(dialogOpen()).toBe(false);
    });

    it('closing without ticking the box does not hide it for good', () => {
      show(lobbyAs('home'));
      q<HTMLButtonElement>('[data-howto="close"]').click();
      expect(storage.local.data.has(HOWTO_HIDE_KEY)).toBe(false);
    });

    it('a How to play button in the waiting and ready-up lobby opens it any time (manual: no checkbox)', () => {
      storage.session.data.set(HOWTO_SEEN_KEY, '1'); // already seen this session
      for (const phase of ['waiting', 'readyup'] as const) {
        show(lobbyAs('away', phase));
        expect(dialogOpen()).toBe(false);
        q<HTMLButtonElement>('[data-lobby="howto"]').click();
        expect(dialogOpen()).toBe(true);
        expect(visible(q('[data-howto="rules"]'))).toBe(true);
        expect(visible(q('[data-howto="dont-show-row"]'))).toBe(false);
        expect(q('[data-howto="close"]').textContent).toBe('Back');
        window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        expect(document.activeElement).toBe(q('[data-lobby="howto"]'));
      }
    });

    it('keyed on the room creator, not the Home seat: a rematch side swap never opens it for the guest', () => {
      // First match: the guest is Away, then the rematch makes them Home and goes straight into the countdown.
      show(lobbyAs('away', 'readyup', 'guest'));
      expect(dialogOpen()).toBe(false);
      show({ kind: 'result', result: resultView({ side: 'away' }) });
      show(lobbyAs('home', 'countdown', 'guest'));
      expect(dialogOpen()).toBe(false);
      expect(storage.session.data.has(HOWTO_SEEN_KEY)).toBe(false);
    });

    it('never opens over a kickoff countdown, even for a host who has not seen it yet', () => {
      show(lobbyAs('away', 'countdown', 'host'));
      expect(dialogOpen()).toBe(false);
      // ...but the host's first waiting or ready-up lobby still shows it (once).
      show(lobbyAs('away', 'readyup', 'host'));
      expect(dialogOpen()).toBe(true);
    });

    it('the host, Away after the rematch swap, does not see it a second time', () => {
      show(lobbyAs('home', 'waiting', 'host'));
      expect(dialogOpen()).toBe(true);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
      show({ kind: 'result', result: resultView() });
      show(lobbyAs('away', 'countdown', 'host'));
      expect(dialogOpen()).toBe(false);
    });

    it('R does not ready you up while the panel is open', () => {
      show(lobbyAs('home', 'readyup'));
      expect(dialogOpen()).toBe(true);
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', bubbles: true, cancelable: true }));
      document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'r', code: 'KeyR', bubbles: true, cancelable: true }));
      expect(act.ready).not.toHaveBeenCalled();
    });

    it('closes itself when the lobby view goes away (match starts, leave)', () => {
      show(lobbyAs('home', 'readyup'));
      expect(dialogOpen()).toBe(true);
      show({ kind: 'match', hud: hud() });
      expect(dialogOpen()).toBe(false);
    });
  });

  describe('match overlay', () => {
    it('shows the room badge and a ping dot coloured by quality, no panel', () => {
      show({ kind: 'match', hud: hud() });
      expect(q('[data-online="badge"]').textContent).toBe('Online · room K7QXM · you are AWAY');
      expect(q('[data-online="ping"]').dataset.quality).toBe('good');
      expect(q('[data-online="ping"]').textContent).toContain('55 ms');
      expect(q('[data-online="ping"]').getAttribute('aria-label')).toMatch(/Good connection, 55 ms/);
      for (const name of ['menu', 'join', 'result', 'problem']) expect(visible(q(`[data-online="${name}"]`))).toBe(false);
      show({ kind: 'match', hud: hud({ rttMs: 120, quality: 'fair' }) });
      expect(q('[data-online="ping"]').dataset.quality).toBe('fair');
      show({ kind: 'match', hud: hud({ rttMs: 300, quality: 'poor' }) });
      expect(q('[data-online="ping"]').dataset.quality).toBe('poor');
    });

    it('banners: silent, gone and lost focus, only when needed', () => {
      show({ kind: 'match', hud: hud() });
      expect(visible(q('[data-online="opponent-banner"]'))).toBe(false);
      expect(visible(q('[data-online="needs-focus"]'))).toBe(false);
      show({ kind: 'match', hud: hud({ opponent: 'silent', hasFocus: false }) });
      expect(q('[data-online="opponent-banner"]').textContent).toBe('Opponent not responding…');
      expect(visible(q('[data-online="needs-focus"]'))).toBe(true);
      show({ kind: 'match', hud: hud({ opponent: 'gone' }) });
      expect(q('[data-online="opponent-banner"]').textContent).toBe('Opponent disconnected');
      expect(visible(q('[data-online="needs-focus"]'))).toBe(false);
    });

    it('never blocks the game: click-through, no focus theft, Esc ignored', () => {
      const other = document.createElement('button');
      document.body.append(other);
      other.focus();
      show({ kind: 'match', hud: hud() });
      show({ kind: 'match', hud: hud({ rttMs: 70 }) });
      expect(document.activeElement).toBe(other);
      expect(key('Escape', other).defaultPrevented).toBe(false);
      expect(act.back).not.toHaveBeenCalled();
      expect(q('.online').dataset.screen).toBe('match'); // CSS: match overlay is pointer-events: none
      other.remove();
    });
  });

  describe('result', () => {
    it('home: headline, you-them score and stats with you first', () => {
      show({ kind: 'result', result: resultView() });
      expect(q('[data-online="headline"]').textContent).toBe('You win');
      expect(q('[data-online="score"]').textContent).toBe('3–1');
      const rows = [...q<HTMLTableElement>('[data-online="stats"]').tBodies[0]!.rows].map((r) => [...r.cells].map((c) => c.textContent));
      expect(rows[0]).toEqual(['7', 'Shots', '4']);
      expect(rows[3]).toEqual(['60%', 'Possession', '40%']);
    });

    it('away: the same result from your seat', () => {
      show({ kind: 'result', result: resultView({ side: 'away' }) });
      expect(q('[data-online="headline"]').textContent).toBe('You lose');
      expect(q('[data-online="score"]').textContent).toBe('1–3');
      const rows = [...q<HTMLTableElement>('[data-online="stats"]').tBodies[0]!.rows].map((r) => [...r.cells].map((c) => c.textContent));
      expect(rows[0]).toEqual(['4', 'Shots', '7']);
    });

    it('Rematch and Leave room, focus on Rematch, routed after the guard', () => {
      vi.useFakeTimers();
      show({ kind: 'result', result: resultView() });
      expect([action('rematch').textContent, action('leave').textContent]).toEqual(['Rematch', 'Leave room']);
      expect(document.activeElement).toBe(action('rematch'));
      vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS);
      action('rematch').click();
      action('leave').click();
      expect(act.rematch).toHaveBeenCalledTimes(1);
      expect(act.leave).toHaveBeenCalledTimes(1);
    });

    it('ignores a stray activation right after full time (500 ms guard)', () => {
      vi.useFakeTimers();
      show({ kind: 'result', result: resultView() });
      action('rematch').click();
      action('leave').click();
      expect(act.rematch).not.toHaveBeenCalled();
      expect(act.leave).not.toHaveBeenCalled();
      vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS - 1);
      action('rematch').click();
      expect(act.rematch).not.toHaveBeenCalled();
      vi.advanceTimersByTime(1);
      action('rematch').click();
      expect(act.rematch).toHaveBeenCalledTimes(1);
    });

    it('rematch states: waiting, opponent-ready, idle', () => {
      show({ kind: 'result', result: resultView({ rematch: 'waiting' }) });
      expect(action('rematch').textContent).toBe('Waiting for opponent…');
      expect(action('rematch').getAttribute('aria-disabled')).toBe('true');
      expect(action('rematch').getAttribute('aria-pressed')).toBe('true');
      expect(q('[data-online="rematch-note"]').textContent).toBe('Waiting for your opponent to accept');
      show({ kind: 'result', result: resultView({ rematch: 'opponent-ready' }) });
      expect(action('rematch').hasAttribute('aria-disabled')).toBe(false);
      expect(action('rematch').textContent).toBe('Rematch');
      expect(q('[data-online="rematch-note"]').textContent).toBe('Opponent wants a rematch. Press Rematch to accept.');
      show({ kind: 'result', result: resultView() });
      expect(q('[data-online="rematch-note"]').textContent).toBe('');
    });

    it('the status line is a polite live region that stays in the tree (so the request is announced)', () => {
      show({ kind: 'result', result: resultView() });
      const note = q('[data-online="rematch-note"]');
      expect(note.getAttribute('aria-live')).toBe('polite');
      expect(note.getAttribute('role')).toBe('status');
      expect(note.hidden).toBe(false);
      show({ kind: 'result', result: resultView({ rematch: 'opponent-ready' }) });
      expect(q('[data-online="rematch-note"]')).toBe(note);
      expect(note.hidden).toBe(false);
    });

    it('waiting keeps keyboard focus on the (aria-disabled) button and ignores another press', () => {
      vi.useFakeTimers();
      show({ kind: 'result', result: resultView() });
      vi.advanceTimersByTime(RESULT_INPUT_GUARD_MS);
      action('rematch').click();
      expect(act.rematch).toHaveBeenCalledTimes(1);
      show({ kind: 'result', result: resultView({ rematch: 'waiting' }) });
      expect(document.activeElement).toBe(action('rematch'));
      action('rematch').click();
      expect(act.rematch).toHaveBeenCalledTimes(1);
      key('ArrowRight');
      expect(document.activeElement).toBe(action('leave'));
    });

    it('the opponent leaving while Rematch has focus moves focus to Leave room', () => {
      show({ kind: 'result', result: resultView({ rematch: 'waiting' }) });
      expect(document.activeElement).toBe(action('rematch'));
      show({ kind: 'result', result: resultView({ rematch: 'waiting', opponentLeft: true }) });
      expect(visible(action('rematch'))).toBe(false);
      expect(document.activeElement).toBe(action('leave'));
      expect(q('[data-online="rematch-note"]').textContent).toBe('Opponent left the room');
    });

    it('our own connection: reconnecting holds Rematch; a closed room removes it with a clear message', () => {
      show({ kind: 'result', result: resultView({ rematch: 'waiting', connection: 'reconnecting', opponentLeft: true }) });
      expect(q('[data-online="rematch-note"]').textContent).toBe('Connection lost. Reconnecting…');
      expect(visible(action('rematch'))).toBe(true); // our view of the opponent is stale while we are cut off
      expect(action('rematch').getAttribute('aria-disabled')).toBe('true');
      show({ kind: 'result', result: resultView({ connection: 'closed' }) });
      expect(q('[data-online="rematch-note"]').textContent).toBe('The room has closed, so a rematch is not possible');
      expect(visible(action('rematch'))).toBe(false);
      expect(visible(q('[data-online="swap-note"]'))).toBe(false);
      expect(document.activeElement).toBe(action('leave'));
    });

    it('says sides swap for the rematch, except when the opponent left', () => {
      const swap = () => q('[data-online="swap-note"]');
      for (const rematch of ['idle', 'waiting', 'opponent-ready'] as const) {
        show({ kind: 'result', result: resultView({ rematch }) });
        expect(swap().textContent).toBe('Sides swap for the rematch.');
        expect(visible(swap())).toBe(true);
      }
      show({ kind: 'result', result: resultView({ opponentLeft: true }) });
      expect(visible(swap())).toBe(false);
      expect(resultCopy(resultView({ opponentLeft: true })).swapNote).toBeNull();
      expect(resultCopy(resultView()).swapNote).toBe('Sides swap for the rematch.');
    });

    it('opponent left: message, no Rematch, focus on Leave room', () => {
      show({ kind: 'result', result: resultView({ opponentLeft: true }) });
      expect(q('[data-online="rematch-note"]').textContent).toBe('Opponent left the room');
      expect(visible(action('rematch'))).toBe(false);
      expect(document.activeElement).toBe(action('leave'));
    });

    it('updates in place', () => {
      show({ kind: 'result', result: resultView() });
      const rematch = action('rematch');
      const cell = q('[data-online="stats"] tbody td');
      show({ kind: 'result', result: resultView({ rematch: 'waiting' }) });
      show({ kind: 'result', result: resultView({ rematch: 'opponent-ready' }) });
      expect(action('rematch')).toBe(rematch);
      expect(q('[data-online="stats"] tbody td')).toBe(cell);
    });

    it('arrow keys move between Rematch and Leave room', () => {
      show({ kind: 'result', result: resultView() });
      key('ArrowRight');
      expect(document.activeElement).toBe(action('leave'));
    });
  });

  describe('problem views', () => {
    it('renders every kind with a focused primary button', () => {
      for (const p of PROBLEMS) {
        show({ kind: 'problem', problem: p });
        const c = problemCopy(p);
        expect(q('[data-online="problem-title"]').textContent).toBe(c.title);
        expect(q('[data-online="problem-body"]').textContent).toBe(c.body);
        expect(action('primary').textContent).toBe(c.primary.label);
        expect(document.activeElement).toBe(action('primary'));
        expect(visible(action('secondary'))).toBe(c.secondary !== null);
        expect(q('[data-online="problem"]').getAttribute('role')).toBe('alertdialog');
        show({ kind: 'hidden' });
      }
    });

    it('routes Retry, Try another code, Back to menu and Refresh', () => {
      show({ kind: 'problem', problem: { kind: 'unreachable' } });
      action('primary').click();
      expect(act.retry).toHaveBeenCalledTimes(1);
      action('secondary').click();
      expect(act.menu).toHaveBeenCalledTimes(1);
      show({ kind: 'problem', problem: { kind: 'bad-code', code: 'K0QXM' } });
      action('primary').click();
      expect(act.openJoin).toHaveBeenCalledTimes(1);
      show({ kind: 'problem', problem: { kind: 'forfeit-loss' } });
      action('primary').click();
      expect(act.menu).toHaveBeenCalledTimes(2);
      show({ kind: 'problem', problem: { kind: 'version' } });
      action('primary').click();
      expect(reload).toHaveBeenCalledTimes(1);
      action('secondary').click();
      expect(act.menu).toHaveBeenCalledTimes(3);
      show({ kind: 'problem', problem: { kind: 'room-full' } });
      action('primary').click();
      expect(act.host).toHaveBeenCalledTimes(1);
      action('secondary').click();
      expect(act.openJoin).toHaveBeenCalledTimes(2);
      show({ kind: 'problem', problem: { kind: 'reconnecting', secondsLeft: 5 } });
      action('primary').click();
      expect(act.leave).toHaveBeenCalledTimes(1); // "Leave match" still leaves
    });

    it('counts down in place without stealing focus each frame', () => {
      show({ kind: 'problem', problem: { kind: 'reconnecting', secondsLeft: 30 } });
      const body = q('[data-online="problem-body"]');
      const other = document.createElement('button');
      document.body.append(other);
      other.focus();
      show({ kind: 'problem', problem: { kind: 'reconnecting', secondsLeft: 29 } });
      expect(body.textContent).toBe('29 s left to get back into the match.');
      expect(q('[data-online="problem-body"]')).toBe(body);
      expect(document.activeElement).toBe(other);
      other.remove();
    });

    it('re-focuses when the problem changes (reconnecting -> forfeit)', () => {
      show({ kind: 'problem', problem: { kind: 'reconnecting', secondsLeft: 1 } });
      document.body.focus();
      show({ kind: 'problem', problem: { kind: 'forfeit-loss' } });
      expect(document.activeElement).toBe(action('primary'));
    });
  });

  it('is hidden for the hidden kind, and destroy removes everything', () => {
    show({ kind: 'hidden' });
    expect(visible(q('.online'))).toBe(false);
    show({ kind: 'menu', chromiumNotice: true });
    expect(visible(q('.online'))).toBe(true);
    ui.destroy();
    expect(host.querySelector('.online')).toBeNull();
    expect(host.querySelector('.lobby')).toBeNull();
    expect(() => show({ kind: 'menu', chromiumNotice: true })).not.toThrow();
  });

  it('a fresh lobby view uses lobbyModel (smoke: same model the lobby tests cover)', () => {
    expect(lobbyModel({ state: 'playing', side: null, room: '', link: '', lobby: null, lobbyAt: 0, now: 0 }).visible).toBe(false);
  });
});
