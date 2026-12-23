// Sound controls (worker C style: DOM built once, patched on change). Two variants:
//   compact  "Sound: On" and "Music: On" toggles (title screen, online lobby)
//   full     the toggles plus Master / Music / Effects sliders (pause menu)
// The M key toggles Sound anywhere (src/audio/index.ts); the controls reflect it through `subscribe`.

import type { AudioSettings } from '../audio/settings';

export interface SoundSettingsPort {
  readonly settings: AudioSettings;
  setSettings(patch: Partial<AudioSettings>): void;
  subscribe(fn: (s: AudioSettings) => void): () => void;
}

export type SoundControlsView = { root: HTMLElement; destroy(): void };

let mountCount = 0;

export function mountSoundControls(doc: Document, port: SoundSettingsPort, variant: 'compact' | 'full'): SoundControlsView {
  mountCount += 1;
  const uid = `sound-${mountCount}`;
  const make = <K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, text?: string): HTMLElementTagNameMap[K] => {
    const n = doc.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, v);
    if (text !== undefined) n.textContent = text;
    return n;
  };

  const toggle = (key: 'muted' | 'musicMuted', name: string): HTMLButtonElement => {
    const b = make('button', {
      type: 'button',
      class: 'arena-button arena-button--link arena-sound-toggle',
      'data-sound-toggle': key === 'muted' ? 'sound' : 'music',
    });
    b.addEventListener('click', () => port.setSettings({ [key]: !port.settings[key] }));
    b.dataset.name = name;
    return b;
  };
  const sound = toggle('muted', 'Sound');
  const music = toggle('musicMuted', 'Music');
  const toggles = make('div', { class: 'arena-sound-toggles' });
  toggles.append(sound, music);

  const sliders: { key: 'master' | 'music' | 'sfx'; input: HTMLInputElement }[] = [];
  const root = make('div', { class: `arena-sound arena-sound--${variant}`, 'data-sound': variant, role: 'group', 'aria-label': 'Sound' });
  if (variant === 'full') {
    const grid = make('div', { class: 'arena-sound-sliders' });
    for (const [key, label] of [
      ['master', 'Master'],
      ['music', 'Music'],
      ['sfx', 'Effects'],
    ] as const) {
      const id = `${uid}-${key}`;
      const input = make('input', { type: 'range', id, min: '0', max: '100', step: '5', 'data-sound-volume': key });
      input.addEventListener('input', () => port.setSettings({ [key]: Number(input.value) / 100 }));
      const lab = make('label', { for: id }, label);
      grid.append(lab, input);
      sliders.push({ key, input });
    }
    root.append(toggles, grid, make('p', { class: 'arena-sound-hint' }, 'Press M to mute or unmute'));
  } else {
    root.append(toggles);
  }

  const render = (s: AudioSettings): void => {
    const set = (b: HTMLButtonElement, off: boolean): void => {
      const text = `${b.dataset.name}: ${off ? 'Off' : 'On'}`;
      if (b.textContent !== text) b.textContent = text;
      b.setAttribute('aria-pressed', String(!off));
    };
    set(sound, s.muted);
    set(music, s.musicMuted);
    for (const { key, input } of sliders) {
      const v = String(Math.round(s[key] * 100));
      if (input.value !== v && doc.activeElement !== input) input.value = v;
      input.disabled = s.muted;
    }
  };
  render(port.settings);
  const unsubscribe = port.subscribe(render);
  return {
    root,
    destroy() {
      unsubscribe();
      root.remove();
    },
  };
}
