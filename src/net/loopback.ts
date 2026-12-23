// Deterministic in-memory network for tests (lead): a virtual clock plus links with latency,
// jitter, loss and optional reordering. No real time, no sockets, seeded randomness only.

import { createRng } from '../game/rng';
import type { Transport } from './transport';

export class VirtualNet {
  private t = 0;
  private seq = 0;
  private events: { at: number; seq: number; fn: () => void }[] = [];
  readonly now = (): number => this.t;

  schedule(delayMs: number, fn: () => void): void {
    this.events.push({ at: this.t + Math.max(0, delayMs), seq: this.seq++, fn });
  }

  /** Run every event due at or before `to` in (time, insertion) order, then set the clock. */
  advanceTo(to: number): void {
    for (;;) {
      let best = -1;
      for (let i = 0; i < this.events.length; i++) {
        const e = this.events[i]!;
        if (e.at <= to && (best < 0 || e.at < this.events[best]!.at || (e.at === this.events[best]!.at && e.seq < this.events[best]!.seq))) best = i;
      }
      if (best < 0) break;
      const [e] = this.events.splice(best, 1);
      this.t = Math.max(this.t, e!.at);
      e!.fn();
    }
    this.t = Math.max(this.t, to);
  }
}

export type LinkOptions = {
  latencyMs: number;
  jitterMs?: number;
  lossRate?: number;
  /** Keep messages in order even with jitter (TCP-like). Default false (worst case). */
  ordered?: boolean;
  seed?: number;
};

export type Link = { a: Transport; b: Transport; /** Sever both directions (both sides see onClose). */ drop(): void };

class End implements Transport {
  readonly kind = 'loopback';
  peer!: End;
  closed = false;
  private onMsg: (m: string) => void = () => {};
  private onCls: () => void = () => {};
  private lastArrival = 0;
  /** Messages and bytes sent, for harness statistics. */
  sent = 0;
  bytes = 0;

  constructor(private net: VirtualNet, private opts: LinkOptions, private rng: () => number) {}

  send(m: string): void {
    if (this.closed) return;
    this.sent++;
    this.bytes += m.length;
    if (this.opts.lossRate && this.rng() < this.opts.lossRate) return;
    const jitter = this.opts.jitterMs ? (this.rng() * 2 - 1) * this.opts.jitterMs : 0;
    let delay = Math.max(0, this.opts.latencyMs + jitter);
    if (this.opts.ordered) {
      const at = Math.max(this.net.now() + delay, this.lastArrival);
      this.lastArrival = at;
      delay = at - this.net.now();
    }
    this.net.schedule(delay, () => {
      if (!this.peer.closed) this.peer.onMsg(m);
    });
  }
  onMessage(cb: (m: string) => void): void { this.onMsg = cb; }
  onClose(cb: () => void): void { this.onCls = cb; }
  close(): void {
    if (this.closed) return;
    this.closed = true;
    const peer = this.peer;
    this.net.schedule(this.opts.latencyMs, () => {
      if (!peer.closed) { peer.closed = true; peer.onCls(); }
    });
  }
  /** Used by Link.drop(): close this end and notify its own owner. */
  forceClose(): void {
    if (this.closed) return;
    this.closed = true;
    this.onCls();
  }
}

export function createLink(net: VirtualNet, opts: LinkOptions): Link {
  const rng = createRng(opts.seed ?? 1);
  const a = new End(net, opts, rng);
  const b = new End(net, opts, rng);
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
