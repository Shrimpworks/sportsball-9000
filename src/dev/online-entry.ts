// DEV ONLY: two-browser rollback prototype page. Not part of the production build.
//   /online.html?room=ABCDE            join/host a room on the local relay (default ws://127.0.0.1:8787)
//   &url=ws://host:8787                relay URL
//   &role=host|guest                   explicit seat (host = home); default: first joiner is home
//   &rtt=150&jitter=20&loss=2          client-side latency shim (peer RTT = 4 x per-hop one-way)
// Chromium is the supported browser for online play; Safari and Firefox are not fully tested for it.
// The first player into a room is home, the second away. No pause online; blur clears input (neutral).
import '../ui/styles.css';
import { mountInput } from '../input';
import { decodeIntent, encodeIntent } from '../net/protocol';
import { ChangeFilter, MatchStats, NetLog, NetLogSink, netlogPath } from '../net/netlog';
import { LoggingTransport } from '../net/logging-transport';
import { seatToken, randomRoomCode, ROOM_CODE_HELP } from '../net/room-code';
import { eventsBetween } from '../game/match';
import type { Intent, MatchEvent, RenderFrame } from '../game/types';
import { MatchSim, matchSimVersion } from '../net/match-sim';
import { DelayedTransport } from '../net/delayed-transport';
import { TICK_MS } from '../net/protocol';
import { RollbackClient } from '../net/rollback-client';
import { WebSocketTransport } from '../net/ws-transport';
import { CONTROL_LEGEND } from '../game/config';
import { screenToSimIntent } from '../online/mirror';
import { mountCourt } from '../ui/court';
import { lobbyModel, mountLobby } from '../ui/lobby';

const q = new URLSearchParams(location.search);
const room = (q.get('room') ?? randomRoomCode()).toUpperCase();
const url = q.get('url') ?? 'ws://127.0.0.1:8787';
const rtt = Number(q.get('rtt') ?? 0);
const jitter = Number(q.get('jitter') ?? 0);
const loss = Number(q.get('loss') ?? 0) / 100;
const roleParam = q.get('role');
const role = roleParam === 'host' || roleParam === 'guest' ? roleParam : undefined;
if (!q.get('room')) history.replaceState(null, '', `?room=${room}`);

// ---- DEV diagnostics log (ring buffer, JSON lines; pulled via window.__netLog and the dev-server endpoint) ----
const startedWall = Date.now();
let tickNow: () => number | null = () => null;
const nlog = new NetLog({ perf: () => performance.now(), wall: () => Date.now(), tick: () => tickNow() });
const mstats = new MatchStats();
const logRole = role ?? 'auto';
nlog.log('page_load', {
  href: location.href,
  room,
  role: role ?? null,
  relay: url,
  shim: { rtt, jitter, loss },
  userAgent: navigator.userAgent,
  simVersion: matchSimVersion(),
  hasFocus: document.hasFocus(),
  visibility: document.visibilityState,
});
const focusState = (): Record<string, unknown> => ({ hasFocus: document.hasFocus(), visibility: document.visibilityState });
window.addEventListener('focus', () => nlog.log('focus', { ev: 'window focus', ...focusState() }));
window.addEventListener('blur', () => nlog.log('focus', { ev: 'window blur', ...focusState() }));
document.addEventListener('visibilitychange', () => nlog.log('focus', { ev: 'visibilitychange', ...focusState() }));
window.addEventListener('error', (e) => nlog.log('error', { message: e.message, source: e.filename, line: e.lineno, col: e.colno, stack: e.error instanceof Error ? e.error.stack : undefined }));
window.addEventListener('unhandledrejection', (e) => nlog.log('error', { message: `unhandledrejection: ${String((e.reason as Error | undefined)?.stack ?? e.reason)}` }));

const host = document.querySelector<HTMLElement>('#app')!;
const court = mountCourt(host);
// Online play has no pause: blur must not clear keys on a spurious focus event (the Orchestrator
// browser panel fires them). Keys are cleared only when the document REALLY lost focus.
const input = mountInput(window, {
  clearOnBlur: false,
  onKey: (k) => {
    if (k.type === 'down' && k.accepted && !k.repeat) mstats.keysPressed++;
    nlog.log('key', { dir: k.type, code: k.code, repeat: k.repeat, accepted: k.accepted, ...(k.reason ? { reason: k.reason } : {}), hasFocus: document.hasFocus() });
  },
});
// Game keys are captured only once the match runs; in the waiting room Enter/Space must reach the Ready button.
input.setPlaying(false);
window.addEventListener('blur', () =>
  setTimeout(() => {
    if (!document.hasFocus()) {
      input.clear();
      nlog.log('focus', { ev: 'input cleared (really blurred)', ...focusState() });
    }
  }, 150),
);
const takeFocus = (): void => {
  window.focus();
  document.body.tabIndex = -1;
  document.body.focus({ preventScroll: true });
};
window.addEventListener('pointerdown', takeFocus);
takeFocus();

// "Click to focus" banner while the page cannot receive keys.
const focusBanner = document.createElement('div');
Object.assign(focusBanner.style, { position: 'fixed', left: '0', right: '0', bottom: '0', padding: '10px', background: '#b3261e', color: '#fff', font: '700 18px system-ui, sans-serif', textAlign: 'center', zIndex: '10', display: 'none', cursor: 'pointer' });
focusBanner.textContent = 'Click the field to give it keyboard focus (keys are ignored until then)';
focusBanner.addEventListener('pointerdown', takeFocus);
document.body.append(focusBanner);

const hud = document.createElement('pre');
Object.assign(hud.style, { position: 'fixed', left: '8px', top: '8px', margin: '0', padding: '6px 8px', background: 'rgba(0,0,0,.65)', color: '#9f9', font: '12px/1.3 monospace', zIndex: '9', pointerEvents: 'none' });
document.body.append(hud);

const ws = new WebSocketTransport(`${url}/ws/${room}`);
const shimmed = rtt || jitter || loss ? new DelayedTransport(ws, { oneWayMs: rtt / 4, jitterMs: jitter, lossRate: loss, seed: Math.floor(Math.random() * 1e6) }) : ws;
const transport = new LoggingTransport(shimmed, nlog); // records wire messages as the client sees them
const t0 = performance.now();
const now = () => performance.now() - t0;
// With an explicit role the token is stable per room+role (kept across reloads and new windows of this
// browser profile), so a reload REJOINS the same seat. Without a role it is per tab.
const tokenStore = role ? localStorage : sessionStorage;
const tokenKey = role ? `arena-token-${room}-${role}` : 'arena-token';
const token = seatToken(tokenStore.getItem(tokenKey));
tokenStore.setItem(tokenKey, token);

// ---- big status overlay (never show an empty court) ----
const overlay = document.createElement('div');
Object.assign(overlay.style, { position: 'fixed', inset: '0', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '14px', background: 'rgba(8,10,12,.82)', color: '#fff', font: '600 22px/1.4 system-ui, sans-serif', textAlign: 'center', zIndex: '8', padding: '24px' });
const overlayTitle = document.createElement('div');
Object.assign(overlayTitle.style, { fontSize: '40px', fontWeight: '800' });
const overlayBody = document.createElement('div');
Object.assign(overlayBody.style, { maxWidth: '760px', fontSize: '18px', fontWeight: '500', color: '#c9d1d9', wordBreak: 'break-all' });
const overlayLink = document.createElement('a');
Object.assign(overlayLink.style, { color: '#ffd23f', fontSize: '18px' });
overlay.append(overlayTitle, overlayBody, overlayLink);
document.body.append(overlay);
const urlFor = (r: string, rl?: string): string => {
  const u = new URL(location.href);
  u.searchParams.set('room', r);
  if (rl) u.searchParams.set('role', rl);
  else u.searchParams.delete('role');
  return u.toString();
};
const newRoom = (): string => randomRoomCode();
let shown = '';
const setOverlay = (title: string, body: string, link?: { text: string; href: string }): void => {
  const key = `${title}|${body}|${link?.href ?? ''}`;
  if (key === shown) return;
  shown = key;
  nlog.log('overlay', { title, body, state: client.state });
  overlay.style.display = title ? 'flex' : 'none';
  overlayTitle.textContent = title;
  overlayBody.textContent = body;
  overlayLink.textContent = link?.text ?? '';
  overlayLink.href = link?.href ?? '#';
  overlayLink.style.display = link ? 'inline' : 'none';
};
const updateOverlay = (): void => {
  const ended = client.state === 'finished' || client.state === 'ended';
  if (client.lastError && !client.rb) {
    setOverlay('Room unavailable', `${client.lastError.message} (${client.lastError.code}) in room ${room}.`, { text: 'Start a new room', href: urlFor(newRoom(), role) });
  } else if (client.closed && !ended) {
    const f = connFail;
    if (!f || f.kind === 'probing') setOverlay('Connection closed…', `Checking why the relay at ${url} closed the connection.`);
    else if (f.kind === 'room') setOverlay('Relay rejected the room code', `The relay answered HTTP ${f.status} for room ${room}: ${ROOM_CODE_HELP}.`, { text: 'Start a new room', href: urlFor(newRoom(), role) });
    else if (f.kind === 'refused') setOverlay('Relay refused the connection', `The relay at ${url} is up (HTTP ${f.status} for /ws/${room}) but did not accept the WebSocket. Try again or use another room.`, { text: 'Reload', href: location.href });
    else if (f.kind === 'lost') setOverlay('Disconnected', `Lost the connection to the relay at ${url} (${f.detail}).`, { text: 'Reload', href: location.href });
    else setOverlay('Disconnected', `Cannot reach the relay at ${url}. Is "wrangler dev" running (cd server && npm run dev)?`, { text: 'Reload', href: location.href });
  } else if (client.state === 'connecting' || client.state === 'lobby') {
    setOverlay('', ''); // the lobby component (src/ui/lobby.ts) shows connecting / waiting / ready-up / countdown
  } else if (ended) {
    const sim = client.sim as MatchSim | null;
    const score = sim ? `${sim.state.score.home}–${sim.state.score.away}` : '';
    const why = client.endInfo?.reason === 'forfeit' ? `Forfeit: ${client.endInfo.winner} wins.` : client.endInfo?.reason === 'abort' ? 'Match aborted (desync).' : 'Full time.';
    setOverlay('Match over', `${why} ${score}`.trim(), { text: 'Play again in a new room', href: urlFor(newRoom(), role) });
  } else {
    setOverlay('', '');
  }
};

const noticeEl = document.createElement('div');
Object.assign(noticeEl.style, { position: 'fixed', left: '50%', top: '14px', transform: 'translateX(-50%)', padding: '10px 18px', background: '#1d6fd1', color: '#fff', font: '700 20px system-ui, sans-serif', borderRadius: '8px', zIndex: '11', display: 'none' });
document.body.append(noticeEl);
const showNotice = (text: string): void => {
  noticeEl.textContent = text;
  noticeEl.style.display = 'block';
  nlog.log('notice', { text });
  setTimeout(() => (noticeEl.style.display = 'none'), 10_000);
};

// ---- instrumentation helpers (used by the client trace hooks) ----
const codeText = (code: number): Record<string, unknown> => {
  const i = decodeIntent(code);
  return { move: [Math.round(i.move.x * 100) / 100, Math.round(i.move.y * 100) / 100], ...(i.sprint ? { sprint: true } : {}), ...(i.action ? { action: i.action } : {}) };
};
const intentChanges = new ChangeFilter<number>();
let lastSwitchTick = -1e9;
const ctlNow = (): number | null => {
  const sim = client.sim as MatchSim | null;
  return sim && client.side ? sim.state.controlledId[client.side] : null;
};
const onTrace = (type: string, data: Record<string, unknown>): void => {
  if (type === 'sample') {
    const code = data.code as number;
    const target = data.target as number;
    mstats.sampled(code);
    if (data.action === 'switch' || data.action === 'pass') lastSwitchTick = target;
    const focused = document.hasFocus();
    if (intentChanges.changed('code', code) || data.action) nlog.log('input', { target, code, ...codeText(code), held: input.heldKeys(), hasFocus: focused, delay: client.rb?.delay });
    if (!focused && code !== 0) nlog.log('anomaly', { kind: 'input_while_unfocused', target, code });
  } else if (type === 'remote') {
    mstats.remoteFrames++;
    if (data.used !== null && data.used !== undefined && data.used !== data.code) {
      mstats.remoteMispredicts++;
      nlog.log('remote_miss', { side: data.side, atTick: data.tick, predicted: data.used, actual: data.code, simTick: client.tick });
    }
  } else if (type === 'rollback') {
    nlog.log('rollback', data);
  }
};
let sunk = false;
const endOfMatch = (why: string): void => {
  if (sunk) return;
  sunk = true;
  const rb = client.rb;
  nlog.log('match_summary', { why, side: client.side, score: (client.sim as MatchSim | null)?.state.score ?? null, end: client.endInfo, ...mstats.summary(rb?.stats), stalls: client.stats.stalledSlots, throttles: client.stats.throttledSlots, wire: transport.counters });
  persist();
  sink.flush(true);
  setTimeout(pullRelay, 1500); // the relay logs its own end events just after ours
};

const client = new RollbackClient({
  transport,
  now,
  room,
  token,
  simVersion: matchSimVersion(),
  createSim: (p) => new MatchSim(p),
  sample: (): Intent => {
    const sim = client.sim as MatchSim | null;
    const me = sim && client.side ? sim.state.athletes.find((x) => x.id === sim.state.controlledId[client.side!]) : undefined;
    if (me) input.noteControlled(me.id, me.stamina); // exhaustion or a control change ends a latched sprint
    return screenToSimIntent(client.side, input.sample());
  }, // away seat: mirrored court => mirrored keys (src/online/mirror.ts)
  ...(role ? { role } : {}),
  trace: (type, data) => onTrace(type, data),
  onEvent: (e) => {
    nlog.log('client_event', { ...e, side: client.side, ctl: ctlNow() });
    if (e.type === 'lobby') {
      const l = e.lobby;
      const key = `${l.phase}|${l.seats.home.present}${l.seats.home.ready}|${l.seats.away.present}${l.seats.away.ready}`;
      if (key !== lastLobbyKey) {
        lastLobbyKey = key;
        nlog.log('lobby', { phase: l.phase, seats: l.seats, remainingMs: l.remainingMs, startsInMs: l.startsInMs ?? null, n: l.n });
      }
    }
    if (e.type === 'start') {
      input.setPlaying(true); // start capturing game keys (also clears anything pressed in the waiting room)
      // A reload (or both players leaving) can make the relay start a NEW match in the same room: say so.
      const key = `arena-seed-${room}-${logRole}`;
      const prev = tokenStore.getItem(key);
      const seed = String(e.params.seed);
      if (e.resume) showNotice('Reconnected: match resumed');
      else if (prev !== null && prev !== seed) showNotice('Match restarted (both players reconnected)');
      tokenStore.setItem(key, seed);
    } else if (e.type === 'end') tokenStore.removeItem(`arena-seed-${room}-${logRole}`);
    if (e.type === 'end') endOfMatch(`end:${e.reason}`);
  },
});
tickNow = () => (client.rb ? client.tick : null);

// ---- waiting room: the reusable lobby component (keys R / Enter / Space and the button live there) ----
const lobbyView = mountLobby(host, {
  onReady: (next) => {
    const l = client.lobby;
    if (client.state !== 'lobby' || !l || l.phase !== 'readyup') return;
    nlog.log('ready_press', { next, phase: l.phase, remainingMs: Math.round(client.lobbyRemainingMs() ?? 0), side: client.side });
    client.setReady(next);
  },
});
const renderLobby = (): void => {
  const other = role === 'host' ? 'guest' : role === 'guest' ? 'host' : undefined;
  const failed = !!client.lastError || client.closed;
  // Errors, disconnects and the match-over screen use the status overlay; the lobby hides then.
  const l = client.lobby;
  const lobby = l && client.side ? { ...l, seats: { ...l.seats, [client.side]: { ...l.seats[client.side], ready: client.isReady } } } : l; // optimistic own flag
  lobbyView.setModel(lobbyModel({ state: failed ? 'ended' : client.state, side: client.side, room, link: urlFor(room, other), lobby, lobbyAt: client.lobbyAt, now: now() }));
};
let lastLobbyKey = '';
// ---- log delivery: batched POSTs to the Vite dev middleware (/tmp/arena-net-logs/<room>-<role>-<start>.jsonl) ----
let sinkFailures = 0;
const sinkPath = netlogPath(room, logRole, startedWall);
const sink = new NetLogSink(nlog, (body, { keepalive }) => {
  if (sinkFailures >= 5) return true; // dev endpoint absent (e.g. a static build): stop retrying
  if (keepalive && typeof navigator.sendBeacon === 'function') return navigator.sendBeacon(sinkPath, body);
  return fetch(sinkPath, { method: 'POST', body, keepalive }).then((r) => {
    if (!r.ok) sinkFailures++;
    else sinkFailures = 0;
    if (sinkFailures === 5) nlog.log('sink_disabled', { status: r.status });
    return r.ok;
  }, () => {
    sinkFailures++;
    return false;
  });
});
const httpBase = url.replace(/^ws/, 'http');
// Why did the socket close? Browsers hide the HTTP status of a failed upgrade, so probe the same path with a
// plain GET: the worker answers 404 for a room code it rejects, the Durable Object 426 for a valid one.
type ConnFail = { kind: 'probing' } | { kind: 'room' | 'refused'; status: number } | { kind: 'unreachable' } | { kind: 'lost'; detail: string };
let connFail: ConnFail | null = null;
const probeClosed = async (): Promise<void> => {
  connFail = { kind: 'probing' };
  if (client.side !== null) {
    connFail = { kind: 'lost', detail: `after joining as ${client.side}, state ${client.state}` };
  } else {
    try {
      const r = await fetch(`${httpBase}/ws/${room}`, { signal: AbortSignal.timeout(3000) });
      connFail = r.status === 404 ? { kind: 'room', status: r.status } : { kind: 'refused', status: r.status };
    } catch {
      connFail = { kind: 'unreachable' };
    }
  }
  nlog.log('connect_fail', { ...connFail, relay: url, room, role: role ?? null, helloRetries: transport.counters.sentMsgs });
};
/** Fetch the relay's own event log (dev relay only) and upload it next to the client logs. */
const pullRelay = async (): Promise<string> => {
  try {
    const r = await fetch(`${httpBase}/debug/${room}/log`);
    if (!r.ok) return '';
    const text = await r.text();
    if (text && sinkFailures < 5) await fetch(netlogPath(room, 'relay', startedWall, true), { method: 'POST', body: text, keepalive: true });
    return text;
  } catch {
    return '';
  }
};
const persist = (): void => {
  try {
    localStorage.setItem(`arena-netlog-${room}-${logRole}`, nlog.lines().slice(-1_500_000));
  } catch {
    /* storage full or unavailable */
  }
};
const download = (): void => {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([nlog.lines()], { type: 'text/plain' }));
  a.download = `arena-netlog-${room}-${logRole}-${startedWall}.jsonl`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
};
let unloaded = false;
const onUnload = (): void => {
  nlog.log('unload', { state: client.state });
  if (!unloaded) {
    unloaded = true;
    if (!sunk) endOfMatch('unload');
  }
  persist();
  sink.flush(true);
};
window.addEventListener('pagehide', onUnload);
window.addEventListener('beforeunload', onUnload);
const logBtn = document.createElement('button');
logBtn.textContent = 'Download log';
Object.assign(logBtn.style, { position: 'fixed', right: '8px', top: '8px', zIndex: '9', font: '12px system-ui, sans-serif', padding: '4px 8px', cursor: 'pointer' });
logBtn.addEventListener('click', download);
document.body.append(logBtn);
(window as unknown as { __netLog?: unknown }).__netLog = {
  get: () => nlog.get(),
  lines: () => nlog.lines(),
  clear: () => nlog.clear(),
  download,
  flush: () => sink.flush(true),
  pullRelay,
  path: sinkPath,
};

// Presentation cues only for ticks the relay has made final (never from guessed ticks).
let lastShownTick = 0;
const cues: string[] = [];
const cueText = (e: MatchEvent): string | null =>
  e.type === 'goal' ? `GOAL ${e.team} ${e.score ? `${e.score.home}-${e.score.away}` : ''} (tick ${e.tick})` : e.type === 'fullTime' ? `FULL TIME (tick ${e.tick})` : null;
// The sim is stepped from a WEB WORKER timer, not requestAnimationFrame: a hidden, occluded or
// unpainted window pauses rAF (and throttles main-thread timers), which would stop this client,
// get its seat neutral-filled as AFK and leave the AI "playing for you". Worker timers keep running.
let acc = 0;
let last = performance.now();
let run: { kind: string; startTick: number; slots: number; startedAt: number } | null = null;
let lastState: string = client.state;
let lastCtl: number | null = null;
let hb = { at: performance.now(), frames: 0, ticks: 0, focusedBeats: 0, beats: 0 };
let lastFlush = performance.now();
let lastRelayPull = performance.now();
let rafFrames = 0;
const trackRun = (kind: string): void => {
  const k = kind === 'stalled' || kind === 'throttled' ? kind : null;
  if (run && run.kind !== k) {
    nlog.log(run.kind === 'stalled' ? 'stall' : 'throttle', { startTick: run.startTick, slots: run.slots, ms: Math.round(performance.now() - run.startedAt) });
    run = null;
  }
  if (k) {
    if (!run) run = { kind: k, startTick: client.tick, slots: 0, startedAt: performance.now() };
    run.slots++;
  }
};
const heartbeat = (t: number): void => {
  const rb = client.rb;
  const sim = client.sim as MatchSim | null;
  const intent = input.peek();
  const code = encodeIntent(intent);
  const focused = document.hasFocus();
  const held = input.heldKeys();
  const c = transport.counters;
  nlog.log('heartbeat', {
    state: client.state,
    side: client.side,
    intervalMs: Math.round(t - hb.at),
    rafFps: rafFrames,
    tps: hb.ticks,
    confirmed: rb?.authoritative ?? null,
    confLagTicks: rb ? client.tick - rb.authoritative : null,
    confLagMs: rb ? Math.round((client.tick - rb.authoritative) * TICK_MS) : null,
    localDiff: rb ? Math.round(rb.localDiff * 100) / 100 : null,
    sentMaxTick: c.sentMaxTick,
    ackSent: c.lastAckSent,
    recvMaxTick: c.recvMaxTick,
    recvGaps: c.recvGaps,
    sentMsgs: c.sentMsgs,
    recvMsgs: c.recvMsgs,
    buffers: rb?.debugSizes() ?? null,
    rollbacks: rb?.stats.rollbacks ?? 0,
    stalls: client.stats.stalledSlots,
    throttles: client.stats.throttledSlots,
    score: sim ? [sim.state.score.home, sim.state.score.away] : null,
    ctl: ctlNow(),
    hasFocus: focused,
    visibility: document.visibilityState,
    held,
    moveHeld: held.some((k) => /^(Key[WASD]|Arrow)/.test(k)),
    code,
    shim: { rtt, jitter, loss },
  });
  // Anomaly: a movement key is held (accepted) but the sampled intent is neutral.
  if (held.some((k) => /^(Key[WASD]|Arrow)/.test(k)) && (code & 15) === 0) nlog.log('anomaly', { kind: 'keys_held_intent_neutral', held, code });
  hb = { at: t, frames: 0, ticks: 0, focusedBeats: hb.focusedBeats + (focused ? 1 : 0), beats: hb.beats + 1 };
  rafFrames = 0;
};
const driveTick = (): void => {
  const t = performance.now();
  const dt = Math.min(t - last, 250);
  last = t;
  client.pump();
  acc += dt;
  let n = 0;
  while (acc >= TICK_MS && n < 20) {
    acc -= TICK_MS;
    const before = client.tick;
    const r = client.step();
    if (client.tick > before) hb.ticks++;
    trackRun(r);
    n++;
  }
  if (acc > TICK_MS * 20) acc = 0;
  if (client.state !== lastState) {
    nlog.log('state', { from: lastState, to: client.state, side: client.side, ctl: ctlNow() });
    lastState = client.state;
    if (client.state === 'finished' || client.state === 'ended') endOfMatch(`state:${client.state}`);
  }
  const ctl = ctlNow();
  if (ctl !== lastCtl) {
    if (lastCtl !== null) {
      const tk = client.tick;
      // reason: pickup = the new athlete just collected the ball; kickoff = reset after a goal; manual = switch/pass
      // pressed within 8 ticks; otherwise the stickiness rule (auto-switch).
      const st = (client.sim as MatchSim | null)?.state;
      const reason = !st ? 'auto' : st.ball.carrierId === ctl ? 'pickup' : eventsBetween(st, tk - 3, tk).some((e) => e.type === 'kickoff') ? 'kickoff' : tk - lastSwitchTick <= 8 ? 'manual' : 'auto';
      nlog.log('control', { from: lastCtl, to: ctl, reason, manual: reason === 'manual', confirmed: tk <= (client.rb?.authoritative ?? 0) });
    } else if (ctl !== null) nlog.log('control', { from: null, to: ctl, manual: false, confirmed: false });
    lastCtl = ctl;
  }
  if (t - hb.at >= 1000) heartbeat(t);
  if (t - lastFlush >= 2000) {
    lastFlush = t;
    sink.flush();
  }
  if (client.state === 'playing' && t - lastRelayPull >= 15_000) {
    lastRelayPull = t;
    void pullRelay();
  }
};
const ticker = new Worker(URL.createObjectURL(new Blob(['setInterval(() => postMessage(0), 8);'], { type: 'text/javascript' })));
ticker.onmessage = driveTick;

let corrections = 0;
const loop = (): void => {
  const sim = client.sim as MatchSim | null;
  if (sim) {
    const frame: RenderFrame = {
      alpha: 0,
      prev: { athletes: new Map(sim.state.athletes.map((a) => [a.id, { ...a.position }])), ball: { ...sim.state.ball.position } },
      smoothing: { carriedBall: true, athleteBlendTicks: 6 },
      ...(client.side ? { localSide: client.side } : {}),
    };
    court.render(sim.state, frame);
    const confirmed = client.rb?.authoritative ?? 0;
    if (confirmed > lastShownTick) {
      for (const e of eventsBetween(sim.state, Math.max(lastShownTick, sim.state.tick - 180), confirmed)) {
        const t = cueText(e);
        if (t) cues.push(t);
      }
      lastShownTick = confirmed;
      while (cues.length > 3) cues.shift();
    }
  }
  const rb = client.rb;
  rafFrames++;
  corrections = rb?.stats.rollbacks ?? 0;
  const focused = document.hasFocus();
  focusBanner.style.display = focused ? 'none' : 'block';
  const intent = input.peek();
  const frames = rb ? rb.outFrames() : [];
  const ctl = sim && client.side ? sim.state.controlledId[client.side] : null;
  hud.textContent =
    `room ${room}  seat ${client.side ?? '?'}  state ${client.state}  focus ${focused ? 'YES' : 'NO (click the field)'}\n` +
    `you control athlete #${ctl ?? '-'} (ring)   tick ${client.tick}  score ${sim ? `${sim.state.score.home}-${sim.state.score.away}` : '-'}  clock ${sim ? Math.ceil(sim.state.ticksRemaining / 60) : '-'}\n` +
    `keys [${input.heldKeys().join(' ')}]  intent move(${intent.move.x.toFixed(2)},${intent.move.y.toFixed(2)})${intent.sprint ? ' sprint' : ''}${intent.action ? ' ' + intent.action : ''}  code ${encodeIntent(intent)}\n` +
    `sent frames [${frames.map((f) => `${f[0]}:${f[1]}`).join(' ')}]  relay-confirmed up to tick ${rb?.authoritative ?? 0}\n` +
    `rollbacks ${corrections}  depth<=${rb?.stats.maxDepth ?? 0}  stalls ${client.stats.stalledSlots}  throttled ${client.stats.throttledSlots}\n` +
    `shim rtt ${rtt} jitter ${jitter} loss ${(loss * 100).toFixed(0)}%  end ${client.endInfo?.reason ?? '-'}\n` +
    `confirmed ${client.rb?.authoritative ?? 0}  cues: ${cues.join(' | ') || '-'}\n` +
    `controls: ${CONTROL_LEGEND.map((c) => `${c.keys.join('/')} ${c.label}`).join('  |  ')}\n` +
    `log ${nlog.get().length} lines -> /tmp/arena-net-logs/${room}-${logRole}-${startedWall}.jsonl${sinkFailures >= 5 ? ' (SINK OFF)' : ''}`;
  if (client.closed && !connFail && client.state !== 'finished' && client.state !== 'ended') void probeClosed();
  renderLobby();
  updateOverlay();
  requestAnimationFrame(loop);
};
requestAnimationFrame(loop);

// Dev hooks for scripted browser checks.
(window as unknown as { __net?: unknown }).__net = {
  client,
  info: () => ({ side: client.side, state: client.state, tick: client.tick, hash: client.sim?.hash(), confirmed: client.rb?.confirmed, stats: client.rb?.stats, stalledSlots: client.stats.stalledSlots, end: client.endInfo }),
};
