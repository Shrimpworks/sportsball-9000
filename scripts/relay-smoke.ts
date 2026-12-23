import { randomRoomCode } from '../src/net/room-code';
// Local two-client rollback smoke with seeded latency, jitter and loss.
import { MatchSim, matchSimVersion } from '../src/net/match-sim';
import { DelayedTransport } from '../src/net/delayed-transport';
import { TICK_MS } from '../src/net/protocol';
import { RollbackClient } from '../src/net/rollback-client';
import { WebSocketTransport } from '../src/net/ws-transport';
import { wander } from '../src/net/testkit';

declare const process: { argv: string[]; exit(code: number): never };
const args = new Map<string, string>();
for (let i = 2; i < process.argv.length; i += 2) args.set(process.argv[i]!.replace(/^--/, ''), process.argv[i + 1] ?? '');
const URL_ = args.get('url') ?? 'ws://127.0.0.1:8787';
const RTT = Number(args.get('rtt') ?? 80);
const JITTER = Number(args.get('jitter') ?? 0);
const LOSS = Number(args.get('loss') ?? 0) / 100;
const ROOMS = Number(args.get('rooms') ?? 1);
const MAX_S = Number(args.get('max') ?? 140);

if (!/^ws:\/\/127\.0\.0\.1:\d{1,5}$/.test(URL_) || !Number.isInteger(ROOMS) || ROOMS < 1 ||
    !Number.isFinite(MAX_S) || MAX_S <= 0) throw new Error('Expected a loopback relay, positive rooms and timeout');

const version = matchSimVersion();
const t0 = performance.now();
const now = () => performance.now() - t0;

type Pair = { room: string; home: RollbackClient; away: RollbackClient; acc: { home: number; away: number }; rollbackDepths: number[] };
const pairs: Pair[] = [];
for (let r = 0; r < ROOMS; r++) {
  const room = randomRoomCode();
  const mk = (side: 'home' | 'away', n: number) => {
    const inner = new WebSocketTransport(`${URL_}/ws/${room}`);
    const transport = new DelayedTransport(inner, { oneWayMs: RTT / 4, jitterMs: JITTER, lossRate: LOSS, seed: r * 10 + n });
    return new RollbackClient({
      transport,
      now,
      room,
      token: crypto.randomUUID(),
      simVersion: version,
      createSim: (p) => new MatchSim(p),
      sample: () => wander(now(), side),
    });
  };
  const home = mk('home', 1);
  const away = mk('away', 2);
  home.ready();
  away.ready();
  pairs.push({ room, home, away, acc: { home: 0, away: 0 }, rollbackDepths: [] });
}

let last = now();
const timer = setInterval(() => {
  const t = now();
  const dt = Math.min(t - last, 100);
  last = t;
  for (const p of pairs) {
    for (const side of ['home', 'away'] as const) {
      const c = p[side];
      c.pump();
      p.acc[side] += dt;
      while (p.acc[side] >= TICK_MS) {
        p.acc[side] -= TICK_MS;
        c.step();
      }
    }
  }
  const done = pairs.every((p) => ['finished', 'ended'].includes(p.home.state) && ['finished', 'ended'].includes(p.away.state));
  if (done || t > MAX_S * 1000) {
    clearInterval(timer);
    let bad = 0;
    console.log(`RTT ${RTT} jitter ${JITTER} loss ${(LOSS * 100).toFixed(0)}% rooms ${ROOMS}`);
    for (const p of pairs) {

      const hh = p.home.sim?.hash(), ah = p.away.sim?.hash();
      const ok = hh !== undefined && hh === ah && p.home.state === 'finished' && p.away.state === 'finished' && p.home.endInfo?.reason !== 'abort';
      if (!ok) bad++;
    }
    console.log(bad === 0 ? 'ALL OK' : `FAILURES: ${bad}`);
    process.exit(bad === 0 ? 0 : 1);
  }
}, 4);
