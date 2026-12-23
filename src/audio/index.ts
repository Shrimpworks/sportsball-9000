// Page-level audio wiring: one engine + director per page, shared by solo and Play Online.
//
//   ?audio=off     silent (no AudioContext); the default under automation (navigator.webdriver) so e2e stays stable
//   ?audio=on      force sound on, also under automation (the audio e2e smoke uses this)
//   ?audio=debug   dev builds only: sound on plus a panel listing every cue and the music loops
//
// The first pointerdown/keydown unlocks audio (browser autoplay policy). M toggles mute anywhere outside a text
// field. Clicking a game button plays the UI click (data-sound="ready" buttons play the ready-up cue instead).

import { AudioDirector, type AudioView, type CueId } from './director';
import { ShotReader } from './reactions';
import { AudioEngine } from './engine';
import { browserSettingsStorage } from './settings';
import { installAudioCore, type AudioMode } from './core';

export { audioModeFor, type AudioMode } from './core';

export const MUTE_KEY = 'KeyM';

export type AudioSystem = {
  readonly mode: AudioMode;
  readonly engine: AudioEngine;
  /** Push what is on screen (solo session each frame; online app each worker tick). */
  update(view: AudioView): void;
  /** Forget the current match (switching between solo and online). */
  reset(): void;
  /** Play a cue directly (UI and the debug page). */
  cue(id: CueId): void;
  /** Debug page: stop the game from driving music and crowd while auditioning. */
  hold(on: boolean, previewMatchLoop?: boolean): void;
  destroy(): void;
};

/** A key event M should not toggle mute for (typing, shortcuts, held key). */
export function isMuteKey(e: Pick<KeyboardEvent, 'code' | 'repeat' | 'ctrlKey' | 'metaKey' | 'altKey' | 'target'>): boolean {
  if (e.code !== MUTE_KEY || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return false;
  const t = e.target as { tagName?: string; isContentEditable?: boolean } | null;
  const tag = t?.tagName?.toLowerCase();
  return !(tag === 'input' || tag === 'textarea' || tag === 'select' || t?.isContentEditable);
}

export function createAudioSystem(win: Window, mode?: AudioMode): AudioSystem {
  const doc = win.document;
  // The page's audio core (main chunk) owns the context, gestures, the hint and the menu music. main.ts installs it
  // before the session chunk loads; installing again returns the same core (also across dev hot reloads).
  const core = installAudioCore(win, mode === undefined ? undefined : { mode });
  const resolved = mode ?? core.mode;
  const engine = new AudioEngine({
    ...(resolved !== 'off' ? { core } : {}),
    storage: browserSettingsStorage(win),
    fetchBytes: (id) => core.bytes(id),
    timers: {
      setInterval: (fn, ms) => win.setInterval(fn, ms),
      clearInterval: (id) => win.clearInterval(id),
    },
  });
  const reader = new ShotReader(core);
  const director = new AudioDirector(engine, (id, tick) => core.motif(id, tick));
  // Readable state for e2e and support: off | locked | running.
  const showStatus = (): void => {
    doc.documentElement.dataset.audio = engine.status;
    doc.documentElement.dataset.audioSamples = String(engine.loadedSamples.length);
  };
  showStatus();
  const unsubscribe = engine.subscribe(showStatus);

  // Adopt the core's context now (running already if the browser allowed audio; else the core waits for a gesture).
  engine.unlock();

  const onKey = (e: KeyboardEvent): void => {
    if (!isMuteKey(e)) return;
    engine.toggleMute();
  };
  win.addEventListener('keydown', onKey);

  const onClick = (e: MouseEvent): void => {
    const el = (e.target as Element | null)?.closest?.('button, [role="button"], input[type="radio"], input[type="checkbox"]');
    if (!el || (el as HTMLButtonElement).disabled) return;
    engine.cue(el.getAttribute('data-sound') === 'ready' ? 'ready' : 'click');
  };
  doc.addEventListener('click', onClick, true);

  const onVisibility = (): void => engine.visibility(doc.hidden);
  doc.addEventListener('visibilitychange', onVisibility);

  let destroyed = false;
  let held = false;
  const system: AudioSystem = {
    mode: resolved,
    engine,
    update: (view) => {
      if (destroyed || held) return;
      director.update(view);
      if (view.discontinuity || !core.announcing) return reader.reset();
      reader.update(view);
    },
    reset: () => {
      reader.reset();
      director.reset();
    },
    cue: (id) => engine.cue(id),
    hold: (on, previewMatchLoop) => {
      if (!on || previewMatchLoop !== undefined) core.previewMatchLoop(on && !!previewMatchLoop);
      held = on;
      if (on) core.stopReaction();
      else system.reset();
    },
    destroy: () => {
      if (destroyed) return;
      destroyed = true;
      unsubscribe();
      win.removeEventListener('keydown', onKey);
      doc.removeEventListener('click', onClick, true);
      doc.removeEventListener('visibilitychange', onVisibility);
      engine.destroy();
    },
  };

  // The debug panel and its handle exist only in DEV MODE builds (`npm run dev`, staging); __DEV_MODE__ is the literal
  // `false` in production, so neither the import nor the panel ships (docs/dev-mode.md).
  if (__DEV_MODE__) (win as unknown as { __sportsball9000Audio?: AudioSystem }).__sportsball9000Audio = system;
  if (__DEV_MODE__ && resolved === 'debug') {
    void import('./debug').then((m) => {
      if (!destroyed) m.mountAudioDebug(doc.body, system);
    });
  }
  // Dev-only handle for scripted checks.
  if (import.meta.env.DEV) (win as unknown as { __audio?: AudioSystem }).__audio = system;
  return system;
}

export type { AudioView, CueId } from './director';
