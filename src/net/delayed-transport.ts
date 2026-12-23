// Latency/jitter/loss shim around any Transport (lead): condition a REAL connection (e.g. a
// WebSocket to the local relay) for sweeps without OS-level tools. Seeded; applies the delay on
// both directions (so peer-to-relay RTT = 2 x oneWayMs). Messages can reorder under jitter.

import { createRng } from '../game/rng';
import { parseMessage } from './protocol';
import type { Transport } from './transport';

export type Conditions = { oneWayMs: number; jitterMs?: number; lossRate?: number; seed?: number };

export class DelayedTransport implements Transport {
  readonly kind: string;
  private rng: () => number;
  private onMsg: (m: string) => void = () => {};
  private closed = false;
  private firstSend = true;
  private waitingForHello: string[] | null = null;

  constructor(private inner: Transport, private c: Conditions, private schedule: (fn: () => void, ms: number) => void = (fn, ms) => void setTimeout(fn, ms)) {
    this.kind = `delayed-${inner.kind}`;
    this.rng = createRng(c.seed ?? 1);
    inner.onMessage((m) => this.deliver(m, (x) => this.onMsg(x)));
  }

  private deliver(m: string, fn: (m: string) => void): void {
    if (this.c.lossRate && this.rng() < this.c.lossRate) return;
    const jitter = this.c.jitterMs ? (this.rng() * 2 - 1) * this.c.jitterMs : 0;
    this.schedule(() => {
      if (!this.closed) fn(m);
    }, Math.max(0, this.c.oneWayMs + jitter));
  }

  send(m: string): void {
    if (this.closed) return;
    if (this.firstSend) {
      this.firstSend = false;
      // Simulate a reliable opening handshake at the configured one-way delay.
      // Later packets keep their normal jitter/loss, but cannot precede hello.
      if (parseMessage(m)?.t === 'hello') {
        this.waitingForHello = [];
        this.schedule(() => {
          if (this.closed) return;
          this.inner.send(m);
          const pending = this.waitingForHello;
          this.waitingForHello = null;
          for (const packet of pending ?? []) if (!this.closed) this.inner.send(packet);
        }, this.c.oneWayMs);
        return;
      }
    }
    this.deliver(m, (x) => {
      if (this.waitingForHello) this.waitingForHello.push(x);
      else this.inner.send(x);
    });
  }
  onMessage(cb: (m: string) => void): void { this.onMsg = cb; }
  onClose(cb: () => void): void { this.inner.onClose(cb); }
  close(): void {
    this.closed = true;
    this.waitingForHello = null;
    this.inner.close();
  }
}
