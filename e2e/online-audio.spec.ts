import { chromium, expect, test, type Page } from '@playwright/test';
import type { AudioSystem } from '../src/audio';
import type { OnlineSession } from '../src/online/session';
import { DEV_PORT } from '../playwright.config';

type Trace = {
  cues: string[];
  actions: string[];
  dropped: string[];
  calls: string[];
  rendered: string[];
  speculative: number;
  rollbacks: number;
  lead: number;
};

// Observe the normal audio path in the dev build. Never drive the game through its test handles.
function listen(): void {
  const w = window as unknown as {
    __online: OnlineSession;
    __sportsball9000Audio: AudioSystem;
    __sportsball9000AudioCore: {
      react(id: string, seed: number): boolean;
      voice: GainNode;
    };
    trace: Trace;
  };
  const audio = w.__sportsball9000Audio;
  const core = w.__sportsball9000AudioCore;
  const trace: Trace = w.trace = { cues: [], actions: [], dropped: [], calls: [], rendered: [], speculative: 0, rollbacks: 0, lead: 0 };
  let tick = -1;
  const update = audio.update.bind(audio);
  audio.update = (v) => {
    const rb = w.__online.client?.rb;
    if (v.state && rb) {
      tick = v.state.tick;
      trace.rollbacks = rb.stats.rollbacks;
      trace.lead = Math.max(trace.lead, rb.tick - rb.authoritative);
      if (tick > rb.authoritative) trace.speculative++;
      if (v.scene === 'match') {
        for (const e of v.state.events) {
          if (e.tick === tick && ['shot', 'pass', 'receive', 'check'].includes(e.type))
            trace.actions.push(tick + ':' + (e.clearance ? 'clearance' : e.type));
        }
      }
    }
    update(v);
  };
  function measure(voice: GainNode, key: string): void {
    const meter = voice.context.createAnalyser();
    meter.fftSize = 8192;
    voice.connect(meter);
    const samples = new Float32Array(meter.fftSize);
    const start = performance.now();
    const timer = setInterval(() => {
      meter.getFloatTimeDomainData(samples);
      if (samples.some((v) => Math.abs(v) > 0.0001)) trace.rendered.push(key);
      else if (performance.now() - start < 1200) return;
      clearInterval(timer);
      // Voices are short-lived and the engine owns their disconnection.
    }, 25);
  }
  const engine = audio.engine as unknown as { voices: { gain: GainNode }[] };
  const cue = audio.engine.cue.bind(audio.engine);
  audio.engine.cue = (id, options) => {
    if (tick >= 0 && !['cheer', 'groan', 'staminaLow', 'win', 'lose', 'draw'].includes(id))
      trace.cues.push(tick + ':' + id);
    const previous = engine.voices.at(-1);
    cue(id, options);
    if (options?.confirmed || id === 'whistleFullTime') {
      const voice = engine.voices.at(-1);
      if (!voice || voice === previous) trace.dropped.push(tick + ':' + id);
      else if (id === 'whistleFullTime') measure(voice.gain, tick + ':' + id);
      else if (id === 'shot' && !trace.rendered.some(k => k.endsWith(':shot'))) measure(voice.gain, tick + ':shot');
    }
  };
  const react = core.react.bind(core);
  core.react = (id, seed) => {
    if (!react(id, seed)) return false;
    const key = tick + ':' + id;
    trace.calls.push(key);
    measure(core.voice, key);
    return true;
  };
}

async function enter(p: Page, lag: number): Promise<void> {
  // Keep the real relay connection in Chromium. Routing every input through
  // Playwright makes the test driver a second relay that can fall minutes behind.
  await p.addInitScript((delay) => {
    window.WebSocket = class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        if (!new URL(this.url).pathname.startsWith('/ws/')) return;
        this.addEventListener('message', (event) => {
          if (!event.isTrusted) return; // already delayed and re-dispatched
          event.stopImmediatePropagation();
          setTimeout(() => {
            if (this.readyState === WebSocket.OPEN)
              this.dispatchEvent(new MessageEvent('message', { data: event.data, origin: event.origin }));
          }, delay);
        });
      }
    };
  }, lag);
  await p.goto('http://127.0.0.1:' + DEV_PORT + '/?audio=on');
  await p.getByRole('button', { name: 'Play Online' }).click();
  await expect(p.locator('[data-online="menu"]')).toBeVisible();
}

test('both players hear settled events under rollback', { tag: '@cpu-heavy' }, async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Separate muted Chromium processes');
  test.setTimeout(240_000);
  const launch = () => chromium.launch({ args: ['--mute-audio', '--disable-3d-apis'] });
  const host = await launch();
  try {
    const guest = await launch();
    try {
      const a = await host.newPage();
      const b = await guest.newPage();
      const errors: string[] = [];
      for (const p of [a, b]) p.on('pageerror', (e) => errors.push(e.message));
      await Promise.all([enter(a, 43), enter(b, 58)]);
      await a.getByRole('button', { name: 'Host a room' }).click();
      await expect(a.getByRole('dialog', { name: 'How to play' })).toBeVisible();
      await a.keyboard.press('Escape');
      const code = await a.locator('[data-lobby="code"]').innerText();
      await b.getByRole('button', { name: 'Join a room' }).click();
      await b.locator('[data-online="code"]').fill(code.trim());
      await b.getByRole('button', { name: 'Join', exact: true }).click();
      for (const p of [a, b]) {
        await expect(p.locator('[data-lobby="title"]')).toHaveText('Opponent joined');
        await p.evaluate(listen);
        await p.keyboard.press('KeyR');
      }
      const play = async (p: Page, offset: number) => {
        await p.getByRole('timer').waitFor({ timeout: 20_000 });
        await p.keyboard.down('ArrowRight');
        const keys = ['KeyJ', 'Space', 'KeyJ', 'KeyK', 'KeyJ'];
        for (let i = offset; !(await p.locator('[data-online="result"]').isVisible()); i++) {
          await p.keyboard.press(keys[i % keys.length]!, { delay: 70 });
          await p.waitForTimeout(320);
        }
        // The result DOM can precede the first audio render quantum.
        await p.waitForFunction(() => (window as unknown as { trace: Trace }).trace.rendered
          .some(key => key.endsWith(':whistleFullTime')), undefined, { timeout: 5000 });
        return p.evaluate(() => (window as unknown as { trace: Trace }).trace);
      };
      // Detect a growing transport queue early, even if both sockets stay open.
      const progress = (p: Page) => p.waitForFunction(() =>
        ((window as unknown as { __online: OnlineSession }).__online.client?.rb?.authoritative ?? 0) >= 900,
        undefined, { timeout: 35_000 });
      const [home, away] = await Promise.all([play(a, 0), play(b, 2), progress(a), progress(b)]);
      expect(errors).toEqual([]);
      for (const log of [home, away]) {
        expect(log.rollbacks).toBeGreaterThan(0);
        expect(log.lead).toBeGreaterThan(0);
        expect(log.speculative).toBe(0);
        expect(log.dropped).toEqual([]);
        expect(log.rendered.some(k => k.endsWith(':shot'))).toBe(true);
        expect(log.actions.length).toBeGreaterThan(10);
        expect(log.cues.filter((k) => /:(pass|receive|check|shot|clearance)$/.test(k))).toEqual(log.actions);
        expect(log.cues.filter((k) => k.endsWith(':whistleFullTime'))).toHaveLength(1);
        expect(log.rendered.filter((k) => k.endsWith(':whistleFullTime'))).toHaveLength(1);
        expect(log.rendered.filter((k) => k.endsWith(':halfway'))).toHaveLength(1);
      }
      expect(home.cues).toEqual(away.cues);
      expect(home.calls).toEqual(away.calls);
      expect(new Set(home.calls).size).toBe(home.calls.length);
    } finally {
      await guest.close();
    }
  } finally {
    await host.close();
  }
});
