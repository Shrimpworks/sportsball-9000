// @vitest-environment jsdom
import { describe, expect, it } from 'vitest';
import { DEFAULT_AUDIO_SETTINGS, normalizeSettings, type AudioSettings } from '../audio/settings';
import { mountSoundControls, type SoundSettingsPort } from './sound-controls';

function port(initial: Partial<AudioSettings> = {}): SoundSettingsPort & { fire(): void } {
  let s = normalizeSettings({ ...DEFAULT_AUDIO_SETTINGS, ...initial });
  const subs = new Set<(s: AudioSettings) => void>();
  return {
    get settings() {
      return s;
    },
    setSettings(patch) {
      s = normalizeSettings({ ...s, ...patch });
      for (const fn of subs) fn(s);
    },
    subscribe(fn) {
      subs.add(fn);
      return () => subs.delete(fn);
    },
    fire() {
      for (const fn of subs) fn(s);
    },
  };
}

describe('sound controls', () => {
  it('compact: Sound and Music toggles reflect and change the settings', () => {
    const p = port();
    const view = mountSoundControls(document, p, 'compact');
    document.body.append(view.root);
    const sound = view.root.querySelector<HTMLButtonElement>('[data-sound-toggle="sound"]')!;
    const music = view.root.querySelector<HTMLButtonElement>('[data-sound-toggle="music"]')!;
    expect(sound.textContent).toBe('Sound: On');
    expect(sound.getAttribute('aria-pressed')).toBe('true');
    sound.click();
    expect(p.settings.muted).toBe(true);
    expect(sound.textContent).toBe('Sound: Off');
    music.click();
    expect(p.settings.musicMuted).toBe(true);
    expect(music.textContent).toBe('Music: Off');
    expect(view.root.querySelector('input[type="range"]')).toBeNull();
    view.destroy();
    expect(view.root.isConnected).toBe(false);
  });

  it('full: sliders set master, music and effects; muted disables them; M changes show up', () => {
    const p = port({ master: 0.5 });
    const view = mountSoundControls(document, p, 'full');
    document.body.append(view.root);
    const slider = (k: string) => view.root.querySelector<HTMLInputElement>(`[data-sound-volume="${k}"]`)!;
    expect(slider('master').value).toBe('50');
    slider('sfx').value = '30';
    slider('sfx').dispatchEvent(new Event('input'));
    expect(p.settings.sfx).toBeCloseTo(0.3);
    p.setSettings({ muted: true }); // e.g. the M key
    expect(slider('master').disabled).toBe(true);
    expect(view.root.querySelector('[data-sound-toggle="sound"]')!.textContent).toBe('Sound: Off');
    expect(view.root.textContent).toContain('Press M');
    view.destroy();
  });
});
