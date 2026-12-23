// Deterministic lockstep test kit (lead): two clients + a relay on a VirtualNet, driven in
// virtual time. Worker D's harness builds on this. No real time, sockets or randomness.

import { createRng } from '../game/rng';
import type { Intent } from '../game/types';
import { type LinkOptions, type Link, VirtualNet, createLink } from './loopback';
import { Netplay, type NetplayOptions } from './netplay';
import { type MatchParams, TICK_MS } from './protocol';
import { RelayCore, type RelayOptions } from './relay-core';
import type { LockstepSim } from './sim';

export const SIM_VERSION = 'test-sim-1';

/** A tiny deterministic sim: state evolves from both players' inputs. Corruptible for tests. */
export class ToySim implements LockstepSim {
  tick = 0;
  acc: number;
  constructor(seed: number, public length = 1800) {
    this.acc = seed >>> 0;
  }
  get finished(): boolean {
    return this.tick >= this.length;
  }
  step(home: Intent, away: Intent): void {
    if (this.finished) return;
    const h = (home.move.x * 4 + 4) | ((home.move.y * 4 + 4) << 4) | (home.action ? 256 : 0) | (home.sprint ? 512 : 0);
    const a = (away.move.x * 4 + 4) | ((away.move.y * 4 + 4) << 4) | (away.action ? 256 : 0) | (away.sprint ? 512 : 0);
    this.acc = (Math.imul(this.acc, 1103515245) + h * 7 + a * 13 + this.tick + 12345) >>> 0;
    this.tick++;
  }
  hash(): string { return `${this.tick}:${this.acc.toString(16)}`; }
  save(): unknown { return { tick: this.tick, acc: this.acc }; }
  load(s: unknown): void { const o = s as { tick: number; acc: number }; this.tick = o.tick; this.acc = o.acc; }
  hashSaved(s: unknown): string { const o = s as { tick: number; acc: number }; return `${o.tick}:${o.acc.toString(16)}`; }
  snapshot(): string { return JSON.stringify({ tick: this.tick, acc: this.acc, length: this.length }); }
  restore(s: string): void {
    const o = JSON.parse(s) as { tick: number; acc: number; length: number };
    this.tick = o.tick;
    this.acc = o.acc;
    this.length = o.length;
  }
}

export type Script = (ms: number, side: 'home' | 'away') => Intent;

/** Deterministic pseudo-keyboard: changes direction/actions every few ticks. */
export const wander: Script = (ms, side) => {
  const slot = Math.floor(ms / 120) * (side === 'home' ? 1 : 3) + (side === 'home' ? 7 : 11);
  const r = createRng(slot)();
  const dirs = [[0, 0], [1, 0], [-1, 0], [0, 1], [0, -1], [Math.SQRT1_2, Math.SQRT1_2]];
  const d = dirs[Math.floor(r * dirs.length)]!;
  const i: Intent = { move: { x: d[0]!, y: d[1]! } };
  if (r > 0.9) i.action = 'pass';
  if (r < 0.2) i.sprint = true;
  return i;
};

export type RunOptions = {
  /** Build identity both clients and the relay use (default: the toy sim's). */
  version?: string;
  /** Match parameters override (preset id, difficulty) for the real sim. */
  params?: Partial<MatchParams>;
  link?: Partial<LinkOptions>;
  seed?: number;
  simLength?: number;
  inputDelay?: number;
  slackMs?: number;
  forfeitMs?: number;
  script?: Script;
  createSim?: (p: MatchParams) => LockstepSim;
  simVersion?: { home?: string; away?: string };
  /** Freeze a client (no stepping; heartbeat about once a second) between two virtual times (AFK / blurred tab). */
  afk?: { side: 'home' | 'away'; fromMs: number; toMs: number };
  /** Sever a client's link at atMs; reconnect on a fresh link at reconnectAtMs (never if undefined). */
  drop?: { side: 'home' | 'away'; atMs: number; reconnectAtMs?: number };
  /** Silently corrupt a client's sim state when it reaches the given tick. */
  corrupt?: { side: 'home' | 'away'; atTick: number }[];
  maxMs?: number;
  relay?: Partial<RelayOptions>;
};

export type Run = {
  net: VirtualNet;
  relay: RelayCore;
  home: Netplay;
  away: Netplay;
  links: Record<'home' | 'away', Link>;
  elapsedMs: number;
  /** Max wall-ms a client spent unable to step (home/away). */
  maxStallMs: Record<'home' | 'away', number>;
  /** Virtual time at which each client's longest stall ended. */
  stallAtMs: Record<'home' | 'away', number>;
  bytes: number;
};

export function runLockstep(o: RunOptions = {}): Run {
  const net = new VirtualNet();
  const params: MatchParams = {
    seed: o.seed ?? 7,
    preset: 'toy',
    difficulty: { home: 'pro', away: 'pro' },
    inputDelay: o.inputDelay ?? 4,
    ...o.params,
  };
  const relay = new RelayCore({
    now: net.now,
    simVersion: o.version ?? SIM_VERSION,
    roomCode: 'ABCDE',
    makeParams: () => params,
    ...(o.slackMs !== undefined ? { slackMs: o.slackMs } : {}),
    ...(o.forfeitMs !== undefined ? { forfeitMs: o.forfeitMs } : {}),
    ...o.relay,
  });
  const script = o.script ?? wander;
  const createSim = o.createSim ?? ((p: MatchParams) => new ToySim(p.seed, o.simLength ?? 1800));
  const linkOpts = (n: number): LinkOptions => ({ latencyMs: 0, ...o.link, seed: (o.seed ?? 7) * 10 + n });
  const links = { home: createLink(net, linkOpts(1)), away: createLink(net, linkOpts(2)) };
  const mk = (side: 'home' | 'away'): Netplay => {
    const base: NetplayOptions = {
      transport: links[side].a,
      now: net.now,
      room: 'ABCDE',
      token: `tok-${side}`,
      simVersion: o.simVersion?.[side] ?? o.version ?? SIM_VERSION,
      createSim,
      sample: () => script(net.now(), side),
    };
    return new Netplay(base);
  };
  relay.connect(links.home.b);
  relay.connect(links.away.b);
  const home = mk('home');
  const away = mk('away');
  const clients = { home, away };
  net.advanceTo(1);
  home.ready();
  away.ready();

  const acc = { home: 0, away: 0 };
  const stall = { home: 0, away: 0 };
  const stallAt = { home: 0, away: 0 };
  const corrupted = new Set<number>();
  const STEP = 4;
  const maxMs = o.maxMs ?? 120_000;
  let t = 1;
  let dropped = false;
  let reconnected = false;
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
      if (o.afk && o.afk.side === side && t >= o.afk.fromMs && t < o.afk.toMs) {
        // Blurred tab: no rendering/stepping, but a throttled timer keeps the socket alive.
        if (t % 1000 < STEP) c.pump();
        continue;
      }
      c.pump();
      acc[side] = Math.min(acc[side] + STEP, TICK_MS * 5);
      const want = Math.floor(acc[side] / TICK_MS);
      const n = want > 0 ? c.advance(want) : 0;
      acc[side] -= n * TICK_MS;
      if (c.state === 'playing' && want > 0 && n === 0) {
        const ms = c.stalledSince === null ? 0 : net.now() - c.stalledSince;
        if (ms > stall[side]) { stall[side] = ms; stallAt[side] = net.now(); }
      }
      for (const k of o.corrupt ?? []) {
        if (k.side === side && c.sim && c.sim.tick === k.atTick && !corrupted.has(k.atTick * 2 + (side === 'home' ? 0 : 1))) {
          corrupted.add(k.atTick * 2 + (side === 'home' ? 0 : 1));
          (c.sim as ToySim).acc ^= 0x5bd1e995;
        }
      }
    }
    const done = (c: Netplay) => c.state === 'finished' || c.state === 'ended';
    if (done(home) && done(away) && relay.phase !== 'playing') break;
  }
  return {
    net, relay, home, away, links, elapsedMs: t,
    maxStallMs: stall,
    stallAtMs: stallAt,
    bytes: (links.home.a as unknown as { bytes: number }).bytes + (links.away.a as unknown as { bytes: number }).bytes,
  };
}
