// DEV-ONLY diagnostics log for the online prototype (not imported by the production entry).
// A bounded in-memory ring of JSON-line entries with performance.now + wall timestamps and the
// sim tick, a batching sink for the dev-server endpoint, and per-match statistics. Pure: time,
// tick and I/O are injected so the module is unit-testable without a DOM.

export type LogEntry = {
  /** Monotonic sequence number (survives ring eviction). */
  n: number;
  /** performance.now() in ms (page-relative, monotonic). */
  p: number;
  /** Wall clock, ms since the epoch. */
  w: number;
  /** Sim tick when logged (null before a match exists). */
  tick: number | null;
  type: string;
  [k: string]: unknown;
};

export type NetLogOptions = {
  perf: () => number;
  wall: () => number;
  tick: () => number | null;
  /** Ring capacity (default 40 000 entries; the oldest are dropped first). */
  capacity?: number;
};

export class NetLog {
  private ring: LogEntry[] = [];
  private seq = 0;
  private sentSeq = 0;
  private readonly cap: number;
  /** Entries evicted from the ring before they could be sent or read. */
  dropped = 0;

  constructor(private o: NetLogOptions) {
    this.cap = o.capacity ?? 40_000;
  }

  log(type: string, data: Record<string, unknown> = {}): void {
    // Reserved keys always win over caller data.
    const entry: LogEntry = { ...data, n: this.seq++, p: Math.round(this.o.perf() * 10) / 10, w: this.o.wall(), tick: this.o.tick(), type };
    this.ring.push(entry);
    if (this.ring.length > this.cap) {
      this.ring.shift();
      this.dropped++;
    }
  }

  get(): LogEntry[] {
    return this.ring.slice();
  }

  /** The whole ring as JSON lines. */
  lines(): string {
    return this.ring.map((e) => JSON.stringify(e)).join('\n') + (this.ring.length ? '\n' : '');
  }

  clear(): void {
    this.ring = [];
    this.sentSeq = this.seq;
  }

  /** Entries not yet handed to a sink, as JSON lines; marks them sent. */
  takeUnsent(): string {
    const fresh = this.ring.filter((e) => e.n >= this.sentSeq);
    this.sentSeq = this.seq;
    return fresh.length ? fresh.map((e) => JSON.stringify(e)).join('\n') + '\n' : '';
  }

  /** Put an unsent batch back (the POST failed) so the next flush retries it. */
  requeueFrom(n: number): void {
    this.sentSeq = Math.min(this.sentSeq, n);
  }

  get unsentFrom(): number {
    return this.sentSeq;
  }
}

/** Batching sink: `flush()` posts whatever is new. Failures requeue (best-effort, dev only). */
export class NetLogSink {
  private inFlight = false;
  constructor(
    private log: NetLog,
    private post: (body: string, opts: { keepalive: boolean }) => Promise<boolean> | boolean,
  ) {}

  /** `final`: unload/match end; uses keepalive and does not wait for a previous request. */
  flush(final = false): void {
    if (this.inFlight && !final) return;
    const from = this.log.unsentFrom;
    const body = this.log.takeUnsent();
    if (!body) return;
    this.inFlight = true;
    const done = (ok: boolean): void => {
      this.inFlight = false;
      if (!ok) this.log.requeueFrom(from);
    };
    try {
      const r = this.post(body, { keepalive: final });
      if (typeof r === 'boolean') done(r);
      else r.then(done, () => done(false));
    } catch {
      done(false);
    }
  }
}

// ---- per-match statistics ----

export type MatchStatsSummary = {
  keysPressed: number;
  ticksSampled: number;
  nonNeutralTicks: number;
  nonNeutralPct: number;
  neutralTicks: number;
  rollbacks: number;
  maxDepth: number;
  stallSlots: number;
  throttleSlots: number;
  remoteMispredicts: number;
  remoteFrames: number;
};

export class MatchStats {
  keysPressed = 0;
  ticksSampled = 0;
  nonNeutralTicks = 0;
  remoteMispredicts = 0;
  remoteFrames = 0;

  sampled(code: number): void {
    this.ticksSampled++;
    if (code !== 0) this.nonNeutralTicks++;
  }

  summary(rb: { rollbacks: number; maxDepth: number; stalls: number; throttled: number } | undefined): MatchStatsSummary {
    return {
      keysPressed: this.keysPressed,
      ticksSampled: this.ticksSampled,
      nonNeutralTicks: this.nonNeutralTicks,
      nonNeutralPct: this.ticksSampled ? Math.round((this.nonNeutralTicks / this.ticksSampled) * 1000) / 10 : 0,
      neutralTicks: this.ticksSampled - this.nonNeutralTicks,
      rollbacks: rb?.rollbacks ?? 0,
      maxDepth: rb?.maxDepth ?? 0,
      stallSlots: rb?.stalls ?? 0,
      throttleSlots: rb?.throttled ?? 0,
      remoteMispredicts: this.remoteMispredicts,
      remoteFrames: this.remoteFrames,
    };
  }
}

/** Logs a value only when it differs from the previous one (per key). */
export class ChangeFilter<T> {
  private last = new Map<string, T>();
  changed(key: string, v: T): boolean {
    if (this.last.has(key) && this.last.get(key) === v) return false;
    this.last.set(key, v);
    return true;
  }
}

/** Dev endpoint path used by the page and the Vite middleware. */
export const netlogPath = (room: string, role: string, start: number, replace = false): string =>
  `/__netlog/${room}/${role}?s=${start}${replace ? '&replace=1' : ''}`;
