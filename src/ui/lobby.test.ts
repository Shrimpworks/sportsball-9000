// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AUTO_START_MS,
  LOBBY_TIMEOUT_MINUTES,
  copyShortcutHint,
  lobbyModel,
  mountLobby,
  type LobbyCallbacks,
  type LobbyInput,
  type LobbyModel,
  type LobbyPhase,
  type LobbySeat,
  type LobbyView,
} from './lobby';
import type { Team } from '../game/types';

type Scenario = {
  /** 'playing' and 'error' map onto the client state / error fields. */
  phase?: LobbyPhase | 'playing';
  side?: Team | null;
  seats?: Record<Team, LobbySeat>;
  remainingMs?: number;
  startsInMs?: number;
  receivedAt?: number;
  message?: string;
  teams?: LobbyInput['teams'];
  noSnapshot?: boolean;
  rematch?: boolean;
  role?: 'host' | 'guest';
};

/** Builds the lead's LobbyInput (client.state, client.lobby, client.lobbyAt, now) from a scenario. */
const base = (o: Scenario = {}, now = 1000): LobbyInput => {
  const phase = o.phase ?? 'readyup';
  const lobbyPhase = phase === 'waiting' || phase === 'countdown' || phase === 'readyup' ? phase : null;
  return {
    state: phase === 'connecting' ? 'connecting' : phase === 'playing' ? 'playing' : 'lobby',
    side: o.side === undefined ? 'home' : o.side,
    room: 'ABCDE',
    link: 'http://localhost:5199/online?room=ABCDE',
    lobby:
      lobbyPhase && !o.noSnapshot
        ? {
            phase: lobbyPhase,
            seats: o.seats ?? { home: { present: true, ready: false }, away: { present: true, ready: false } },
            remainingMs: o.remainingMs ?? 12_000,
            ...(o.startsInMs !== undefined ? { startsInMs: o.startsInMs } : {}),
          }
        : null,
    lobbyAt: o.receivedAt ?? 1000,
    now,
    error: phase === 'error' ? (o.message ?? 'Connection problem') : null,
    ...(o.teams ? { teams: o.teams } : {}),
    ...(o.rematch ? { rematch: true } : {}),
    ...(o.role ? { role: o.role } : {}),
  };
};
const model = (o: Scenario = {}, now = 1000): LobbyModel => lobbyModel(base(o, now));

describe('lobbyModel', () => {
  it('is hidden once playing', () => {
    expect(model({ phase: 'playing' }).visible).toBe(false);
  });

  it('connecting: message only, no button or invite', () => {
    const m = model({ phase: 'connecting', side: null }, 1000);
    expect(m.title).toBe('Connecting…');
    expect(m.button).toBeNull();
    expect(m.showInvite).toBe(false);
    expect(m.timer).toBeNull();
  });

  it('waiting (host): the room code large, how a friend joins, and how long the room stays open', () => {
    const seats = { home: { present: true, ready: false }, away: { present: false, ready: false } };
    const m = model({ phase: 'waiting', seats }, 1000);
    expect(m.code).toBe('ABCDE');
    expect(m.hint).toContain('Play Online, Join a room');
    expect(m.hint).toContain(`within ${LOBBY_TIMEOUT_MINUTES} minutes`);
    expect(model({ phase: 'readyup' }).code).toBeNull();
  });

  it('waiting as the guest (the host dropped out): no invite to share, says who it waits for', () => {
    const seats = { home: { present: false, ready: false }, away: { present: true, ready: false } };
    const m = model({ phase: 'waiting', seats, side: 'away', role: 'guest' }, 1000);
    expect(m.showInvite).toBe(false);
    expect(m.code).toBeNull();
    expect(m.hint).toBe('The host left the room. Waiting for them to come back.');
  });

  it('waiting: invite shown, room code, side and attack direction, no timer', () => {
    const m = model({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false, ready: false } } }, 1000);
    expect(m.title).toMatch(/Waiting for opponent/);
    expect(m.room).toBe('ABCDE');
    expect(m.showInvite).toBe(true);
    expect(m.side).toEqual({ label: 'Home', attacks: 'right' });
    expect(m.timer).toBeNull();
    expect(m.button).toBeNull();
    expect(m.cards.find((c) => c.team === 'away')!.status).toBe('Not here yet');
  });

  it('away side attacks left', () => {
    expect(model({ side: 'away' }, 1000).side).toEqual({ label: 'Away', attacks: 'left' });
  });

  it('readyup: two cards (you / opponent), Ready button, auto-start timer', () => {
    const m = model({ seats: { home: { present: true, ready: true }, away: { present: true, ready: false } } }, 1000);
    expect(m.title).toBe('Opponent joined');
    expect(m.cards.map((c) => [c.team, c.you, c.present, c.ready])).toEqual([
      ['home', true, true, true],
      ['away', false, true, false],
    ]);
    expect(m.cards[0]!.status).toBe('Ready');
    expect(m.cards[1]!.status).toBe('Here');
    expect(m.button).toEqual({ label: 'Ready', pressed: true, disabled: false });
    expect(m.timer).toEqual({ seconds: 12, label: 'Auto-start in 12 s', fraction: 12_000 / AUTO_START_MS });
  });

  it('button reads Ready until pressed, then offers undo', () => {
    expect(model({}, 1000).button).toEqual({ label: 'Ready', pressed: false, disabled: false });
    const m = model({ seats: { home: { present: true, ready: true }, away: { present: true, ready: false } } }, 1000);
    expect(m.button!.pressed).toBe(true);
    expect(m.hint).toMatch(/undo|not ready/i);
  });

  it('interpolates the relay remaining time with the local clock', () => {
    expect(model({ remainingMs: 12_000 }, 1000).timer!.seconds).toBe(12);
    expect(model({ remainingMs: 12_000 }, 1500).timer!.seconds).toBe(12); // 11.5 -> ceil
    expect(model({ remainingMs: 12_000 }, 2001).timer!.seconds).toBe(11);
    expect(model({ remainingMs: 12_000 }, 13_000).timer!.seconds).toBe(0);
    expect(model({ remainingMs: 12_000 }, 99_000).timer!.fraction).toBe(0);
  });

  it('clamps the progress fraction to [0, 1] and ignores a clock that ran backwards', () => {
    expect(model({ remainingMs: 99_000 }, 1000).timer!.fraction).toBe(1);
    expect(model({ remainingMs: 12_000 }, 500).timer!.seconds).toBe(12);
  });

  it('countdown: 3-2-1 from startsInMs, button disabled, auto-start timer replaced', () => {
    const c = (now: number) => model({ phase: 'countdown', startsInMs: 3000 }, now);
    expect(c(1000).countdown).toBe(3);
    expect(c(1000).title).toBe('Starting…');
    expect(c(2100).countdown).toBe(2);
    expect(c(3100).countdown).toBe(1);
    expect(c(3999).countdown).toBe(1);
    expect(c(1000).button!.disabled).toBe(true);
    expect(c(1000).timer).toBeNull();
  });

  it('rematch countdown: own title and hint, no Ready button (both already accepted), 3-2-1 from the relay', () => {
    const ready = { home: { present: true, ready: true }, away: { present: true, ready: true } };
    const c = (now: number) => model({ phase: 'countdown', startsInMs: 3000, seats: ready, side: 'away', rematch: true }, now);
    expect(c(1000).title).toBe('Rematch starting…');
    expect(c(1000).hint).toBe('Sides swapped. Hands on the keys.');
    expect(c(1000).button).toBeNull();
    expect(c(1000).rematch).toBe(true);
    expect(c(1000).side).toEqual({ label: 'Away', attacks: 'left' });
    expect([c(1000).countdown, c(2100).countdown, c(3100).countdown]).toEqual([3, 2, 1]);
    expect(c(1000).cards.map((card) => card.status)).toEqual(['Ready', 'Ready']);
    // The flag only changes the countdown: a ready-up lobby after a returning player reads as usual.
    expect(model({ phase: 'readyup', rematch: true }).title).toBe('Opponent joined');
    expect(model({ phase: 'readyup', rematch: true }).rematch).toBe(false);
  });

  it('spectator-style input without a side has no button', () => {
    expect(model({ side: null }, 1000).button).toBeNull();
  });

  it('uses team names when supplied and marks your card', () => {
    const m = model({ teams: { home: { name: 'Comets', color: '#2f80ed' }, away: { name: 'Forge', color: '#eb5757' } } }, 1000);
    expect(m.cards.map((c) => c.name)).toEqual(['Comets', 'Forge']);
    expect(m.cards[0]!.color).toBe('#2f80ed');
  });

  it('error phase shows the message and offers no button', () => {
    const m = model({ phase: 'error', message: 'Room is full' }, 1000);
    expect(m.title).toBe('Room is full');
    expect(m.button).toBeNull();
  });
});

describe('mountLobby', () => {
  let host: HTMLElement;
  let ready: ReturnType<typeof vi.fn<(next: boolean) => void>>;
  let copy: ReturnType<typeof vi.fn<() => Promise<void>>>;
  let view: { render(input: LobbyInput): void; destroy(): void };
  let raw: LobbyView;
  let clock = 1000;

  const q = <T extends HTMLElement = HTMLElement>(s: string): T => {
    const el = host.querySelector<T>(s);
    if (!el) throw new Error(`missing ${s}`);
    return el;
  };
  const visible = (el: HTMLElement): boolean => {
    for (let n: HTMLElement | null = el; n; n = n.parentElement) if (n.hidden) return false;
    return true;
  };
  const key = (code: string, init: KeyboardEventInit = {}, target: EventTarget = document.body) => {
    const e = new KeyboardEvent('keydown', { code, key: code, bubbles: true, cancelable: true, ...init });
    target.dispatchEvent(e);
    return e;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    clock = 1000;
    host = document.createElement('div');
    document.body.append(host);
    ready = vi.fn<(next: boolean) => void>();
    copy = vi.fn<() => Promise<void>>().mockResolvedValue();
    raw = mountLobby(host, { onReady: ready, onCopy: copy });
    // The host passes the page clock as `now`; here that is the test clock.
    view = {
      render: (input) => raw.setModel(lobbyModel({ ...input, now: clock })),
      destroy: () => raw.destroy(),
    };
  });
  afterEach(() => {
    view.destroy();
    host.remove();
    vi.useRealTimers();
  });

  it('shows Connecting… with no actions', () => {
    view.render(base({ phase: 'connecting', side: null }));
    expect(q('[data-lobby="title"]').textContent).toBe('Connecting…');
    expect(visible(q('[data-lobby="ready"]'))).toBe(false);
    expect(visible(q('[data-lobby="invite"]'))).toBe(false);
  });

  it('waiting shows the invite link and a Copy button that copies it', async () => {
    view.render(base({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false, ready: false } } }));
    expect(q('[data-lobby="title"]').textContent).toMatch(/Waiting for opponent/);
    expect(q('[data-lobby="room"]').textContent).toContain('ABCDE');
    const input = q<HTMLInputElement>('[data-lobby="invite-url"]');
    expect(input.value).toBe('http://localhost:5199/online?room=ABCDE');
    expect(input.readOnly).toBe(true);
    const button = q<HTMLButtonElement>('[data-lobby="copy"]');
    button.click();
    await Promise.resolve();
    expect(copy).toHaveBeenCalledTimes(1);
    expect(button.textContent).toBe('Copied');
    vi.advanceTimersByTime(2000);
    expect(button.textContent).toBe('Copy link');
  });

  it('copy falls back to selecting the field when copying fails', async () => {
    copy.mockRejectedValueOnce(new Error('denied'));
    view.render(base({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false, ready: false } } }));
    q<HTMLButtonElement>('[data-lobby="copy"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(q('[data-lobby="copy"]').textContent).toBe(copyShortcutHint(navigator.platform));
  });

  it('the manual-copy hint names Command-C on Apple platforms and Ctrl+C elsewhere', () => {
    for (const p of ['MacIntel', 'Macintosh', 'iPhone', 'iPad', 'macOS']) expect(copyShortcutHint(p)).toBe('Press ⌘C');
    for (const p of ['Win32', 'Linux x86_64', 'Linux aarch64', 'Windows', 'CrOS', '']) expect(copyShortcutHint(p)).toBe('Press Ctrl+C');
  });

  it('copy fallback on a Mac says Command-C', async () => {
    const spy = vi.spyOn(navigator, 'platform', 'get').mockReturnValue('MacIntel');
    copy.mockRejectedValueOnce(new Error('denied'));
    view.render(base({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false, ready: false } } }));
    q<HTMLButtonElement>('[data-lobby="copy"]').click();
    await Promise.resolve();
    await Promise.resolve();
    expect(q('[data-lobby="copy"]').textContent).toBe('Press ⌘C');
    spy.mockRestore();
  });

  it('without onCopy it copies the model link to the clipboard', async () => {
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
    const plain = document.createElement('div');
    document.body.append(plain);
    const v = mountLobby(plain, { onReady: vi.fn() });
    v.setModel(lobbyModel({ ...base({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false, ready: false } } }), now: 1000 }));
    plain.querySelector<HTMLButtonElement>('[data-lobby="copy"]')!.click();
    await Promise.resolve();
    expect(writeText).toHaveBeenCalledWith('http://localhost:5199/online?room=ABCDE');
    v.destroy();
    plain.remove();
  });

  it('shows the host-chosen AI level on every lobby phase, and nothing when unknown', () => {
    for (const phase of ['waiting', 'readyup', 'countdown'] as const) {
      view.render({ ...base({ phase }), ai: 'allstar' } as never);
      expect(q('[data-lobby="ai"]').textContent).toBe('AI teammates: All-Star');
      expect(visible(q('[data-lobby="ai"]'))).toBe(true);
    }
    view.render(base());
    expect(visible(q('[data-lobby="ai"]'))).toBe(false);
    expect(model({ phase: 'readyup' }).ai).toBeNull();
    expect(lobbyModel({ ...base({ phase: 'readyup' }), ai: 'pro', now: 1000 }).ai).toBe('AI teammates: Pro');
    expect(lobbyModel({ ...base({ phase: 'connecting' }), ai: 'pro', now: 1000 }).ai).toBeNull();
  });

  it('offers a How to play toggle only when onHowTo is given, next to Leave room', () => {
    view.render(base());
    expect(visible(q('[data-lobby="howto"]'))).toBe(false);
    const onHowTo = vi.fn<() => void>();
    const plain = document.createElement('div');
    document.body.append(plain);
    const v = mountLobby(plain, { onReady: vi.fn(), onLeave: vi.fn(), onHowTo });
    for (const phase of ['waiting', 'readyup'] as const) {
      v.setModel(lobbyModel({ ...base({ phase }), now: 1000 }));
      const button = plain.querySelector<HTMLButtonElement>('[data-lobby="howto"]')!;
      expect(button.hidden).toBe(false);
      expect(button.type).toBe('button');
      expect(button.textContent).toBe('How to play');
      expect(button.parentElement).toBe(plain.querySelector('[data-lobby="leave"]')!.parentElement);
    }
    plain.querySelector<HTMLButtonElement>('[data-lobby="howto"]')!.click();
    expect(onHowTo).toHaveBeenCalledTimes(1);
    v.destroy();
    plain.remove();
  });

  it('offers Leave room only when an onLeave callback is given', () => {
    view.render(base());
    expect(visible(q('[data-lobby="leave"]'))).toBe(false);
    const onLeave = vi.fn<() => void>();
    const plain = document.createElement('div');
    document.body.append(plain);
    const v = mountLobby(plain, { onReady: vi.fn(), onLeave });
    v.setModel(lobbyModel({ ...base(), now: 1000 }));
    const button = plain.querySelector<HTMLButtonElement>('[data-lobby="leave"]')!;
    expect(button.hidden).toBe(false);
    expect(button.type).toBe('button');
    button.click();
    expect(onLeave).toHaveBeenCalledTimes(1);
    v.destroy();
    plain.remove();
  });

  it('hides when the client leaves the lobby (playing) and when there is no snapshot yet it connects', () => {
    view.render(base({ phase: 'readyup', noSnapshot: true }));
    expect(q('[data-lobby="title"]').textContent).toBe('Connecting…');
    view.render(base({ phase: 'playing' }));
    expect(visible(q('.lobby'))).toBe(false);
  });

  it('readyup shows both cards, side, controls hint and a focused Ready button', () => {
    view.render(base());
    expect(visible(q('[data-lobby="invite"]'))).toBe(false);
    expect(q('[data-lobby="title"]').textContent).toBe('Opponent joined');
    expect(q('[data-lobby="side"]').textContent).toMatch(/Home/);
    expect(q('[data-lobby="side"]').textContent).toMatch(/right/);
    expect(host.querySelectorAll('[data-lobby-card]')).toHaveLength(2);
    expect(q('[data-lobby-card="home"]').textContent).toMatch(/You/);
    expect(q('.lobby-controls').querySelectorAll('kbd').length).toBeGreaterThan(4);
    const button = q<HTMLButtonElement>('[data-lobby="ready"]');
    expect(button.type).toBe('button');
    expect(document.activeElement).toBe(button);
  });

  it('Ready toggles: click asks for the opposite of the current state', () => {
    view.render(base());
    q<HTMLButtonElement>('[data-lobby="ready"]').click();
    expect(ready).toHaveBeenLastCalledWith(true);
    view.render(base({ seats: { home: { present: true, ready: true }, away: { present: true, ready: false } } }));
    expect(q('[data-lobby="ready"]').getAttribute('aria-pressed')).toBe('true');
    q<HTMLButtonElement>('[data-lobby="ready"]').click();
    expect(ready).toHaveBeenLastCalledWith(false);
  });

  it('keyboard: R, and Enter or Space off a control, toggle Ready', () => {
    view.render(base());
    document.body.focus();
    expect(key('KeyR').defaultPrevented).toBe(true);
    expect(ready).toHaveBeenLastCalledWith(true);
    key('Enter');
    key('Space');
    expect(ready).toHaveBeenCalledTimes(3);
  });

  it('keyboard: a focused Ready button is activated once by Enter/Space (native), not twice', () => {
    view.render(base());
    const button = q<HTMLButtonElement>('[data-lobby="ready"]');
    button.focus();
    expect(key('Enter', {}, button).defaultPrevented).toBe(false);
    expect(key('Space', {}, button).defaultPrevented).toBe(false);
    expect(ready).not.toHaveBeenCalled(); // the browser turns these into a click
    expect(key('KeyR', {}, button).defaultPrevented).toBe(true);
    expect(ready).toHaveBeenCalledTimes(1);
  });

  it('keyboard ignores repeats, modifiers, typing in fields and non-ready phases', () => {
    view.render(base());
    key('KeyR', { repeat: true });
    key('KeyR', { ctrlKey: true });
    key('KeyR', { metaKey: true });
    key('KeyR', { altKey: true });
    const input = document.createElement('input');
    document.body.append(input);
    key('KeyR', {}, input);
    input.remove();
    expect(ready).not.toHaveBeenCalled();
    view.render(base({ phase: 'waiting' }));
    key('KeyR');
    view.render(base({ phase: 'playing' }));
    key('KeyR');
    expect(ready).not.toHaveBeenCalled();
  });

  it('countdown shows 3-2-1, disables Ready and ignores keys', () => {
    view.render(base());
    view.render(base({ phase: 'countdown', startsInMs: 3000, receivedAt: 1000 }));
    expect(q('[data-lobby="countdown"]').textContent).toBe('3');
    expect(q<HTMLButtonElement>('[data-lobby="ready"]').disabled).toBe(true);
    key('KeyR');
    expect(ready).not.toHaveBeenCalled();
    clock = 2100;
    view.render(base({ phase: 'countdown', startsInMs: 3000, receivedAt: 1000 }));
    expect(q('[data-lobby="countdown"]').textContent).toBe('2');
    expect(visible(q('[data-lobby="countdown"]'))).toBe(true);
    expect(visible(q('[data-lobby="timer"]'))).toBe(false);
  });

  it('rematch countdown: no Ready button, announces the swapped side', () => {
    const bothReady = { home: { present: true, ready: true }, away: { present: true, ready: true } };
    view.render(base({ phase: 'countdown', startsInMs: 3000, seats: bothReady, side: 'away', rematch: true }));
    expect(q('[data-lobby="title"]').textContent).toBe('Rematch starting…');
    expect(visible(q('[data-lobby="ready"]'))).toBe(false);
    expect(q('[data-lobby="countdown"]').textContent).toBe('3');
    expect(q('[data-lobby="side"]').textContent).toContain('You are Away');
    expect(q('[data-lobby="announce"]').textContent).toBe('Rematch starting. Sides swapped: you are Away.');
    key('KeyR');
    expect(ready).not.toHaveBeenCalled();
  });

  it('waiting: shows the room code large, read out character by character', () => {
    view.render(base({ phase: 'waiting', seats: { home: { present: true, ready: false }, away: { present: false, ready: false } } }));
    expect(visible(q('[data-lobby="code"]'))).toBe(true);
    expect(q('[data-lobby="code"]').textContent).toBe('ABCDE');
    expect(q('[data-lobby="code"]').getAttribute('aria-label')).toBe('Room code A B C D E');
    view.render(base());
    expect(visible(q('[data-lobby="invite"]'))).toBe(false);
  });

  it('hides when playing and shows again for a new room state', () => {
    view.render(base());
    expect(visible(q('.lobby'))).toBe(true);
    view.render(base({ phase: 'playing' }));
    expect(visible(q('.lobby'))).toBe(false);
    view.render(base({ phase: 'waiting' }));
    expect(visible(q('.lobby'))).toBe(true);
  });

  it('error shows the message with no actions', () => {
    view.render(base({ phase: 'error', message: 'Connection lost' }));
    expect(q('[data-lobby="title"]').textContent).toBe('Connection lost');
    expect(visible(q('[data-lobby="ready"]'))).toBe(false);
  });

  it('updates in place: nodes and focus survive timer ticks and state changes', () => {
    view.render(base());
    const button = q<HTMLButtonElement>('[data-lobby="ready"]');
    const timer = q('[data-lobby="timer-text"]');
    const cards = [...host.querySelectorAll('[data-lobby-card]')];
    clock = 4000;
    view.render(base());
    expect(timer.textContent).toBe('Auto-start in 9 s');
    view.render(base({ seats: { home: { present: true, ready: true }, away: { present: true, ready: true } } }));
    expect(q('[data-lobby="ready"]')).toBe(button);
    expect(q('[data-lobby="timer-text"]')).toBe(timer);
    expect([...host.querySelectorAll('[data-lobby-card]')]).toEqual(cards);
    expect(document.activeElement).toBe(button);
  });

  it('does not steal focus back after the user moves it within the same phase', () => {
    view.render(base());
    const other = document.createElement('button');
    document.body.append(other);
    other.focus();
    clock = 2000;
    view.render(base());
    expect(document.activeElement).toBe(other);
    other.remove();
  });

  it('the timer bar scales with the remaining fraction', () => {
    view.render(base({ remainingMs: 7500 }));
    expect(q('[data-lobby="bar"]').style.getPropertyValue('--fraction')).toBe('0.5');
  });

  it('the host drives the timer by passing a later now', () => {
    view.render(base());
    expect(q('[data-lobby="timer-text"]').textContent).toBe('Auto-start in 12 s');
    clock = 3200;
    view.render(base());
    expect(q('[data-lobby="timer-text"]').textContent).toBe('Auto-start in 10 s');
  });

  it('never starts an interval of its own (the host drives time)', () => {
    const spy = vi.spyOn(globalThis, 'setInterval');
    view.render(base());
    view.render(base({ phase: 'countdown', startsInMs: 3000 }));
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it('exposes a polite live region that announces phase changes, not every second', () => {
    view.render(base({ phase: 'waiting' }));
    const live = q('[data-lobby="announce"]');
    expect(live.getAttribute('aria-live')).toBe('polite');
    const waiting = live.textContent;
    view.render(base());
    expect(live.textContent).not.toBe(waiting);
    const joined = live.textContent;
    clock = 5000;
    view.render(base());
    expect(live.textContent).toBe(joined);
  });

  it('destroy removes the overlay and the key listener', () => {
    view.render(base());
    view.destroy();
    expect(host.querySelector('.lobby')).toBeNull();
    key('KeyR');
    expect(ready).not.toHaveBeenCalled();
  });
});
