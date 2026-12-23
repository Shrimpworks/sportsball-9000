// DEV ONLY: turn client + relay net logs (JSON lines) into a plain-language summary.
// Pure (no I/O); scripts/netlog-summary.ts reads /tmp/arena-net-logs and prints the result.

export type Entry = { type: string; w?: number; t?: number; tick?: number | null; [k: string]: unknown };
export type ClientLog = { name: string; entries: Entry[] };

export const parseLines = (text: string): Entry[] => {
  const out: Entry[] = [];
  for (const line of text.split('\n')) {
    if (!line.trim()) continue;
    try {
      const e = JSON.parse(line) as Entry;
      if (e && typeof e.type === 'string') out.push(e);
    } catch {
      /* truncated line (page died mid-write) */
    }
  }
  return out;
};

const clock = (ms: number | undefined): string => (ms === undefined ? '?' : new Date(ms).toISOString().slice(11, 23));
const pct = (a: number, b: number): string => (b ? `${Math.round((a / b) * 1000) / 10}%` : 'n/a');
const num = (v: unknown, d = 0): number => (typeof v === 'number' ? v : d);
const wallOf = (e: Entry): number | undefined => (typeof e.w === 'number' ? e.w : typeof e.t === 'number' ? e.t : undefined);

type Seat = 'home' | 'away';

/** Summarise one seat's client log. Returns lines plus the facts the relay cross-checks need. */
function clientSection(log: ClientLog, anomalies: string[]): { lines: string[]; side: Seat | null; beats: Entry[]; sentMax: number } {
  const es = log.entries;
  const L: string[] = [];
  const load = es.find((e) => e.type === 'page_load');
  const beats = es.filter((e) => e.type === 'heartbeat');
  const side = ([...beats].reverse().find((b) => b.side)?.side ?? es.find((e) => e.type === 'client_event' && e.side)?.side ?? null) as Seat | null;
  const first = wallOf(es[0]!);
  const lastE = wallOf(es[es.length - 1]!);
  L.push(`== ${log.name}  seat: ${side ?? '?'}  role: ${String(load?.role ?? 'auto')} ==`);
  if (load) {
    L.push(`page: ${String(load.href)}`);
    L.push(`browser: ${String(load.userAgent)}`);
    L.push(`build ${String(load.simVersion)}  shim ${JSON.stringify(load.shim)}`);
  }
  L.push(`span ${clock(first)} -> ${clock(lastE)}  (${es.length} lines, ${beats.length} heartbeats)`);

  // connection: invalid room, failed or refused sockets, hello retries, never joining
  const invalid = es.find((e) => e.type === 'room_invalid');
  if (invalid) {
    L.push(`connection: NEVER CONNECTED - invalid room code ${String(invalid.room)} (page refused it before opening a socket; suggested ${String(invalid.suggestion)})`);
    anomalies.push(`[${log.name}] invalid room code ${String(invalid.room)}: the page never connected (rule: 5-6 chars from ABCDEFGHJKLMNPQRSTUVWXYZ23456789).`);
  }
  const fails = es.filter((e) => e.type === 'connect_fail');
  const joinedAt = es.find((e) => e.type === 'rx' && e.msg === 'joined');
  const helloTx = es.filter((e) => e.type === 'tx' && e.msg === 'hello').length;
  const closes = es.filter((e) => e.type === 'socket_close' || e.type === 'socket_closing');
  for (const f of fails) {
    const why =
      f.kind === 'room'
        ? `relay rejected the room code (HTTP ${num(f.status)} on /ws/${String(f.room)})`
        : f.kind === 'refused'
          ? `relay is up but refused the WebSocket (HTTP ${num(f.status)})`
          : f.kind === 'unreachable'
            ? `relay unreachable at ${String(f.relay)}`
            : `connection lost (${String(f.detail ?? '')})`;
    L.push(`connection: FAILED at ${clock(wallOf(f))}: ${why}; ${helloTx} hello message(s) sent`);
    anomalies.push(`[${log.name}] connection failure: ${why}.`);
  }
  if (!invalid && !fails.length && !joinedAt && es.some((e) => e.type === 'page_load')) {
    L.push(`connection: never joined (no 'joined' reply from the relay); socket close events: ${closes.length}`);
    anomalies.push(`[${log.name}] never joined room: no 'joined' reply (${helloTx} hello(s) sent, ${closes.length} socket close event(s)).`);
  }
  if (helloTx > 10) anomalies.push(`[${log.name}] ${helloTx} hello messages sent (handshake retry storm?).`);
  const errReplies = es.filter((e) => e.type === 'rx' && e.msg === 'error');
  for (const r of errReplies) anomalies.push(`[${log.name}] relay error reply: ${String(r.code)}: ${String(r.message)}`);

  // waiting room
  const lobbies = es.filter((e) => e.type === 'lobby');
  const presses = es.filter((e) => e.type === 'ready_press');
  if (lobbies.length || presses.length) {
    L.push(`waiting room: ${lobbies.map((e) => `${clock(wallOf(e))} ${String(e.phase)}`).join(' > ')}`);
    if (presses.length) L.push(`ready presses: ${presses.map((e) => `${clock(wallOf(e))} ${e.next ? 'READY' : 'cancel'} (${Math.round(num(e.remainingMs) / 1000)} s left)`).join(', ')}`);
    else L.push('ready presses: none (this player never pressed Ready; the match started at the deadline)');
  }

  // focus
  const playing = beats.filter((b) => b.state === 'playing');
  const pf = playing.filter((b) => b.hasFocus === true).length;
  const pv = playing.filter((b) => b.visibility === 'visible').length;
  L.push(`focus while playing: ${pct(pf, playing.length)} of ${playing.length} s had keyboard focus; ${pct(pv, playing.length)} page visible`);
  const focusEvents = es.filter((e) => e.type === 'focus');
  if (focusEvents.length) L.push(`focus transitions: ${focusEvents.length} (${focusEvents.slice(0, 8).map((e) => `${clock(wallOf(e))} ${String(e.ev)} focus=${String(e.hasFocus)}`).join('; ')}${focusEvents.length > 8 ? '; …' : ''})`);
  const unfocusedPlaying = playing.filter((b) => b.hasFocus === false);
  if (unfocusedPlaying.length) anomalies.push(`[${log.name}] ${unfocusedPlaying.length} s of play WITHOUT keyboard focus (first at ${clock(wallOf(unfocusedPlaying[0]!))}): keys are ignored then.`);

  // keys
  const keys = es.filter((e) => e.type === 'key');
  const downs = keys.filter((k) => k.dir === 'down' && !k.repeat);
  const accepted = downs.filter((k) => k.accepted === true).length;
  const rejected = downs.filter((k) => k.accepted !== true && k.reason !== 'notPlaying'); // notPlaying = waiting-room key presses
  const reasons = new Map<string, number>();
  for (const r of rejected) reasons.set(String(r.reason ?? '?'), (reasons.get(String(r.reason ?? '?')) ?? 0) + 1);
  L.push(`keys: ${downs.length} mapped key presses, ${accepted} accepted${rejected.length ? `, ${rejected.length} rejected (${[...reasons].map(([k, v]) => `${k}:${v}`).join(', ')})` : ''}`);
  if (rejected.length) anomalies.push(`[${log.name}] ${rejected.length} mapped key press(es) were NOT accepted by the input layer (${[...reasons].map(([k, v]) => `${k}:${v}`).join(', ')}).`);

  // input / match summary
  const sum = [...es].reverse().find((e) => e.type === 'match_summary');
  if (sum) {
    L.push(`input: ${num(sum.ticksSampled)} ticks sampled, ${num(sum.nonNeutralPct)}% non-neutral (${num(sum.nonNeutralTicks)}), ${num(sum.neutralTicks)} neutral`);
    L.push(`netcode: rollbacks ${num(sum.rollbacks)}, max depth ${num(sum.maxDepth)}, stall slots ${num(sum.stalls)}, throttle slots ${num(sum.throttles)}, remote mispredicts ${num(sum.remoteMispredicts)}/${num(sum.remoteFrames)} frames`);
    L.push(`ended: ${sum.why === 'unload' ? 'page closed before the match finished' : String(sum.why)}; score ${JSON.stringify(sum.score)} end ${JSON.stringify(sum.end)}`);
    if (num(sum.keysPressed) > 2 && num(sum.ticksSampled) > 600 && num(sum.nonNeutralTicks) === 0) anomalies.push(`[${log.name}] ${num(sum.keysPressed)} keys accepted but EVERY sampled tick was neutral.`);
  } else L.push('input: no match_summary line (page died or log cut off before the end)');

  // rollbacks
  const rbs = es.filter((e) => e.type === 'rollback');
  if (rbs.length) {
    const byWhy = new Map<string, number>();
    for (const r of rbs) byWhy.set(`${String(r.kind ?? '?')}/${String(r.side ?? '?')}`, (byWhy.get(`${String(r.kind ?? '?')}/${String(r.side ?? '?')}`) ?? 0) + 1);
    const deepest = rbs.reduce((m, r) => (num(r.depth) > num(m.depth) ? r : m), rbs[0]!);
    L.push(`rollbacks: ${rbs.length} (${[...byWhy].map(([k, v]) => `${k}:${v}`).join(', ')}); deepest ${num(deepest.depth)} ticks at tick ${num(deepest.from)}`);
  } else L.push('rollbacks: none');

  // stalls / throttles
  const stalls = es.filter((e) => e.type === 'stall' || e.type === 'throttle');
  for (const s of stalls.slice(0, 10)) L.push(`  ${s.type} at tick ${num(s.startTick)}: ${num(s.slots)} slots, ${num(s.ms)} ms`);
  if (stalls.length > 10) L.push(`  … ${stalls.length - 10} more stall/throttle runs`);

  // timer starvation / heartbeat gaps
  const slow = beats.filter((b) => num(b.intervalMs) > 2500);
  if (slow.length) anomalies.push(`[${log.name}] ${slow.length} heartbeat gap(s) > 2.5 s (page timers starved; worst ${Math.max(...slow.map((b) => num(b.intervalMs)))} ms): the client was not stepping then.`);
  const lowTps = playing.filter((b) => num(b.tps) < 40 && num(b.intervalMs) < 2500);
  if (lowTps.length > 3) anomalies.push(`[${log.name}] ${lowTps.length} s of play ran below 40 ticks/s (stalls or throttling).`);

  // anomalies logged live
  const live = es.filter((e) => e.type === 'anomaly');
  const liveKinds = new Map<string, number>();
  for (const a of live) liveKinds.set(String(a.kind), (liveKinds.get(String(a.kind)) ?? 0) + 1);
  for (const [k, v] of liveKinds) anomalies.push(`[${log.name}] ${v}x ${k} (first at ${clock(wallOf(live.find((a) => a.kind === k)!))}).`);
  const heldNeutral = beats.filter((b) => b.moveHeld === true && (num(b.code) & 15) === 0);
  if (heldNeutral.length) anomalies.push(`[${log.name}] ${heldNeutral.length} heartbeat(s) with a movement key held but neutral intent.`);

  // controlled athlete
  const ctl = es.filter((e) => e.type === 'control');
  const reasonOf = (c: Entry): string => String(c.reason ?? (c.manual ? 'manual' : 'auto'));
  const count = (r: string) => ctl.filter((c) => reasonOf(c) === r).length;
  const autos = ctl.filter((c) => reasonOf(c) === 'auto');
  const quick = autos.filter((c, i) => i > 0 && num(c.tick) - num(autos[i - 1]!.tick) < 120).length;
  const playedS = Math.max(1, playing.length);
  L.push(`controlled athlete changes: ${ctl.length} = ${autos.length} AUTO-switch (${(autos.length * 90 / playedS).toFixed(1)} per 90 s; ${autos.length ? Math.round((100 * quick) / autos.length) : 0}% re-switched within 2 s), ${count('manual')} manual, ${count('pickup')} ball pickup, ${count('kickoff')} kickoff reset`);
  if (playing.length >= 20 && (autos.length * 90 / playedS > 10 || (autos.length >= 4 && quick / autos.length > 0.3))) anomalies.push(`[${log.name}] ${autos.length} auto-switches (${(autos.length * 90 / playedS).toFixed(1)} per 90 s, ${Math.round((100 * quick) / Math.max(1, autos.length))}% quick re-switch): control hops a lot${num(sum?.nonNeutralPct) < 30 ? ' (this seat was mostly idle, so nearby athletes keep taking over)' : ''}.`);
  for (const c of ctl.slice(0, 30)) L.push(`  t${String(c.tick ?? '?')}: ${String(c.from)}->${String(c.to)} [${reasonOf(c)}, ${c.confirmed ? 'confirmed' : 'guess'}]`);
  if (ctl.length > 30) L.push(`  … ${ctl.length - 30} more`);

  const errs = es.filter((e) => e.type === 'error');
  for (const e of errs.slice(0, 5)) anomalies.push(`[${log.name}] page error: ${String(e.message)}`);

  const states = es.filter((e) => e.type === 'state' || e.type === 'overlay');
  if (states.length) L.push(`status timeline: ${states.slice(0, 12).map((e) => `${clock(wallOf(e))} ${e.type === 'state' ? `${String(e.from)}->${String(e.to)}` : `"${String(e.title) || 'play'}"`}`).join(' | ')}${states.length > 12 ? ' | …' : ''}`);

  const sentMax = Math.max(-1, ...beats.map((b) => num(b.sentMaxTick, -1)));
  return { lines: L, side, beats, sentMax };
}

function relaySection(rel: Entry[], clients: { log: ClientLog; side: Seat | null; beats: Entry[]; sentMax: number }[], anomalies: string[]): string[] {
  const L: string[] = ['== relay =='];
  if (rel.length === 0) return [...L, 'no relay log found (relay not running, wrong room, or events evicted)'];
  const by = (t: string) => rel.filter((e) => e.type === t);
  for (const e of rel.filter((x) => ['join', 'rejoin', 'hello_reject', 'leave', 'start', 'end', 'reset_room'].includes(x.type)).slice(0, 40)) {
    const rest = { ...e } as Record<string, unknown>;
    for (const k of ['type', 't', 'w', 'room', 'phase']) delete rest[k];
    L.push(`  ${clock(wallOf(e))} ${e.type} ${JSON.stringify(rest)}`);
  }
  const fills = by('fill');
  const filledBySide: Record<Seat, number> = { home: 0, away: 0 };
  for (const f of fills) filledBySide[f.side as Seat] += num(f.count);
  L.push(`neutral fills: ${fills.length} (home ${filledBySide.home} ticks, away ${filledBySide.away} ticks)`);
  for (const f of fills.slice(0, 15)) L.push(`  ${clock(wallOf(f))} ${String(f.side)} ticks ${num(f.from)}-${num(f.to)} (${num(f.count)}): ${String(f.reason)}; silent ${Math.round(num(f.silentMs))} ms (limit ${num(f.fillAfterMs)}), peer was at ${num(f.peerContig)}`);
  if (fills.length > 15) L.push(`  … ${fills.length - 15} more fills`);
  // cross-check each fill against the client's own focus/visibility at that moment
  for (const f of fills) {
    const c = clients.find((x) => x.side === f.side);
    const at = wallOf(f);
    if (!c || at === undefined) continue;
    const near = c.beats.reduce<Entry | null>((m, b) => (m === null || Math.abs((wallOf(b) ?? 0) - at) < Math.abs((wallOf(m) ?? 0) - at) ? b : m), null);
    if (near && Math.abs((wallOf(near) ?? 0) - at) <= 2000) {
      anomalies.push(
        near.hasFocus === true && near.visibility === 'visible'
          ? `[${c.log.name}] relay neutral-filled ${String(f.side)} ticks ${num(f.from)}-${num(f.to)} at ${clock(at)} although the client was focused+visible (tps ${num(near.tps)}, heartbeat gap ${num(near.intervalMs)} ms): the client stopped sending or the link stalled.`
          : `[${c.log.name}] relay neutral-filled ${String(f.side)} ticks ${num(f.from)}-${num(f.to)} at ${clock(at)}: client had hasFocus=${String(near.hasFocus)} visibility=${String(near.visibility)} (AFK/blurred => neutral by design).`,
      );
    }
  }
  for (const e of by('lobby').slice(0, 20)) L.push(`  ${clock(wallOf(e))} lobby ${String(e.phase)} home ${JSON.stringify(e.home)} away ${JSON.stringify(e.away)} remaining ${Math.round(num(e.remainingMs) / 1000)} s`);
  for (const e of by('lobby_start')) L.push(`  ${clock(wallOf(e))} match started by ${String(e.by)} (ready flags ${JSON.stringify(e.ready)})`);
  const ok = by('hash_ok').length;
  const bad = by('hash_mismatch');
  L.push(`hash checks: ${ok} ok, ${bad.length} mismatch${bad.length ? ` (first at tick ${num(bad[0]!.tick)})` : ''}`);
  if (bad.length) anomalies.push(`relay: ${bad.length} HASH MISMATCH(es) (desync) first at tick ${num(bad[0]!.tick)}.`);
  const catchups = by('catchup');
  if (catchups.length) L.push(`gap catch-ups: ${catchups.length} (largest gap ${Math.max(...catchups.map((c) => num(c.gap)))} ticks)`);
  const quiet = by('frames').filter((f) => num(f.sinceRealMs) > 300);
  if (quiet.length) L.push(`input stream gaps seen by relay: ${quiet.length} summaries with >300 ms since a new tick (worst ${Math.max(...quiet.map((f) => Math.round(num(f.sinceRealMs))))} ms, seats ${[...new Set(quiet.map((f) => String(f.side)))].join('/')})`);
  const bads = by('malformed');
  if (bads.length) L.push(`malformed messages: ${bads.length}`);

  // frames sent but never applied by the relay: compare with the relay's LAST word on each seat's contiguous inputs
  // (an end/leave line is exact; periodic `frames` summaries lag by up to 2 s).
  for (const c of clients) {
    if (!c.side) continue;
    let contig = -1;
    for (const e of rel) {
      if (e.type === 'frames' && e.side === c.side) contig = Math.max(contig, num(e.contig, -1));
      else if (e.type === 'leave' && e.side === c.side) contig = Math.max(contig, num(e.contig, -1));
      else if (e.type === 'end') contig = Math.max(contig, num((e.contig as Record<string, number> | undefined)?.[c.side], -1));
    }
    if (contig >= 0 && c.sentMax - contig > 30) anomalies.push(`[${c.log.name}] client sent inputs through tick ${c.sentMax} but the relay only accepted through ${contig} (${c.sentMax - contig} ticks never applied).`);
  }
  return L;
}

export function summarize(room: string, clients: ClientLog[], relay: Entry[]): string {
  const anomalies: string[] = [];
  const parts = clients.map((c) => ({ log: c, ...clientSection(c, anomalies) }));
  const out: string[] = [`NET LOG SUMMARY room ${room}: ${clients.length} client log(s), ${relay.length} relay event(s)`, ''];
  for (const p of parts) out.push(...p.lines, '');
  out.push(...relaySection(relay, parts, anomalies), '');
  out.push('== anomalies ==');
  out.push(...(anomalies.length ? anomalies.map((a) => `- ${a}`) : ['none detected']));
  return out.join('\n');
}
