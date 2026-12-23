import { describe, expect, it } from 'vitest';
import { memoryStorage } from './fake-audio';
import { AUDIO_SETTINGS_KEY, busGains, DEFAULT_AUDIO_SETTINGS, loadSettings, normalizeSettings, saveSettings } from './settings';

describe('audio settings', () => {
  it('defaults: sound on, music quieter than effects', () => {
    const s = loadSettings(null);
    expect(s).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(s.muted).toBe(false);
    expect(s.music).toBeLessThan(s.sfx);
  });

  it('round-trips through storage', () => {
    const st = memoryStorage();
    saveSettings(st, { master: 0.5, music: 0.2, sfx: 1, muted: true, musicMuted: true });
    expect(JSON.parse(st.data.get(AUDIO_SETTINGS_KEY)!)).toMatchObject({ muted: true });
    expect(loadSettings(st)).toEqual({ master: 0.5, music: 0.2, sfx: 1, muted: true, musicMuted: true });
  });

  it('survives corrupt, partial, out-of-range and blocked storage', () => {
    expect(loadSettings(memoryStorage({ [AUDIO_SETTINGS_KEY]: '{not json' }))).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(normalizeSettings({ master: 7, music: -1, sfx: 'x', muted: 'yes' })).toEqual({ ...DEFAULT_AUDIO_SETTINGS, master: 1, music: 0 });
    const blocked = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => {
        throw new Error('SecurityError');
      },
    };
    expect(loadSettings(blocked)).toEqual(DEFAULT_AUDIO_SETTINGS);
    expect(() => saveSettings(blocked, DEFAULT_AUDIO_SETTINGS)).not.toThrow();
  });

  it('bus gains: master scales both, mute silences both, music mute only music', () => {
    const base = { master: 0.5, music: 0.4, sfx: 0.8, muted: false, musicMuted: false };
    expect(busGains(base)).toEqual({ music: 0.2, sfx: 0.4 });
    expect(busGains({ ...base, muted: true })).toEqual({ music: 0, sfx: 0 });
    expect(busGains({ ...base, musicMuted: true })).toEqual({ music: 0, sfx: 0.4 });
  });
});
