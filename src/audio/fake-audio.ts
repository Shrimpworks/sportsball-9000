// Test double for the Web Audio API (not imported by the app). Records node creation and the last value written to
// each AudioParam, enough to unit-test the engine's state machine without a browser.

export class FakeParam {
  value = 0;
  history: number[] = [];
  private set(v: number): this {
    this.value = v;
    this.history.push(v);
    return this;
  }
  setValueAtTime(v: number): this {
    return this.set(v);
  }
  linearRampToValueAtTime(v: number): this {
    return this.set(v);
  }
  exponentialRampToValueAtTime(v: number): this {
    return this.set(v);
  }
  setTargetAtTime(v: number): this {
    return this.set(v);
  }
  cancelScheduledValues(): this {
    return this;
  }
}

const PARAMS = new Set(['gain', 'frequency', 'Q', 'detune', 'pan', 'threshold', 'knee', 'ratio', 'attack', 'release', 'playbackRate']);

export type FakeNode = Record<string, unknown> & { kind: string; outputs: unknown[] };

function node(kind: string, ctx: FakeAudioContext): FakeNode {
  const target: Record<string, unknown> = {
    kind,
    outputs: [] as unknown[],
    connect(n: unknown) {
      (target.outputs as unknown[]).push(n);
      return n;
    },
    disconnect() {},
    start(at?: number) {
      ctx.started.push({ kind, at: at ?? 0 });
    },
    stop() {},
    addEventListener() {},
  };
  return new Proxy(target, {
    get(t, prop: string) {
      if (!(prop in t) && PARAMS.has(prop)) t[prop] = new FakeParam();
      return t[prop];
    },
  }) as FakeNode;
}

export class FakeAudioContext {
  state: 'suspended' | 'running' | 'closed' | 'interrupted' = 'suspended';
  currentTime = 0;
  sampleRate = 48000;
  created: Record<string, number> = {};
  /** Every node made, in order. */
  nodes: FakeNode[] = [];
  started: { kind: string; at: number }[] = [];
  decoded = 0;
  destination: FakeNode;
  /** Set false to keep resume() pending (a browser that refuses without a gesture). */
  resumable = true;
  /** resume() only succeeds from this call on (1 = the first call). Models "suspended until the Nth gesture". */
  resumeAllowedFrom = 1;
  /** The next N resume() calls reject (NotAllowedError). */
  rejectResumes = 0;
  resumeCalls = 0;
  /** Peak level the output analyser reports (0 = silence). */
  outputPeak = 0.1;
  baseLatency = 0.01;
  private listeners: (() => void)[] = [];

  constructor() {
    this.destination = node('destination', this);
  }

  private make(kind: string): FakeNode {
    this.created[kind] = (this.created[kind] ?? 0) + 1;
    const n = node(kind, this);
    this.nodes.push(n);
    return n;
  }

  createGain() {
    return this.make('gain');
  }
  createOscillator() {
    return this.make('oscillator');
  }
  createBiquadFilter() {
    return this.make('biquad');
  }
  createBufferSource() {
    return this.make('bufferSource');
  }
  createDynamicsCompressor() {
    return this.make('compressor');
  }
  createWaveShaper() {
    return this.make('waveShaper');
  }
  createStereoPanner() {
    return this.make('panner');
  }
  createAnalyser() {
    const n = this.make('analyser');
    n.fftSize = 512;
    n.getFloatTimeDomainData = (buf: Float32Array) => buf.fill(this.outputPeak);
    return n;
  }
  /** Change state and fire 'statechange' (e.g. Safari's 'interrupted'). */
  setState(state: string) {
    this.state = state as FakeAudioContext['state'];
    for (const fn of this.listeners) fn();
  }
  createBuffer(channels: number, length: number, sampleRate: number) {
    const data = new Float32Array(length);
    return { numberOfChannels: channels, length, sampleRate, duration: length / sampleRate, getChannelData: () => data };
  }
  decodeAudioData(_bytes: ArrayBuffer) {
    this.decoded += 1;
    return Promise.resolve(this.createBuffer(2, 48000 * 5, 48000));
  }
  resume() {
    this.resumeCalls += 1;
    if (this.rejectResumes > 0) {
      this.rejectResumes -= 1;
      return Promise.reject(Object.assign(new Error('not allowed'), { name: 'NotAllowedError' }));
    }
    if (this.resumable && this.resumeCalls >= this.resumeAllowedFrom && this.state !== 'closed') {
      this.state = 'running';
      for (const fn of this.listeners) fn();
    }
    return Promise.resolve();
  }
  suspend() {
    this.state = 'suspended';
    return Promise.resolve();
  }
  close() {
    this.state = 'closed';
    for (const fn of this.listeners) fn();
    return Promise.resolve();
  }
  addEventListener(_type: string, fn: () => void) {
    this.listeners.push(fn);
  }
  /** Sounds started (sources and oscillators). */
  get sources(): number {
    return this.started.length;
  }
}

/** Manual timers for the music sequencer. */
export function fakeTimers() {
  const fns = new Map<number, () => void>();
  let id = 0;
  return {
    setInterval(fn: () => void) {
      fns.set(++id, fn);
      return id;
    },
    clearInterval(i: number) {
      fns.delete(i);
    },
    run() {
      for (const fn of [...fns.values()]) fn();
    },
    get active() {
      return fns.size;
    },
  };
}

/** In-memory storage. */
export function memoryStorage(initial: Record<string, string> = {}) {
  const data = new Map(Object.entries(initial));
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => void data.set(k, v),
    data,
  };
}
