// Player audio settings: master/music/sfx volume and two mutes, remembered in localStorage.
// Pure apart from the injected storage, which may be missing or throw (private mode, blocked storage).

export type AudioSettings = {
  /** 0..1 */
  master: number;
  /** 0..1, applied on top of master. */
  music: number;
  /** 0..1, sound effects and crowd, applied on top of master. */
  sfx: number;
  /** Everything silent (the M key and the Sound button). */
  muted: boolean;
  /** Music only silent. */
  musicMuted: boolean;
};

/** Sound on by default; music sits below the effects. */
export const DEFAULT_AUDIO_SETTINGS: Readonly<AudioSettings> = Object.freeze({
  master: 0.8,
  music: 0.55,
  sfx: 0.9,
  muted: false,
  musicMuted: false,
});

export const AUDIO_SETTINGS_KEY = 'sportsball9000.audio.v1';

export type SettingsStorage = Pick<Storage, 'getItem' | 'setItem'> | null;

const clamp01 = (n: unknown, fallback: number): number =>
  typeof n === 'number' && Number.isFinite(n) ? Math.min(1, Math.max(0, n)) : fallback;

/** Fill missing or bad fields with defaults. */
export function normalizeSettings(raw: unknown): AudioSettings {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const d = DEFAULT_AUDIO_SETTINGS;
  return {
    master: clamp01(o.master, d.master),
    music: clamp01(o.music, d.music),
    sfx: clamp01(o.sfx, d.sfx),
    muted: typeof o.muted === 'boolean' ? o.muted : d.muted,
    musicMuted: typeof o.musicMuted === 'boolean' ? o.musicMuted : d.musicMuted,
  };
}

export function loadSettings(storage: SettingsStorage): AudioSettings {
  try {
    const text = storage?.getItem(AUDIO_SETTINGS_KEY);
    return normalizeSettings(text ? JSON.parse(text) : null);
  } catch {
    return normalizeSettings(null);
  }
}

export function saveSettings(storage: SettingsStorage, settings: AudioSettings): void {
  try {
    storage?.setItem(AUDIO_SETTINGS_KEY, JSON.stringify(settings));
  } catch {
    // Blocked storage: the settings still apply for this page.
  }
}

/** Effective linear gains for the three buses (0 when muted). */
export function busGains(s: AudioSettings): { music: number; sfx: number } {
  if (s.muted) return { music: 0, sfx: 0 };
  return { music: s.musicMuted ? 0 : s.master * s.music, sfx: s.master * s.sfx };
}

/** The page's localStorage, or null when it is missing or blocked. */
export function browserSettingsStorage(win: Window): SettingsStorage {
  try {
    return win.localStorage ?? null;
  } catch {
    return null;
  }
}
