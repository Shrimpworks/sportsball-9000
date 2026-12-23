// Per-connection abuse guard: oversized messages and message-rate flooding. Pure (injected clock).
//
// Ordinary messages are tiny (under 400 bytes), so anything above `maxMessageBytes` is rejected outright. The ONE
// legitimate large message is the host's `snapshot` after a desync. The guard cannot decide that by itself (the real
// type is only known after parsing, and the relay knows whether a desync is open), so it returns 'large' for a
// snapshot-looking message within the snapshot cap and the Room verifies it (parsed type, home seat, desync open).
// It also allows only one large message per interval per connection.

export type GuardVerdict = 'ok' | 'too-big' | 'rate' | 'large';

export interface GuardOptions {
  maxMessageBytes: number;
  maxSnapshotBytes: number;
  /** Sustained messages per second; the bucket holds two seconds of burst (catch-up after a tab wake-up). */
  maxMsgsPerSec: number;
  /** At most one large message per this many ms (default 5000). */
  largeMessageIntervalMs?: number;
  now(): number;
}

export class ConnectionGuard {
  private tokens: number;
  private last: number;
  private lastLarge = -Infinity;
  private readonly capacity: number;

  constructor(private o: GuardOptions) {
    this.capacity = o.maxMsgsPerSec * 2;
    this.tokens = this.capacity;
    this.last = o.now();
  }

  /** Judge one incoming text message. */
  check(raw: string): GuardVerdict {
    const now = this.o.now();
    let large = false;
    // Avoid allocating for oversized frames and for the normal ASCII fast path.
    if (raw.length > Math.max(this.o.maxSnapshotBytes, this.o.maxMessageBytes)) return 'too-big';
    if (raw.length > this.o.maxMessageBytes && !raw.slice(0, 48).includes('"t":"snapshot"')) return 'too-big';
    const bytes = /[^\x00-\x7f]/.test(raw) ? new TextEncoder().encode(raw).byteLength : raw.length;
    if (bytes > this.o.maxMessageBytes) {
      // Cheap pre-filter only; the Room verifies the parsed type and the relay state before accepting it.
      if (bytes > this.o.maxSnapshotBytes || !raw.slice(0, 48).includes('"t":"snapshot"')) return 'too-big';
      if (now - this.lastLarge < (this.o.largeMessageIntervalMs ?? 5000)) return 'too-big';
      large = true;
    }
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.o.maxMsgsPerSec);
    this.last = now;
    if (this.tokens < 1) return 'rate';
    this.tokens -= 1;
    if (large) this.lastLarge = now;
    return large ? 'large' : 'ok';
  }
}
