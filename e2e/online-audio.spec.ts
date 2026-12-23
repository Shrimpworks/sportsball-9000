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
  baselines: number[];
  heavyChecks: number[];
  tick: number;
  speculative: number;
  rollbacks: number;
  lead: number;
};

// Observe the normal audio path in the dev build. Never drive the game through its test handles.
async function listen(fixedMatch: boolean): Promise<void> {
  const w = window as unknown as {
    __online: OnlineSession;
    __sportsball9000Audio: AudioSystem;
    __sportsball9000AudioCore: {
      react(id: string, seed: number, tick: number): boolean;
      voice: GainNode;
    };
    trace: Trace;
  };
  const audio = w.__sportsball9000Audio;
  const core = w.__sportsball9000AudioCore;
  // Independently identify eligible impacts before the announcer applies its
  // cooldown. A glancing check at the middle tick would be a false positive.
  const load = (path: string) => import('/src/' + path + '.ts');
  const { BreakReader }: typeof import('../src/audio/breaks') = await load('audio/breaks');
  const breaks = fixedMatch ? new BreakReader() : undefined;
  const trace: Trace = w.trace = {
    cues: [], actions: [], dropped: [], calls: [], rendered: [], baselines: [], heavyChecks: [],
    tick: -1, speculative: 0, rollbacks: 0, lead: 0,
  };
  let tick = -1;
  const update = audio.update.bind(audio);
  audio.update = (v) => {
    const rb = w.__online.client?.rb;
    if (v.state && rb) {
      trace.tick = tick = v.state.tick;
      trace.rollbacks = rb.stats.rollbacks;
      trace.lead = Math.max(trace.lead, rb.tick - rb.authoritative);
      if (tick > rb.presentationTick || tick !== v.confirmedTick) trace.speculative++;
      if (v.discontinuity) {
        trace.baselines.push(tick);
        breaks?.reset();
      } else if (v.scene === 'match') {
        if (breaks?.update(v.state, v.state.events.filter(e => e.tick === tick)) === 'tackle')
          trace.heavyChecks.push(tick);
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
      else if (id === 'whistleFullTime' || (fixedMatch && id === 'check')) measure(voice.gain, tick + ':' + id);
      else if (id === 'shot' && !trace.rendered.some(k => k.endsWith(':shot'))) measure(voice.gain, tick + ':shot');
    }
  };
  const react = core.react.bind(core);
  core.react = (id, seed, callTick) => {
    if (!react(id, seed, callTick)) return false;
    const key = tick + ':' + id;
    trace.calls.push(key);
    measure(core.voice, key);
    return true;
  };
}

type ReconnectWindow = typeof window & { trace: Trace; relay: WebSocket; resumes: number };

async function enter(p: Page, lag: number, fixedMatch = false): Promise<void> {
  // Keep the real relay connection in Chromium. Routing every input through
  // Playwright makes the test driver a second relay that can fall minutes behind.
  await p.addInitScript(({ delay, fixedMatch }) => {
    const w = window as ReconnectWindow;
    w.resumes = 0;
    window.WebSocket = class extends WebSocket {
      constructor(...args: ConstructorParameters<typeof WebSocket>) {
        super(...args);
        if (!new URL(this.url).pathname.startsWith('/ws/')) return;
        w.relay = this;
        this.addEventListener('message', (event) => {
          if (!event.isTrusted) return; // already delayed and re-dispatched
          event.stopImmediatePropagation();
          let data = event.data;
          if (fixedMatch) {
            const message = JSON.parse(data);
            // Pin only the random match setup, including on resume. Both clients
            // still simulate the real relay's inputs and independently confirm them.
            if (message.t === 'start') {
              if (message.resume) w.resumes++;
              message.params.seed = 75;
              message.params.preset = 'grove-vs-dusk';
              data = JSON.stringify(message);
            }
          }
          setTimeout(() => {
            if (this.readyState === WebSocket.OPEN)
              this.dispatchEvent(new MessageEvent('message', { data, origin: event.origin }));
          }, delay);
        });
      }
    };
  }, { delay: lag, fixedMatch });
  await p.goto('http://127.0.0.1:' + DEV_PORT + '/?audio=on');
  await p.getByRole('button', { name: 'Play Online' }).click();
  await expect(p.locator('[data-online="menu"]')).toBeVisible();
}

async function withPlayers(run: (host: Page, guest: Page) => Promise<void>, fixedMatch = false) {
  const launch = () => chromium.launch({ args: ['--mute-audio', '--disable-3d-apis'] });
  const host = await launch();
  try {
    const guest = await launch();
    try {
      const a = await host.newPage();
      const b = await guest.newPage();
      const errors: string[] = [];
      for (const p of [a, b]) p.on('pageerror', (e) => errors.push(e.message));
      await Promise.all([enter(a, 43, fixedMatch), enter(b, 58, fixedMatch)]);
      await a.getByRole('button', { name: 'Host a room' }).click();
      await expect(a.getByRole('dialog', { name: 'How to play' })).toBeVisible();
      await a.keyboard.press('Escape');
      const code = await a.locator('[data-lobby="code"]').innerText();
      await b.getByRole('button', { name: 'Join a room' }).click();
      await b.locator('[data-online="code"]').fill(code.trim());
      await b.getByRole('button', { name: 'Join', exact: true }).click();
      for (const p of [a, b]) {
        await expect(p.locator('[data-lobby="title"]')).toHaveText('Opponent joined');
        await p.evaluate(listen, fixedMatch);
        await p.keyboard.press('KeyR');
      }
      await run(a, b);
      expect(errors).toEqual([]);
    } finally {
      await guest.close();
    }
  } finally {
    await host.close();
  }
}

test('both players hear settled events under rollback', { tag: '@cpu-heavy' }, async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Separate muted Chromium processes');
  test.setTimeout(240_000);
  await withPlayers(async (a, b) => {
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
      expect(log.calls.filter((k) => k.endsWith(':halfway'))).toHaveLength(1);
      expect(log.rendered.filter((k) => k.endsWith(':halfway'))).toHaveLength(1);
    }
    expect(home.cues).toEqual(away.cues);
    expect(home.calls).toEqual(away.calls);
    expect(new Set(home.calls).size).toBe(home.calls.length);
  });
});

test('guest reconnect keeps both announcers on the same tackle cooldown', { tag: '@cpu-heavy' }, async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Separate muted Chromium processes');
  test.setTimeout(120_000);
  await withPlayers(async (host, guest) => {
    // With idle inputs, seed 75 has three heavy checks here. 1029 is before
    // 623 + 900, and would itself suppress the eligible 1704 call if replayed.
    const impacts = [623, 1029, 1704];
    const checks = impacts.map(t => t + ':check');
    const calls = ['623:tackle', '1704:tackle'];
    const players = [host, guest];
    const through = (tick: number) => Promise.all(players.map(p => p.waitForFunction(
      end => (window as ReconnectWindow).trace.tick >= end, tick, { timeout: 60_000 })));
    await through(700);
    for (const p of players) {
      expect(await p.evaluate(() => (window as ReconnectWindow).trace.rendered)).toContain(calls[0]);
    }
    await guest.evaluate(() => (window as ReconnectWindow).relay.close());
    await through(1780);
    const logs = await Promise.all(players.map(p => p.evaluate(() => {
      const { trace, resumes } = window as ReconnectWindow;
      return { ...trace, resumes };
    })));
    console.log('Reconnect audio', JSON.stringify(logs.map(({ baselines, rendered }) => ({
      baselines, rendered: rendered.filter(k => checks.includes(k) || k.endsWith(':tackle')),
    }))));
    expect(logs.map(l => l.resumes)).toEqual([0, 1]);
    expect(logs[1]!.baselines.some(t => t >= 700 && t < 1029)).toBe(true);
    for (const log of logs) {
      expect(log.speculative).toBe(0);
      expect(log.dropped).toEqual([]);
      expect(log.heavyChecks).toEqual(impacts);
      const effects = log.cues.filter(k => k.endsWith(':check'));
      expect(effects).toEqual(log.actions.filter(k => k.endsWith(':check')));
      expect(new Set(effects).size).toBe(effects.length);
      expect(effects.filter(k => checks.includes(k))).toEqual(checks);
      expect(log.rendered.filter(k => checks.includes(k))).toEqual(checks);
      expect(log.cues.filter(k => k.endsWith(':whistleKickoff'))).toHaveLength(1);
      expect(log.calls).toEqual(calls);
      expect(log.rendered.filter(k => k.endsWith(':tackle'))).toEqual(calls);
    }
  }, true);
});

// Exercise the production reader and Web Audio graph with a known confirmation boundary.
// Keep unrelated UI, music and network activity out of this sample measurement.
async function crossing(page: Page, split: boolean) {
  await page.route('**/crossing', route => route.fulfill({ contentType: 'text/html', body: '<button>Enable audio</button>' }));
  await page.goto('http://127.0.0.1:' + DEV_PORT + '/crossing');
  await page.getByRole('button').click();
  return page.evaluate(async (split) => {
    const load = (path: string) => import('/src/' + path + '.ts');
    const { installAudioCore }: typeof import('../src/audio/core') = await load('audio/core');
    const { ShotReader }: typeof import('../src/audio/reactions') = await load('audio/reactions');
    const { ConfirmedAudio }: typeof import('../src/online/confirmed-audio') = await load('online/confirmed-audio');
    const { createMatch }: typeof import('../src/game/match') = await load('game/match');
    const { PRESETS, MATCH_TICKS, TICKS_PER_SECOND }: typeof import('../src/game/config') = await load('game/config');
    const core = installAudioCore(window, { mode: 'on' });
    const ctx = core.context()!;
    await ctx.resume();
    core.setMusic('match', false);
    const until = async (time: number) => {
      while (ctx.currentTime < time) await new Promise(requestAnimationFrame);
    };
    const run = async (cancel: boolean) => {
      const states = [0, 1, 2].map(tick => {
        const s = createMatch(PRESETS[0]!, { seed: 3 });
        s.tick = tick;
        s.ticksRemaining = MATCH_TICKS / 2 + 1 - tick;
        return s;
      });
      states[2]!.events = [{ type: 'shot', tick: 2, team: 'home', athleteId: 1, x: 400, y: 270 }];
      const reader = new ShotReader(core);
      const meters: AnalyserNode[] = [];
      const audio = new ConfirmedAudio(view => {
        if (reader.update(view) !== 'halfway') return;
        const meter = ctx.createAnalyser();
        meter.fftSize = 32768;
        (core as unknown as { voice: GainNode }).voice.connect(meter);
        meters.push(meter);
      });
      const line = { presentationTick: 0, knownThrough: () => 2, savedState: (tick: number) => states[tick] };
      const push = (end: number) => {
        line.presentationTick = end;
        audio.update({ scene: 'match', state: states[2] }, line);
      };
      push(0);
      const start = ctx.currentTime;
      if (split && !cancel) {
        push(1);
        await until(start + 1 / TICKS_PER_SECOND);
      }
      push(2);
      push(2);
      if (cancel) core.motif('goal');
      const elapsed = ctx.currentTime - start;
      // Cover the whole phrase. Count samples above the match probe's threshold
      // in a single window, so overlapping analyser reads never inflate duration.
      const samples = new Float32Array(32768);
      const audibleMs = meters.map(() => 0);
      do {
        await new Promise(requestAnimationFrame);
        meters.forEach((meter, i) => {
          meter.getFloatTimeDomainData(samples);
          const count = samples.reduce((n, v) => n + Number(Math.abs(v) > 0.0001), 0);
          audibleMs[i] = Math.max(audibleMs[i]!, count * 1000 / ctx.sampleRate);
        });
      } while (ctx.currentTime < start + 0.52);
      return { elapsed, audibleMs };
    };
    return { shot: await run(false), goal: await run(true) };
  }, split);
}

test('halfway renders once across a fresh shot but a goal cancels it', async ({ browserName }) => {
  test.skip(browserName !== 'chromium', 'Separate muted Chromium processes');
  const client = async (split: boolean) => {
    const browser = await chromium.launch({ args: ['--mute-audio', '--disable-3d-apis'] });
    try {
      return await crossing(await browser.newPage(), split);
    } finally {
      await browser.close();
    }
  };
  const results = await Promise.all([client(false), client(true)]);
  const evidence = JSON.stringify(results);
  console.log('Halfway sample windows', evidence);
  // In the batch the shot must still interrupt before the second note.
  expect(results[0].shot.audibleMs[0], evidence).toBeLessThan(100);
  for (const { shot, goal } of results) {
    expect(goal.audibleMs, evidence).toEqual([0]);
    expect(shot.audibleMs, evidence).toHaveLength(1);
    // Seed 3 opens with an 86 ms note. A clipped transient is insufficient.
    expect(shot.audibleMs[0], evidence).toBeGreaterThan(40);
  }
});
