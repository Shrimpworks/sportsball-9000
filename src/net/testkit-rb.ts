// Rollback test kit (lead): two RollbackClients and a rollback-mode relay on a VirtualNet, driven
// in virtual time at 60 Hz per client. Worker D's grid harness builds on this.

import type { Difficulty, Intent } from '../game/types';
import { createLink, VirtualNet, type Link, type LinkOptions } from './loopback';
import { type MatchParams, TICK_MS } from './protocol';
import { RelayCore } from './relay-core';
import { RollbackClient } from './rollback-client';
import type { LockstepSim } from './sim';
import { SIM_VERSION, ToySim, wander, type Script } from './testkit';

export type RbRunOptions = {
  link?: Partial<LinkOptions>;
  seed?: number;
  simLength?: number;
  inputDelay?: number;
  window?: number;
  forfeitMs?: number;
  script?: Script;
  version?: string;
  params?: Partial<MatchParams>;
  createSim?: (p: MatchParams) => LockstepSim;
  /** Freeze a client (no stepping; heartbeat once per second) between two virtual times. */
  afk?: { side: 'home' | 'away'; fromMs: number; toMs: number };
  drop?: { side: 'home' | 'away'; atMs: number; reconnectAtMs?: number };
  /** Silently corrupt a client's sim state when it reaches the tick. */
  corrupt?: { side: 'home' | 'away'; atTick: number }[];
  /** Start the clients with different wall-clock offsets (ms) to exercise throttling. */
  startSkewMs?: number;
  /** Use explicit roles (host = home, guest = away). The host connects first: a guest cannot open a room nobody hosts. */
  explicitRoles?: boolean;
  /** Keep running this long after everyone finished (lets repeated end notices arrive). */
  settleMs?: number;
  maxMs?: number;
  /** Receives the relay's diagnostic events. */
  relayLog?: (type: string, data: Record<string, unknown>) => void;
  /** Waiting-room flow on the relay (clients call ready() at once, so kickoff follows the 3 s countdown). */
  readyUp?: { deadlineMs: number; countdownMs: number };
  /** With `explicitRoles`: the host's AI level for the other athletes (sent in its hello, a room setting). */
  hostAi?: Difficulty;
  /** With `explicitRoles`: DEV MODE 'match'-scope settings the host sends; `devParams` lets the relay accept them. */
  hostDev?: Record<string, string>;
  devParams?: boolean;
};

export type RbRun = {
  net: VirtualNet;
  relay: RelayCore;
  home: RollbackClient;
  away: RollbackClient;
  links: Record<'home' | 'away', Link>;
  elapsedMs: number;
  /** Zero-lag oracle: a single sim fed the relay's authoritative inputs. */
  oracleHash: () => string;
};

export function runRollback(o: RbRunOptions = {}): RbRun {
  const net = new VirtualNet();
  const params: MatchParams = {
    seed: o.seed ?? 7,
    preset: 'toy',
    difficulty: { home: 'pro', away: 'pro' },
    inputDelay: o.inputDelay ?? 2,
    ...o.params,
  };
  const version = o.version ?? SIM_VERSION;
  const createSim = o.createSim ?? ((p: MatchParams) => new ToySim(p.seed, o.simLength ?? 1800));
  const relay = new RelayCore({ now: net.now, simVersion: version, roomCode: 'ABCDE', makeParams: () => params, mode: 'rollback', ...(o.readyUp ? { readyUp: o.readyUp } : {}), ...(o.relayLog ? { onLog: o.relayLog } : {}), ...(o.forfeitMs !== undefined ? { forfeitMs: o.forfeitMs } : {}), ...(o.devParams ? { devParams: true } : {}) });
  const script = o.script ?? wander;
  const linkOpts = (n: number): LinkOptions => ({ latencyMs: 0, ...o.link, seed: (o.seed ?? 7) * 10 + n });
  const links = { home: createLink(net, linkOpts(1)), away: createLink(net, linkOpts(2)) };
  const mk = (side: 'home' | 'away'): RollbackClient =>
    new RollbackClient({
      transport: links[side].a,
      now: net.now,
      room: 'ABCDE',
      token: `tok-${side}`,
      simVersion: version,
      createSim,
      sample: () => script(net.now(), side),
      ...(o.explicitRoles ? { role: (side === 'home' ? 'host' : 'guest') as 'host' | 'guest' } : {}),
      ...(o.explicitRoles && o.hostAi && side === 'home' ? { ai: o.hostAi } : {}),
      ...(o.explicitRoles && o.hostDev && side === 'home' ? { dev: o.hostDev } : {}),
      ...(o.window !== undefined ? { window: o.window } : {}),
    });
  relay.connect(links.home.b);
  relay.connect(links.away.b);
  const home = mk('home');
  const away2 = mk('away');
  const clients = { home, away: away2 };
  net.advanceTo(1);
  home.ready();
  away2.ready();

  const acc = { home: 0, away: 0 };
  const STEP = 4;
  const maxMs = o.maxMs ?? 120_000;
  const corrupted = new Set<number>();
  let t = 1;
  let dropped = false;
  let reconnected = false;
  let doneAt: number | null = null;
  while (t < maxMs) {
    t += STEP;
    net.advanceTo(t);
    relay.process();
    if (o.drop && !dropped && t >= o.drop.atMs) {
      dropped = true;
      links[o.drop.side].drop();
    }
    if (o.drop?.reconnectAtMs !== undefined && !reconnected && t >= o.drop.reconnectAtMs) {
      reconnected = true;
      const side = o.drop.side;
      links[side] = createLink(net, linkOpts(side === 'home' ? 3 : 4));
      relay.connect(links[side].b);
      clients[side].rebind(links[side].a);
    }
    for (const side of ['home', 'away'] as const) {
      const c = clients[side];
      if (o.startSkewMs && side === 'away' && t < o.startSkewMs) continue;
      if (o.afk && o.afk.side === side && t >= o.afk.fromMs && t < o.afk.toMs) {
        if (t % 1000 < STEP) c.pump();
        continue;
      }
      c.pump();
      acc[side] += STEP;
      while (acc[side] >= TICK_MS) {
        acc[side] -= TICK_MS;
        c.step();
        for (const k of o.corrupt ?? []) {
          const key = k.atTick * 2 + (side === 'home' ? 0 : 1);
          if (k.side === side && c.sim && c.sim.tick === k.atTick && !corrupted.has(key)) {
            corrupted.add(key);
            (c.sim as ToySim).acc ^= 0x5bd1e995;
          }
        }
      }
    }
    const done = (c: RollbackClient) => c.state === 'finished' || c.state === 'ended';
    if (done(home) && done(away2) && relay.phase !== 'playing') {
      doneAt ??= t;
      if (t - doneAt >= (o.settleMs ?? 0)) break;
    }
  }
  return {
    net, relay, home, away: away2, links, elapsedMs: t,
    oracleHash: () => {
      const sim = createSim(params);
      for (const [h, a] of relay.authoritativeLog()) {
        if (sim.finished) break;
        sim.step(decode(h), decode(a));
      }
      return sim.hash();
    },
  };
}

import { decodeIntent } from './protocol';
const decode = (c: number): Intent => decodeIntent(c);
