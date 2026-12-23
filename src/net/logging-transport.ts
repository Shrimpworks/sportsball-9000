// DEV-ONLY: Transport decorator that records what crosses the wire into a NetLog without changing
// it. High-rate `in` frames are aggregated (counters + gap detection); every other message type is
// logged as one line with its small payload fields (snapshots/conf are summarised, not copied).

import type { NetLog } from './netlog';
import type { Transport } from './transport';

export type WireCounters = {
  sentMsgs: number;
  recvMsgs: number;
  /** Highest own input tick sent, and the highest peer tick received. */
  sentMaxTick: number;
  recvMaxTick: number;
  /** Last cumulative `ack` we sent (peer ticks held contiguously). */
  lastAckSent: number;
  /** Peer frames that arrived after a hole (tick gaps) and total frames received. */
  recvGaps: number;
  recvFrames: number;
};

type Parsed = { t?: string; [k: string]: unknown };

const parse = (raw: string): Parsed | null => {
  try {
    const v = JSON.parse(raw) as unknown;
    return v && typeof v === 'object' ? (v as Parsed) : null;
  } catch {
    return null;
  }
};

const frameTicks = (m: Parsed): number[] => (Array.isArray(m.frames) ? (m.frames as [number, number][]).map((f) => f[0]) : []);

/** Fields worth keeping per message type (everything else is dropped from the log line). */
const summarise = (m: Parsed): Record<string, unknown> => {
  switch (m.t) {
    case 'snapshot':
      return { msgTick: m.tick, bytes: typeof m.state === 'string' ? m.state.length : 0 };
    case 'conf':
      return { from: m.from, count: Array.isArray(m.ticks) ? m.ticks.length : 0 };
    case 'start':
      return { params: m.params, resume: m.resume, side: m.side };
    default: {
      // `tick`/`n`/`p`/`w`/`type` are reserved log fields: carry the message's own as msgTick.
      const { frames: _frames, token: _token, tick, ...rest } = m;
      return tick === undefined ? rest : { ...rest, msgTick: tick };
    }
  }
};

export class LoggingTransport implements Transport {
  readonly kind: string;
  readonly counters: WireCounters = { sentMsgs: 0, recvMsgs: 0, sentMaxTick: -1, recvMaxTick: -1, lastAckSent: 0, recvGaps: 0, recvFrames: 0 };
  private onMsg: (m: string) => void = () => {};
  private onCls: () => void = () => {};

  constructor(
    private inner: Transport,
    private log: NetLog,
  ) {
    this.kind = `log+${inner.kind}`;
    inner.onMessage((raw) => {
      this.record('in', raw);
      this.onMsg(raw);
    });
    inner.onClose(() => {
      this.log.log('socket_close', {});
      this.onCls();
    });
  }

  send(raw: string): void {
    this.record('out', raw);
    this.inner.send(raw);
  }
  onMessage(cb: (raw: string) => void): void { this.onMsg = cb; }
  onClose(cb: () => void): void { this.onCls = cb; }
  close(): void {
    this.log.log('socket_closing', {});
    this.inner.close();
  }

  private record(dir: 'in' | 'out', raw: string): void {
    const m = parse(raw);
    if (!m || typeof m.t !== 'string') {
      this.log.log('wire_malformed', { dir, len: raw.length });
      return;
    }
    const c = this.counters;
    if (dir === 'out') c.sentMsgs++;
    else c.recvMsgs++;
    if (m.t === 'in') {
      const ticks = frameTicks(m);
      if (dir === 'out') {
        for (const t of ticks) if (t > c.sentMaxTick) c.sentMaxTick = t;
        if (typeof m.ack === 'number') c.lastAckSent = m.ack;
      } else if (ticks.length) {
        c.recvFrames += ticks.length;
        const lo = Math.min(...ticks);
        const hi = Math.max(...ticks);
        if (c.recvMaxTick >= 0 && lo > c.recvMaxTick + 1) {
          c.recvGaps++;
          this.log.log('recv_gap', { expectedFrom: c.recvMaxTick + 1, gotFrom: lo, gotTo: hi });
        }
        if (hi > c.recvMaxTick) c.recvMaxTick = hi;
      }
      return;
    }
    if (m.t === 'lobby' || m.t === 'ping' || m.t === 'pong') return; // 1 Hz housekeeping; the page logs lobby CHANGES instead
    this.log.log(dir === 'out' ? 'tx' : 'rx', { msg: m.t, ...summarise(m) });
  }
}
