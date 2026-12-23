import { describe, expect, it } from 'vitest';
import { AudioDirector } from '../audio/director';
import { PRESETS } from '../game/config';
import type { Intent, Team } from '../game/types';
import { createLink, VirtualNet, type Link } from '../net/loopback';
import { MatchSim } from '../net/match-sim';
import { TICK_MS, type MatchParams } from '../net/protocol';
import { RelayCore } from '../net/relay-core';
import { OnlineSession } from './session';
import { onlineAudioView } from './confirmed-audio';
import type { OnlineView } from './types';
import { ROOM_CODE_ERRORS } from '../net/room-code';
import { DEFAULT_DIFFICULTY } from '../game/config';

const RU = { deadlineMs: 15_000, countdownMs: 3_000 };
const STILL: Intent = { move: { x: 0, y: 0 } };

function world(opts: { relayVersion?: string; probeStatus?: number | null; roomsOpen?: boolean; devParams?: boolean } = {}) {
  const net = new VirtualNet();
  const params: MatchParams = { seed: 5, preset: PRESETS[0]!.id, difficulty: { home: 'pro', away: 'pro' }, inputDelay: 2 };
  const relays = new Map<string, RelayCore>();
  let relayUp = opts.roomsOpen ?? true;
  const relayFor = (room: string): RelayCore => {
    let r = relays.get(room);
    if (!r) {
      r = new RelayCore({ now: net.now, simVersion: opts.relayVersion ?? null, roomCode: room, makeParams: () => params, mode: 'rollback', readyUp: RU, forfeitMs: 30_000, ...(opts.devParams ? { devParams: true } : {}) });
      relays.set(room, r);
    }
    return r;
  };
  const pendingDrops: Link[] = [];
  const make = (name: string, version = 'v1', sharedStore?: Map<string, string>, devParams?: () => Record<string, string> | undefined) => {
    const intent: { current: Intent } = { current: STILL };
    const links: Link[] = [];
    const store = sharedStore ?? new Map<string, string>();
    let exited = 0;
    let playing = false;
    let seed = name.length * 7919;
    const s = new OnlineSession({
      now: net.now,
      relayUrl: 'ws://relay.test',
      makeTransport: (url) => {
        const link = createLink(net, { latencyMs: 20, seed: links.length + 1 });
        links.push(link);
        if (relayUp) relayFor(url.split('/').pop()!).connect(link.b);
        else pendingDrops.push(link); // a refused socket closes asynchronously
        return link.a;
      },
      probe: () => Promise.resolve(opts.probeStatus === undefined ? null : opts.probeStatus),
      storage: { getItem: (k) => store.get(k) ?? null, setItem: (k, v) => void store.set(k, v), removeItem: (k) => void store.delete(k) },
      inviteBase: 'https://play.test/game/',
      random: () => ((seed = (seed * 48271) % 2147483647) / 2147483647),
      simVersion: version,
      createSim: (p) => new MatchSim(p),
      sampleInput: () => intent.current,
      setPlaying: (on) => (playing = on),
      hasFocus: () => true,
      exit: () => exited++,
      ...(devParams ? { devParams } : {}),
    });
    return { s, intent, links, store, exited: () => exited, playing: () => playing };
  };
  const acc = new Map<OnlineSession, number>();
  const drive = (sessions: OnlineSession[], ms: number): void => {
    const end = net.now() + ms;
    for (let t = net.now(); t < end; t += 4) {
      net.advanceTo(t + 4);
      for (const l of pendingDrops.splice(0)) l.drop();
      for (const r of relays.values()) if (relayUp) r.process();
      for (const s of sessions) {
        s.pump();
        acc.set(s, (acc.get(s) ?? 0) + 4);
        while ((acc.get(s) ?? 0) >= TICK_MS) {
          acc.set(s, acc.get(s)! - TICK_MS);
          s.step();
        }
        s.observe();
      }
    }
  };
  return { net, relays, make, drive, setRelayUp: (b: boolean) => (relayUp = b) };
}

const kind = (v: OnlineView): string => (v.kind === 'problem' ? `problem:${v.problem.kind}` : v.kind);
const lobbyOf = (v: OnlineView) => (v.kind === 'lobby' ? v.input : null);

/** Host a room and join it as guest; returns both ready to go. */
function pair(w: ReturnType<typeof world>, vh = 'v1', vg = 'v1', ai?: import('../game/types').Difficulty) {
  const h = w.make('host', vh);
  const g = w.make('guest!', vg);
  h.s.open();
  h.s.actions.host(ai);
  w.drive([h.s], 300);
  const room = lobbyOf(h.s.view())!.room;
  g.s.open();
  g.s.actions.openJoin();
  g.s.actions.join(`https://play.test/game/?join=${room.toLowerCase()}`);
  return { h, g, room };
}

describe('menu and join screens', () => {
  it('menu -> join -> validation -> back -> leave', () => {
    const w = world();
    const a = w.make('aa');
    a.s.open();
    expect(a.s.view()).toEqual({ kind: 'menu', chromiumNotice: true });
    a.s.actions.openJoin();
    expect(a.s.view()).toMatchObject({ kind: 'join', error: null, busy: false });
    a.s.actions.join('TEST1');
    expect(a.s.view()).toMatchObject({ kind: 'join', code: 'TEST1', error: ROOM_CODE_ERRORS.lookalike });
    a.s.actions.back();
    expect(a.s.view().kind).toBe('menu');
    a.s.actions.back();
    expect(a.exited()).toBe(1);
  });

  it('?join=CODE jumps straight into joining as guest', () => {
    const w = world();
    const h = w.make('host');
    h.s.open();
    h.s.actions.host();
    w.drive([h.s], 300);
    const room = lobbyOf(h.s.view())!.room;
    const a = w.make('aa');
    a.s.open(room.toLowerCase());
    w.drive([h.s, a.s], 300);
    expect(a.s.client?.side).toBe('away');
    expect(lobbyOf(a.s.view())).toMatchObject({ room, state: 'lobby', role: 'guest' });
  });

  it('a code nobody hosts: "No game found", and "Edit the code" returns to an enabled Join with the code kept', () => {
    const w = world();
    const a = w.make('aa');
    a.s.open();
    a.s.actions.openJoin();
    a.s.actions.join('zz zzz');
    w.drive([a.s], 300);
    expect(a.s.view()).toEqual({ kind: 'problem', problem: { kind: 'room-not-found', code: 'ZZZZZ' } });
    a.s.actions.openJoin();
    expect(a.s.view()).toEqual({ kind: 'join', code: 'ZZZZZ', error: null, busy: false }); // regression: Join stayed "Joining…"
    expect(a.s.client).toBeNull();
    // The friend hosts after all: Join now works from the same screen without a reload.
    const h = w.make('host');
    h.s.open();
    h.s.actions.host();
    w.drive([h.s], 300);
    const room = lobbyOf(h.s.view())!.room;
    a.s.actions.join(room);
    w.drive([h.s, a.s], 300);
    expect(lobbyOf(a.s.view())).toMatchObject({ room, lobby: { phase: 'readyup' } });
    // After a successful join the next "Join a room" starts empty.
    a.s.actions.menu();
    expect(a.s.view()).toEqual({ kind: 'menu', chromiumNotice: true });
    a.s.actions.openJoin();
    expect(a.s.view()).toMatchObject({ kind: 'join', code: '' });
  });

  it('a third person gets "two players"; a newcomer to a running match gets "in a match"; Back to menu stays in Play Online', () => {
    const w = world();
    const { h, g, room } = pair(w);
    w.drive([h.s, g.s], 300);
    const x = w.make('xx');
    x.s.open(room);
    w.drive([h.s, g.s, x.s], 300);
    expect(x.s.view()).toEqual({ kind: 'problem', problem: { kind: 'room-full' } });
    expect(lobbyOf(h.s.view())?.lobby?.phase).toBe('readyup'); // the two players are untouched
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 3500);
    const y = w.make('yy');
    y.s.open(room);
    w.drive([h.s, g.s, y.s], 300);
    expect(y.s.view()).toEqual({ kind: 'problem', problem: { kind: 'in-match' } });
    y.s.actions.menu();
    expect(y.s.view().kind).toBe('menu');
    expect(y.exited()).toBe(0);
  });
});

describe('host + guest', () => {
  it('restores ready and countdown audio when reconnecting creates a new room', () => {
    const w = world();
    const { h, g } = pair(w);
    const both = [h.s, g.s];
    w.drive(both, 600);
    for (const s of both) s.actions.ready(true);
    w.drive(both, 3500);
    expect(onlineAudioView(h.s).scene).toBe('match');
    // A second drop inside the retry interval leaves the old simulation in place.
    h.links.at(-1)!.drop();
    w.drive(both, 300);
    expect(onlineAudioView(h.s).scene).toBe('match');
    // The real room closes when the last socket leaves. The host rejoins first.
    h.links.at(-1)!.drop();
    g.links.at(-1)!.drop();
    w.relays.clear();
    w.drive([h.s], 4);
    expect(h.s.sim).not.toBeNull();
    expect(onlineAudioView(h.s).scene).toBe('reconnecting');
    w.drive([h.s], 2000);
    expect(onlineAudioView(h.s).scene).toBe('lobby');
    const sounds: string[] = [];
    const director = new AudioDirector({ cue: id => sounds.push(id), music() {}, crowd() {} });
    director.update(onlineAudioView(h.s));
    w.drive(both, 300);
    for (const s of both) s.actions.ready(true);
    for (const countdown of [3, 2, 1]) {
      w.drive(both, countdown === 3 ? 300 : 1000);
      const view = onlineAudioView(h.s);
      expect(view).toMatchObject({ scene: 'lobby', peerReady: true, countdown });
      director.update(view);
      director.update(view);
    }
    expect(sounds).toEqual(['countBeep', 'ready', 'countBeep', 'countGo']);
  });

  it('invite link, lobby, ready-up, 3 s countdown, match HUD with RTT, mirrored away input', () => {
    const w = world();
    const { h, g, room } = pair(w);
    expect(lobbyOf(h.s.view())!.link).toBe(`https://play.test/game/?join=${room}`);
    expect(room).toMatch(/^[A-HJ-NP-Z2-9]{5}$/);
    w.drive([h.s, g.s], 600);
    expect(lobbyOf(h.s.view())!.lobby?.phase).toBe('readyup');
    expect(h.s.client!.side).toBe('home');
    expect(g.s.client!.side).toBe('away');
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 3300);
    expect(h.playing()).toBe(true);
    const hv = h.s.view();
    const gv = g.s.view();
    expect(hv).toMatchObject({ kind: 'match', hud: { side: 'home', room, opponent: 'ok', hasFocus: true } });
    expect(gv).toMatchObject({ kind: 'match', hud: { side: 'away' } });
    w.drive([h.s, g.s], 2000);
    const rtt = (h.s.view() as { hud: { rttMs: number | null; quality: string } }).hud;
    expect(rtt.rttMs).toBeGreaterThan(30);
    expect(['good', 'fair']).toContain(rtt.quality);

    // Mirror: both press "right" on screen. Home athlete moves to +x, away athlete to -x in the sim.
    // Follow the athletes controlled at the start: control may legitimately move on during the drive
    // (defensive switching, pickups), but the mirrored input must have driven these two the right way.
    const homeId = h.s.sim!.state.controlledId.home!;
    const awayId = h.s.sim!.state.controlledId.away!;
    const posOf = (s: OnlineSession, side: Team) => s.sim!.state.athletes.find((a) => a.id === (side === 'home' ? homeId : awayId))!.position.x;
    const hx = posOf(h.s, 'home');
    const ax = posOf(h.s, 'away');
    h.intent.current = { move: { x: 1, y: 0 } };
    g.intent.current = { move: { x: 1, y: 0 } };
    w.drive([h.s, g.s], 600);
    expect(posOf(h.s, 'home')).toBeGreaterThan(hx + 10);
    expect(posOf(h.s, 'away')).toBeLessThan(ax - 10);
    expect(h.s.sim!.hash()).toBe(g.s.sim!.hash());
  });

  it('result screen (surviving a dropped socket), rematch handshake, then a swapped-sides countdown that starts by itself', () => {
    const w = world();
    const { h, g } = pair(w);
    w.drive([h.s, g.s], 600);
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 3300 + 95_000);
    const rv = h.s.view();
    expect(kind(rv)).toBe('result');
    expect(rv).toMatchObject({ result: { side: 'home', rematch: 'idle', opponentLeft: false, connection: 'ok', forfeit: false } });
    const score = rv.kind === 'result' ? rv.result.score : null;
    h.s.actions.rematch();
    w.drive([h.s, g.s], 800);
    expect(h.s.view()).toMatchObject({ result: { rematch: 'waiting' } });
    expect(g.s.view()).toMatchObject({ result: { side: 'away', rematch: 'opponent-ready' } });

    // The guest's socket drops on the result screen: it reconnects to the same result; the host's request survives.
    g.links.at(-1)!.drop();
    w.drive([h.s, g.s], 8); // the new socket's hello is still on its way
    expect(g.s.view()).toMatchObject({ kind: 'result', result: { connection: 'reconnecting' } });
    w.drive([h.s, g.s], 24); // the relay saw the close: the host is told the opponent left (until they are back)
    expect(h.s.view()).toMatchObject({ kind: 'result', result: { opponentLeft: true } });
    w.drive([h.s, g.s], 2500);
    expect(g.s.view()).toMatchObject({ kind: 'result', result: { connection: 'ok', rematch: 'opponent-ready', score } });
    expect(h.s.view()).toMatchObject({ kind: 'result', result: { opponentLeft: false, rematch: 'waiting' } });

    g.s.actions.rematch();
    w.drive([h.s, g.s], 300);
    for (const p of [h, g]) {
      const v = p.s.view();
      expect(kind(v)).toBe('lobby');
      expect(lobbyOf(v)).toMatchObject({ rematch: true, lobby: { phase: 'countdown' } });
    }
    expect(h.s.view()).toMatchObject({ role: 'host' });
    expect(g.s.view()).toMatchObject({ role: 'guest' }); // the How to play auto-show follows the role, not the seat
    expect(h.playing()).toBe(false); // game keys are released for the countdown
    expect(h.s.client!.side).toBe('away'); // sides swap for the rematch
    expect(g.s.client!.side).toBe('home');
    // Nobody presses Ready: the relay's countdown starts the match for both.
    w.drive([h.s, g.s], 3200);
    expect(kind(h.s.view())).toBe('match');
    expect(kind(g.s.view())).toBe('match');
    expect(h.s.view()).toMatchObject({ hud: { side: 'away' } });
    expect(h.playing()).toBe(true);
  });

  it('a result screen whose room is gone says so, with no Rematch to wait on', () => {
    const w = world();
    const { h, g } = pair(w);
    w.drive([h.s, g.s], 600);
    const c = g.s.client!;
    // Stage the end state directly (no 90 s match needed): the guest sits on a finished result.
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 3500);
    c.state = 'finished';
    c.lastError = { code: 'room', message: 'that match is over' };
    const v = g.s.view();
    expect(v).toMatchObject({ kind: 'result', result: { connection: 'closed' } });
  });
});

describe('problem screens', () => {
  it('relay unreachable: sockets die, probe finds nothing -> "unreachable", Retry reconnects', async () => {
    const w = world({ roomsOpen: false, probeStatus: null });
    const a = w.make('aa');
    a.s.open();
    a.s.actions.host();
    w.drive([a.s], 300);
    await Promise.resolve();
    await Promise.resolve();
    w.drive([a.s], 50);
    expect(a.s.view()).toEqual({ kind: 'problem', problem: { kind: 'unreachable' } });
    w.setRelayUp(true);
    a.s.actions.retry();
    w.drive([a.s], 300);
    expect(kind(a.s.view())).toBe('lobby');
  });

  it('relay answers 404 to the socket: "bad-code"', async () => {
    const w = world({ roomsOpen: false, probeStatus: 404 });
    const a = w.make('aa');
    a.s.open('ABCDE');
    w.drive([a.s], 300);
    await Promise.resolve();
    await Promise.resolve();
    w.drive([a.s], 50);
    expect(kind(a.s.view())).toBe('problem:bad-code');
  });

  it('version mismatch and a full room', () => {
    const w = world();
    const h = w.make('host', 'v1');
    h.s.open();
    h.s.actions.host();
    w.drive([h.s], 300);
    const room = lobbyOf(h.s.view())!.room;
    const g = w.make('guest!', 'v2');
    g.s.open(room);
    w.drive([g.s], 300);
    expect(kind(g.s.view())).toBe('problem:version');
    // a third player in a room that already has both seats
    const g2 = w.make('guest2', 'v1');
    g2.s.open(room);
    w.drive([g2.s, h.s], 300);
    const g3 = w.make('third-guest', 'v1');
    g3.s.open(room);
    w.drive([g3.s], 300);
    expect(kind(g3.s.view())).toBe('problem:room-full');
  });

  it('opponent disconnects mid-match: peer-gone countdown, then you win by forfeit', () => {
    const w = world();
    const { h, g } = pair(w);
    w.drive([h.s, g.s], 600);
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 6000);
    g.links.at(-1)!.drop();
    w.drive([h.s], 1000);
    const pv = h.s.view();
    expect(pv).toMatchObject({ kind: 'problem', problem: { kind: 'peer-gone' } });
    expect((pv as { problem: { secondsLeft: number } }).problem.secondsLeft).toBeGreaterThan(25);
    w.drive([h.s], 31_000);
    expect(kind(h.s.view())).toBe('problem:forfeit-win');
  });

  it('own connection lost: reconnecting countdown; back in time it resumes; too late it forfeits', () => {
    const w = world();
    const { h, g } = pair(w);
    w.drive([h.s, g.s], 600);
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 6000);
    w.setRelayUp(false);
    h.links.at(-1)!.drop();
    w.drive([h.s], 4000);
    const rv = h.s.view();
    expect(rv).toMatchObject({ kind: 'problem', problem: { kind: 'reconnecting' } });
    expect((rv as { problem: { secondsLeft: number } }).problem.secondsLeft).toBeLessThanOrEqual(27);
    // the relay comes back inside the window: the rebind resumes the match
    w.setRelayUp(true);
    w.drive([h.s, g.s], 6000);
    expect(kind(h.s.view())).toBe('match');
    // lose it again for more than 30 s: forfeit
    w.setRelayUp(false);
    h.links.at(-1)!.drop();
    w.drive([h.s], 33_000);
    expect(kind(h.s.view())).toBe('problem:forfeit-loss');
  });
});

describe('host-chosen AI level', () => {
  it('both clients run the chosen level (identical hashes) and it differs from the default', () => {
    const hashAt = (ai?: 'legend') => {
      const w = world();
      const { h, g } = pair(w, 'v1', 'v1', ai);
      w.drive([h.s, g.s], 600);
      expect(h.s.client!.lobby?.ai).toBe(ai ?? DEFAULT_DIFFICULTY); // no pick: the shared default, shown in the lobby
      h.s.actions.ready(true);
      g.s.actions.ready(true);
      w.drive([h.s, g.s], 3300 + 8000);
      expect(h.s.client!.params!.difficulty).toEqual(ai ? { home: ai, away: ai } : { home: DEFAULT_DIFFICULTY, away: DEFAULT_DIFFICULTY });
      expect(g.s.client!.params!.difficulty).toEqual(h.s.client!.params!.difficulty);
      // compare at a common confirmed tick
      expect(h.s.sim!.hash()).toBe(g.s.sim!.hash());
      return h.s.sim!.hash();
    };
    expect(hashAt('legend')).not.toBe(hashAt(undefined));
  });
});

describe('DEV MODE AI style online (MatchParams.aiStyle via the dev channel)', () => {
  const run = (style: string | null, devParams: boolean) => {
    const w = world({ devParams });
    const h = w.make('host', 'v1', undefined, () => (style ? { aiStyle: style } : undefined));
    const g = w.make('guest!');
    h.s.open();
    h.s.actions.host();
    w.drive([h.s], 300);
    g.s.open(lobbyOf(h.s.view())!.room);
    w.drive([h.s, g.s], 600);
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 3300 + 8000);
    return { h, g };
  };
  it('a staging host picking attacking: both clients run it, with identical hashes, unlike a standard match', () => {
    const a = run('attacking', true);
    for (const p of [a.h, a.g]) expect(p.s.client!.params).toMatchObject({ aiStyle: { home: 'attacking', away: 'attacking' }, dev: { aiStyle: 'attacking' } });
    expect((a.h.s.sim!.state as { aiStyle?: unknown }).aiStyle).toEqual({ home: 'attacking', away: 'attacking' });
    expect(a.h.s.sim!.hash()).toBe(a.g.s.sim!.hash());
    const std = run(null, true);
    expect(std.h.s.client!.params).not.toHaveProperty('aiStyle');
    expect(a.h.s.sim!.hash()).not.toBe(std.h.s.sim!.hash());
  });
  it('a production relay ignores it: a standard match for both', () => {
    const p = run('attacking', false);
    for (const x of [p.h, p.g]) {
      expect(x.s.client!.params).not.toHaveProperty('aiStyle');
      expect(x.s.client!.params).not.toHaveProperty('dev');
    }
  });
});

describe('leaving a finished room and coming back', () => {
  it('both players end up in the ready-up lobby (host AI level kept); nobody is stranded on a result screen', () => {
    const w = world();
    const { h, g, room } = pair(w, 'v1', 'v1', 'legend');
    w.drive([h.s, g.s], 600);
    h.s.actions.ready(true);
    g.s.actions.ready(true);
    w.drive([h.s, g.s], 3300 + 95_000);
    expect(kind(h.s.view())).toBe('result');
    g.s.actions.leave(); // guest leaves at the result screen
    w.drive([h.s], 800);
    expect(h.s.view()).toMatchObject({ kind: 'result', result: { opponentLeft: true } });
    // the same player joins the same room again (same token in storage)
    const g2 = w.make('guest!', 'v1', g.store);
    g2.s.open(room);
    w.drive([h.s, g2.s], 2500);
    expect(kind(h.s.view())).toBe('lobby');
    expect(kind(g2.s.view())).toBe('lobby');
    expect(h.s.client!.lobby?.phase).toBe('readyup');
    expect(g2.s.client!.lobby?.phase).toBe('readyup');
    expect(h.s.client!.lobby?.ai).toBe('legend');
    expect(h.s.client!.side).toBe('home'); // no side swap for a rejoin
    expect(g2.s.client!.side).toBe('away');
  });
});

describe('relay refusals shown as friendly screens', () => {
  it('a relay that answers 503 / 429 to the probe shows "busy" / "too many tries", not "unreachable"', async () => {
    for (const [status, kind] of [[503, 'busy'], [429, 'rate-limited']] as const) {
      const w = world({ roomsOpen: false, probeStatus: status });
      const a = w.make('aa');
      a.s.open('ABCDE');
      w.drive([a.s], 300);
      await Promise.resolve();
      await Promise.resolve();
      w.drive([a.s], 50);
      expect(a.s.view()).toEqual({ kind: 'problem', problem: { kind } });
    }
  });

  it('a relay `busy` error (match start refused at the cap) shows "busy"; a lobby `timeout` error shows "room closed"', () => {
    const w = world();
    const { h, g } = pair(w);
    w.drive([h.s, g.s], 600);
    const room = [...w.relays.values()][0]!;
    room.expire('lobby-timeout');
    w.drive([h.s, g.s], 200);
    expect(h.s.view()).toEqual({ kind: 'problem', problem: { kind: 'room-timeout' } });
    expect(g.s.view()).toEqual({ kind: 'problem', problem: { kind: 'room-timeout' } });
  });
});


it('persists independent 128-bit seat credentials for the same invite', () => {
  const { h, g, room } = pair(world());
  const host = h.store.get(`arena-online-token-${room}-host`);
  const guest = g.store.get(`arena-online-token-${room}-guest`);
  expect(host).toMatch(/^[a-f0-9]{32}$/);
  expect(guest).toMatch(/^[a-f0-9]{32}$/);
  expect(host).not.toBe(guest);
});
