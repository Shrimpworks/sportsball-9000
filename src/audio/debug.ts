// DEV ONLY (?audio=debug on `npm run dev`, or DEV menu > Audio debug panel on dev and staging): a panel with a Play button for every cue, the two music loops, the
// intensity layer and the crowd bed, so each sound can be auditioned without playing a match, plus A/B/C pickers for
// the wall hit and the check ("Use in game" is remembered). Loaded with a dynamic import behind
// __DEV_MODE__ (the literal false in production), so production builds do not contain it.

import { bounceIntensity, CUE_IDS, type CueId } from './director';
import { DEFAULT_VARIANTS, RETRO_SOUNDS, VARIANT_IDS, VARIANTS, type VariantCue } from './synth';
import type { AudioSystem } from './index';
import { audioCore } from './core';

const LABELS: Readonly<Record<CueId, string>> = {
  pass: 'Pass',
  shot: 'Shot',
  clearance: 'Keeper clearance',
  receive: 'Receive / trap',
  keeperCatch: 'Keeper catch',
  check: 'Check / tackle (current pick)',
  bounce: 'Ball off the wall (current pick)',
  goalHorn: 'Goal horn',
  cheer: 'Crowd cheer (sample)',
  groan: 'Crowd groan (sample)',
  whistleKickoff: 'Whistle: kickoff',
  whistleFullTime: 'Whistle: full time',
  tick10: 'Last-10-seconds tick',
  staminaLow: 'Stamina exhausted',
  click: 'UI click',
  ready: 'Ready-up / opponent ready',
  countBeep: 'Countdown beep (3, 2)',
  countGo: 'Countdown last beep (1)',
  win: 'Result: win',
  lose: 'Result: lose',
  draw: 'Result: draw',
};

let openPanel: (() => void) | null = null;

/** DEV menu "Audio debug panel": open (or close) the panel for the page's audio system. */
export function openAudioDebug(win: Window): void {
  if (openPanel) {
    openPanel();
    openPanel = null;
    return;
  }
  const system = (win as unknown as { __sportsball9000Audio?: AudioSystem }).__sportsball9000Audio;
  if (!system) {
    console.info('[audio] the game has not mounted its audio yet');
    return;
  }
  openPanel = mountAudioDebug(win.document.body, system);
}

export function mountAudioDebug(host: HTMLElement, audio: AudioSystem): () => void {
  const doc = host.ownerDocument;
  const panel = doc.createElement('aside');
  panel.setAttribute('data-audio-debug', '');
  Object.assign(panel.style, {
    // Left, under the HUD: the DEV Mode button (src/dev-mode) owns the top-right corner.
    position: 'fixed',
    top: 'calc(var(--hud-h, 64px) + 6px)',
    left: '8px',
    zIndex: '65',
    maxHeight: 'calc(100vh - var(--hud-h, 64px) - 14px)',
    overflow: 'auto',
    width: '260px',
    padding: '10px',
    background: 'rgba(10,14,20,0.94)',
    color: '#e8edf5',
    font: '12px/1.4 system-ui, sans-serif',
    border: '1px solid #3a4a63',
    borderRadius: '8px',
  });
  const status = doc.createElement('p');
  // Diagnostics from the audio core (src/audio/core.ts): phase, context state, timings, music, last error.
  const timingLine = doc.createElement('p');
  timingLine.setAttribute('data-audio-timing', '');
  timingLine.style.margin = '0 0 8px';
  timingLine.style.color = '#9aa7b8';
  timingLine.style.wordBreak = 'break-word';
  status.style.margin = '0 0 8px';
  const button = (label: string, fn: () => void): HTMLButtonElement => {
    const b = doc.createElement('button');
    b.type = 'button';
    b.textContent = label;
    Object.assign(b.style, { display: 'block', width: '100%', margin: '2px 0', padding: '4px 6px', textAlign: 'left', cursor: 'pointer' });
    b.addEventListener('click', (e) => {
      e.stopPropagation(); // no extra UI click on top of the auditioned cue
      audio.engine.unlock();
      fn();
    });
    return b;
  };
  const heading = (text: string): HTMLElement => {
    const h = doc.createElement('h3');
    h.textContent = text;
    h.style.margin = '10px 0 4px';
    h.style.fontSize = '13px';
    return h;
  };
  let bed = false;
  let intense = false;

  // A/B/C pickers: play each variant, then "Use in game" (remembered in localStorage).
  const small = (label: string, fn: () => void): HTMLButtonElement => {
    const b = button(label, fn);
    Object.assign(b.style, { display: 'inline-block', width: 'auto', marginRight: '4px' });
    return b;
  };
  const refreshers: (() => void)[] = [];
  const picker = (cue: VariantCue, title: string, levels: [string, number][]): HTMLElement[] => {
    const out: HTMLElement[] = [heading(title)];
    for (const v of VARIANT_IDS) {
      const def = VARIANTS[cue][v];
      const box = doc.createElement('div');
      Object.assign(box.style, { margin: '4px 0 8px', padding: '4px 6px', border: '1px solid #2a3546', borderRadius: '6px' });
      const label = doc.createElement('div');
      const desc = doc.createElement('div');
      desc.textContent = def.description;
      desc.style.color = '#9aa7b8';
      const use = small('Use in game', () => {
        audio.engine.setVariant(cue, v);
        for (const r of refreshers) r();
      });
      const refresh = (): void => {
        const on = audio.engine.variant(cue) === v;
        label.textContent = `${v} · ${def.name}${DEFAULT_VARIANTS[cue] === v ? ' (recommended)' : ''}${on ? '  ✓ in game' : ''}`;
        label.style.fontWeight = on ? '700' : '400';
        use.disabled = on;
      };
      refreshers.push(refresh);
      refresh();
      box.append(label, desc, ...levels.map(([name, i]) => small(name, () => audio.engine.cue(cue, { variant: v, intensity: i }))), use);
      out.push(box);
    }
    return out;
  };
  panel.append(
    Object.assign(doc.createElement('strong'), { textContent: 'Audio debug (dev only)' }),
    status,
    timingLine,
    (() => {
      const b = button('Test sound (two beeps, ignores volume settings)', () => audioCore(doc.defaultView!)?.testSound());
      b.setAttribute('data-audio-test', '');
      return b;
    })(),
    heading('Cues'),
    ...CUE_IDS.map((id) => button(LABELS[id], () => audio.cue(id))),
    ...picker('bounce', 'Ball off the wall: pick one', [
      ['Soft', bounceIntensity(3.5)],
      ['Medium', bounceIntensity(8)],
      ['Hard', bounceIntensity(13)],
    ]),
    ...picker('check', 'Check / tackle: pick one', [['Play', 1]]),
    heading('Retro MMO style (original, audition only)'),
    ...RETRO_SOUNDS.map((r) => {
      const b = button(`${r.name}: ${r.description}`, () => audio.engine.audition(r.recipe));
      b.setAttribute('data-retro', r.id);
      return b;
    }),
    button('Menu loop, retro MIDI style', () => {
      audio.hold(true, false);
      audio.engine.setMusicStyle('retro');
      audio.engine.music('menu', false);
    }),
    button('Match loop, retro MIDI style', () => {
      audio.hold(true, true);
      audio.engine.setMusicStyle('retro');
      audio.engine.music('match', intense);
    }),
    button('Music back to the default style', () => audio.engine.setMusicStyle('default')),
    heading('Music (holds the game off music and crowd)'),
    button('Menu loop', () => {
      audio.hold(true, false);
      audio.engine.music('menu', false);
    }),
    button('Match loop', () => {
      audio.hold(true, true);
      audio.engine.music('match', intense);
    }),
    button('Toggle last-10-s intensity', () => {
      intense = !intense;
      const m = audio.engine.musicState;
      audio.engine.music(m.track, intense);
    }),
    button('Stop music', () => audio.engine.music(null, false)),
    heading('Crowd'),
    button('Toggle crowd bed', () => {
      audio.hold(true);
      bed = !bed;
      audio.engine.crowd(bed ? 0.55 : 0);
    }),
    button('Release music and crowd to the game', () => {
      bed = false;
      audio.engine.crowd(0);
      audio.hold(false);
    }),
  );
  host.append(panel);
  const tick = (): void => {
    const e = audio.engine;
    const s = e.settings;
    const core = audioCore(doc.defaultView!);
    timingLine.textContent = core ? core.summary() : 'audio core not installed';
    status.textContent = `status ${e.status} · voices ${e.activeVoices} · samples ${e.loadedSamples.length}/3 · ${
      s.muted ? 'MUTED (M)' : `master ${Math.round(s.master * 100)}%`
    } · music ${e.musicState.track ?? 'off'}${e.musicState.intense ? '+' : ''}`;
  };
  tick();
  const timer = doc.defaultView!.setInterval(tick, 250);
  return () => {
    doc.defaultView!.clearInterval(timer);
    panel.remove();
  };
}
