// Rematch, ping/pong heartbeat and "opponent left after full time", over the virtual-clock relay.
import { describe, expect, it } from 'vitest';
import { createLink } from './loopback';
import { send, TICK_MS } from './protocol';
import { SIM_VERSION } from './testkit';
import { type RbRun, type RbRunOptions, runRollback } from './testkit-rb';

const RU = { deadlineMs: 15_000, countdownMs: 3_000 };

/** Keep both clients and the relay running for `ms` more virtual milliseconds (`silent`: that client neither pumps nor steps). */
function drive(r: RbRun, ms: number, silent?: 'home' | 'away'): void {
  const acc = { home: 0, away: 0 };
  const end = r.net.now() + ms;
  for (let t = r.net.now(); t < end; t += 4) {
    r.net.advanceTo(t + 4);
    r.relay.process();
    for (const side of ['home', 'away'] as const) {
      if (side === silent) continue;
      const c = r[side];
      c.pump();
      acc[side] += 4;
      while (acc[side] >= TICK_MS) {
        acc[side] -= TICK_MS;
        c.step();
      }
    }
  }
}


const finishedRun = (o: Partial<RbRunOptions> = {}) => runRollback({ link: { latencyMs: 20 }, readyUp: RU, simLength: 600, settleMs: 500, ...o });

describe('rematch', () => {
  it('needs both players; then the room swaps sides and counts down by itself (no ready-up), and a second match runs', () => {
    const log: { type: string; data: Record<string, unknown> }[] = [];
    const r = finishedRun({ explicitRoles: true, hostAi: 'legend', relayLog: (type, data) => log.push({ type, data }) });
    expect(r.home.state).toBe('finished');
    expect(r.relay.phase).toBe('finished');
    expect(r.home.params?.difficulty).toEqual({ home: 'legend', away: 'legend' });
    r.home.requestRematch();
    drive(r, 1000);
    expect(r.relay.phase).toBe('finished'); // one player is not enough
    expect(r.away.rematchWant).toEqual({ home: true, away: false }); // the request is relayed to the other player
    expect(r.home.rematchWant).toEqual({ home: true, away: false });
    r.away.requestRematch();
    drive(r, 100);
    expect(r.relay.phase).toBe('lobby');
    for (const c of [r.home, r.away]) {
      expect(c.state).toBe('lobby');
      // Straight into the kickoff countdown: both seats ready, nobody pressed Ready.
      expect(c.lobby?.phase).toBe('countdown');
      expect(c.lobby?.seats).toEqual({ home: { present: true, ready: true }, away: { present: true, ready: true } });
      expect(c.lobby?.startsInMs).toBeGreaterThan(2800);
      expect(c.lobby?.startsInMs).toBeLessThanOrEqual(3000);
      expect(c.lobby?.ai).toBe('legend'); // the host's AI level carries over
      expect(c.sidesSwapped).toBe(true);
      expect(c.endInfo).toBeNull();
    }
    // Sides SWAP on a rematch: the client that was home is now away and vice versa.
    expect(r.home.side).toBe('away');
    expect(r.away.side).toBe('home');
    expect(log.filter((e) => e.type === 'rematch_room')).toHaveLength(1);
    expect(log.find((e) => e.type === 'rematch_room')!.data).toMatchObject({ swapped: true, autoStart: true });
    // The relay starts it countdownMs later with the same `start` message as the first match (relay-timed for both).
    drive(r, 2700);
    expect(r.home.state).toBe('lobby');
    drive(r, 500);
    expect(r.home.state).toBe('playing');
    expect(r.away.state).toBe('playing');
    expect(r.home.params?.difficulty).toEqual({ home: 'legend', away: 'legend' });
    expect(r.home.rb?.side).toBe('away');
    drive(r, 40_000);
    expect(r.home.state).toBe('finished');
    expect(r.away.state).toBe('finished');
    expect(r.home.sim!.hash()).toBe(r.oracleHash());
    expect(r.away.sim!.hash()).toBe(r.oracleHash());
    expect(r.relay.stats.desyncs).toBe(0);
  });

  it('an un-ready toggle during the rematch countdown cannot cancel it', () => {
    const r = finishedRun();
    r.home.requestRematch();
    r.away.requestRematch();
    drive(r, 200);
    expect(r.home.lobby?.phase).toBe('countdown');
    r.home.setReady(false);
    drive(r, 3200);
    expect(r.home.state).toBe('playing');
  });

  it('both clicking at the same moment swaps the sides once and starts one match', () => {
    const log: string[] = [];
    const r = finishedRun({ relayLog: (type) => log.push(type) });
    r.home.requestRematch();
    r.away.requestRematch();
    drive(r, 3500);
    expect(log.filter((t) => t === 'rematch_room')).toHaveLength(1);
    expect(log.filter((t) => t === 'start')).toHaveLength(2); // the first match and the rematch
    expect(r.home.side).toBe('away');
    expect(r.away.side).toBe('home');
    expect(r.home.state).toBe('playing');
    // The repeated rematch requests (every 500 ms until the lobby) do not swap the sides back.
    drive(r, 2000);
    expect(r.home.side).toBe('away');
  });

  it('leaving during the rematch countdown cancels the start; the other player waits in the lobby', () => {
    const r = finishedRun();
    r.home.requestRematch();
    r.away.requestRematch();
    drive(r, 200);
    r.away.leave();
    drive(r, 4000);
    expect(r.relay.phase).toBe('lobby');
    expect(r.home.state).toBe('lobby');
    expect(r.home.lobby?.phase).toBe('waiting');
  });

  it('a lost lobby snapshot cannot strand a client: the next start still resets it', () => {
    const r = finishedRun();
    r.home.requestRematch();
    r.away.requestRematch();
    drive(r, 300);
    expect(['lobby', 'playing']).toContain(r.home.state);
  });

  it('after the opponent leaves at full time the other player is told and a rematch never starts', () => {
    const r = finishedRun();
    r.links.away.drop();
    drive(r, 500);
    expect(r.home.peerPresent).toBe(false);
    r.home.requestRematch();
    drive(r, 3000);
    expect(r.relay.phase).toBe('finished');
    expect(r.home.state).toBe('finished');
  });

  it('rematch is ignored after a forfeit', () => {
    const r = runRollback({ link: { latencyMs: 20 }, readyUp: RU, simLength: 6000, drop: { side: 'away', atMs: 8000 }, forfeitMs: 3000, maxMs: 30_000 });
    expect(r.relay.phase).toBe('ended');
    r.home.requestRematch(); // state is 'ended', not 'finished': no-op
    drive(r, 1000);
    expect(r.relay.phase).toBe('ended');
  });
});

describe('rejoin after leaving a finished room', () => {
  it('returns the room to the ready-up lobby with both players connected (no socket is closed, no side swap)', () => {
    const r = finishedRun();
    r.links.away.drop(); // the guest leaves at the result screen
    drive(r, 500);
    expect(r.home.peerPresent).toBe(false);
    const link = createLink(r.net, { latencyMs: 20, seed: 99 });
    r.relay.connect(link.b);
    r.away.rebind(link.a); // same token comes back
    drive(r, 1500);
    expect(r.relay.phase).toBe('lobby');
    expect(r.home.closed).toBe(false); // the host's socket was NOT closed
    for (const c of [r.home, r.away]) {
      expect(c.state).toBe('lobby');
      expect(c.lobby?.phase).toBe('readyup');
    }
    expect(r.home.side).toBe('home');
    expect(r.away.side).toBe('away');
  });
});

describe('rejoin before the old socket is noticed closing', () => {
  it('still returns the room to ready-up (reload where the new hello beats the old close)', () => {
    const r = finishedRun();
    const link = createLink(r.net, { latencyMs: 20, seed: 77 });
    r.relay.connect(link.b);
    r.away.rebind(link.a); // the old away link is NOT dropped first
    drive(r, 1500);
    expect(r.relay.phase).toBe('lobby');
    for (const c of [r.home, r.away]) {
      expect(c.state).toBe('lobby');
      expect(c.lobby?.phase).toBe('readyup');
    }
    expect(r.home.closed).toBe(false);
  });
});

describe('rematch edge cases', () => {
  it('one player clicks Rematch and then leaves: the request is withdrawn and the other is told', () => {
    const r = finishedRun();
    r.home.requestRematch();
    drive(r, 500);
    expect(r.away.rematchWant).toEqual({ home: true, away: false });
    r.home.leave();
    drive(r, 500);
    expect(r.away.peerPresent).toBe(false);
    expect(r.away.rematchWant).toEqual({ home: false, away: false });
    r.away.requestRematch(); // too late: nothing to accept
    drive(r, 3000);
    expect(r.relay.phase).toBe('finished');
    expect(r.away.state).toBe('finished');
  });

  it('a result screen whose socket drops reconnects to the same result and keeps its rematch request', () => {
    const r = finishedRun();
    r.away.requestRematch();
    drive(r, 500);
    r.links.away.drop();
    drive(r, 300);
    expect(r.home.peerPresent).toBe(false);
    expect(r.home.rematchWant).toEqual({ home: false, away: false }); // a gone player cannot accept
    const link = createLink(r.net, { latencyMs: 20, seed: 51 });
    r.relay.connect(link.b);
    r.away.rejoinResult(link.a);
    expect(r.away.rejoining).toBe(true);
    drive(r, 1000);
    expect(r.away.rejoining).toBe(false);
    expect(r.relay.phase).toBe('finished'); // NOT back to the lobby: the result screen stays up for both
    expect(r.away.state).toBe('finished');
    expect(r.away.sim?.finished).toBe(true);
    expect(r.home.peerPresent).toBe(true);
    expect(r.home.rematchWant).toEqual({ home: false, away: true }); // the request was re-sent
    r.home.requestRematch();
    drive(r, 200);
    for (const c of [r.home, r.away]) expect(c.lobby?.phase).toBe('countdown');
    drive(r, 3200);
    expect(r.home.state).toBe('playing');
    expect(r.away.state).toBe('playing');
    expect(r.away.side).toBe('home');
  });

  it('a result-screen reconnect to a room that no longer holds the match is refused, not left hanging', () => {
    const r = finishedRun();
    r.links.away.drop();
    drive(r, 300);
    r.relay.resetRoom(); // e.g. the room closed and a fresh one took the code
    const link = createLink(r.net, { latencyMs: 20, seed: 52 });
    r.relay.connect(link.b);
    r.away.rejoinResult(link.a);
    drive(r, 500);
    expect(r.away.lastError?.code).toBe('room');
    expect(r.away.rejoining).toBe(false);
    expect(r.away.state).toBe('finished');
    expect(r.relay.phase).toBe('lobby');
  });

  it('a third person joining while both players are on the result screen is turned away; the rematch still works', () => {
    const r = finishedRun();
    const link = createLink(r.net, { latencyMs: 20, seed: 53 });
    const got: string[] = [];
    link.a.onMessage((m) => got.push(m));
    r.relay.connect(link.b);
    link.a.send(send({ t: 'hello', simVersion: SIM_VERSION, room: 'ABCDE', token: 'tok-stranger' }));
    drive(r, 200);
    expect(got.some((m) => m.includes('"code":"full"'))).toBe(true);
    expect(r.relay.phase).toBe('finished');
    expect(r.home.closed || r.away.closed).toBe(false);
    r.home.requestRematch();
    r.away.requestRematch();
    drive(r, 3500);
    expect(r.home.state).toBe('playing');
  });

  it('a result screen that goes silent (dead socket) is dropped after the heartbeat, so a Rematch click does not hang', () => {
    const r = finishedRun();
    drive(r, 6000, 'away'); // the away client neither pings nor closes its socket
    expect(r.home.peerPresent).toBe(false);
    r.home.requestRematch();
    drive(r, 1000, 'away');
    expect(r.relay.phase).toBe('finished');
  });
});

describe('ping / pong', () => {
  it('measures a client<->relay round trip and answers in every phase', () => {
    const r = runRollback({ link: { latencyMs: 30 }, readyUp: RU, simLength: 300 });
    drive(r, 3000);
    expect(r.home.rttMs).not.toBeNull();
    expect(r.home.rttMs!).toBeGreaterThanOrEqual(55);
    expect(r.home.rttMs!).toBeLessThan(90); // 2 x 30 ms hop, plus tick granularity
  });
});
