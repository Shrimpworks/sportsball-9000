// Datagram-style links for rollback tests (Worker D). Built on the lead's VirtualNet; adds what
// loopback.ts's links lack: duplication, a one-sided jitter model (latency + U(0, jitter), as in the
// netcode spike), a TCP-like in-order mode with retransmission delay for comparison, and
// per-direction bandwidth counters. Seeded and deterministic; no real time.

import { createRng } from '../game/rng';
import type { VirtualNet } from './loopback';
import type { Transport } from './transport';

export type UdpLinkOptions = {
  /** One-way latency, ms. */
  latencyMs: number;
  /** Extra one-way delay, uniform in [0, jitterMs) (spike model) or in [-jitterMs, jitterMs] when `symmetricJitter`. */
  jitterMs?: number;
  symmetricJitter?: boolean;
  /** Probability a datagram is lost (0..1). */
  lossRate?: number;
  /** Probability a surviving datagram is delivered twice. */
  duplicateRate?: number;
  /**
   * 'datagram' (default): unordered, lossy. 'stream': reliable and in order like a WebSocket; a
   * lost message is retransmitted after `rtoMs` and blocks the ones behind it.
   */
  mode?: 'datagram' | 'stream';
  /** Stream retransmission delay, ms. Default max(2 x latency, 40) (spike: one RTT). */
  rtoMs?: number;
  seed?: number;
};

export type EndStats = {
  sent: number;
  bytesSent: number;
  received: number;
  bytesReceived: number;
  /** Datagrams this end sent that were lost in flight. */
  lost: number;
  /** Extra copies delivered. */
  duplicated: number;
  /** Deliveries that arrived after a later-sent message (datagram mode). */
  reordered: number;
};

export type UdpLink = { a: UdpEnd; b: UdpEnd; drop(): void };

export class UdpEnd implements Transport {
  readonly kind = 'udp-sim';
  peer!: UdpEnd;
  closed = false;
  readonly stats: EndStats = { sent: 0, bytesSent: 0, received: 0, bytesReceived: 0, lost: 0, duplicated: 0, reordered: 0 };
  private onMsg: (m: string) => void = () => {};
  private onCls: () => void = () => {};
  private seq = 0;
  private lastDeliveredSeq = -1;
  private lastArrival = 0;

  constructor(
    private readonly net: VirtualNet,
    private readonly o: Required<Omit<UdpLinkOptions, 'seed'>>,
    private readonly rng: () => number,
  ) {}

  private oneWay(): number {
    const j = this.o.jitterMs;
    const extra = j > 0 ? (this.o.symmetricJitter ? (this.rng() * 2 - 1) * j : this.rng() * j) : 0;
    return Math.max(0, this.o.latencyMs + extra);
  }

  send(message: string): void {
    if (this.closed) return;
    this.stats.sent += 1;
    this.stats.bytesSent += message.length;
    const seq = this.seq++;
    const deliver = (delay: number, dup = false): void => {
      this.net.schedule(delay, () => {
        if (this.peer.closed) return;
        if (dup) this.stats.duplicated += 1;
        this.peer.receive(message, seq, this.stats);
      });
    };
    if (this.o.mode === 'stream') {
      let delay = this.oneWay();
      while (this.rng() < this.o.lossRate) delay += this.o.rtoMs;
      const at = Math.max(this.net.now() + delay, this.lastArrival);
      this.lastArrival = at;
      deliver(at - this.net.now());
      return;
    }
    if (this.rng() < this.o.lossRate) {
      this.stats.lost += 1;
      return;
    }
    deliver(this.oneWay());
    if (this.rng() < this.o.duplicateRate) deliver(this.oneWay(), true);
  }

  private receive(message: string, seq: number, senderStats: EndStats): void {
    this.stats.received += 1;
    this.stats.bytesReceived += message.length;
    if (seq < this.lastDeliveredSeq) senderStats.reordered += 1;
    this.lastDeliveredSeq = Math.max(this.lastDeliveredSeq, seq);
    this.onMsg(message);
  }

  onMessage(cb: (m: string) => void): void {
    this.onMsg = cb;
  }
  onClose(cb: () => void): void {
    this.onCls = cb;
  }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const peer = this.peer;
    this.net.schedule(this.o.latencyMs, () => {
      if (!peer.closed) {
        peer.closed = true;
        peer.onCls();
      }
    });
  }
  /** Sever this end and notify its own owner (a local disconnect). */
  forceClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.onCls();
  }
}

export function createUdpLink(net: VirtualNet, opts: UdpLinkOptions): UdpLink {
  const o: Required<Omit<UdpLinkOptions, 'seed'>> = {
    latencyMs: opts.latencyMs,
    jitterMs: opts.jitterMs ?? 0,
    symmetricJitter: opts.symmetricJitter ?? false,
    lossRate: opts.lossRate ?? 0,
    duplicateRate: opts.duplicateRate ?? 0,
    mode: opts.mode ?? 'datagram',
    rtoMs: opts.rtoMs ?? Math.max(2 * opts.latencyMs, 40),
  };
  const seed = opts.seed ?? 1;
  // Independent random streams per direction so one side's traffic does not shift the other's loss pattern.
  const a = new UdpEnd(net, o, createRng(seed * 2 + 1));
  const b = new UdpEnd(net, o, createRng(seed * 2 + 2));
  a.peer = b;
  b.peer = a;
  return {
    a,
    b,
    drop(): void {
      a.forceClose();
      b.forceClose();
    },
  };
}
