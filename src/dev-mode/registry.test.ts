import { describe, expect, it } from 'vitest';
import { isDevParams } from '../net/protocol';
import { DEV_SETTINGS, DEV_STORAGE_KEY, devStore, matchBadge, type DevSetting, type DevStorage } from './registry';
import { AI_STYLES } from '../game/ai-style';
import { devAiStyles } from './ai-style';

const mem = (): DevStorage & { data: Map<string, string> } => {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v), removeItem: (k) => void data.delete(k) };
};

// A registry with a usable 'match' setting, to exercise the plumbing before a real one lands.
const TEST_SETTINGS: DevSetting[] = [
  { id: 'netStats', label: 'Net stats overlay', description: '', scope: 'local', type: 'toggle', default: false },
  { id: 'aiStyle', label: 'AI style', description: '', scope: 'match', type: 'select', default: 'standard', options: [{ value: 'standard', label: 'Standard' }, { value: 'attacking', label: 'Attacking' }] },
  { id: 'soon', label: 'Soon', description: '', scope: 'match', type: 'toggle', default: false, unavailable: 'Later.' },
];

describe('DEV MODE registry', () => {
  it('every entry is well formed: unique ids usable as MatchParams.dev keys, defaults among the options', () => {
    const ids = DEV_SETTINGS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const s of DEV_SETTINGS) {
      expect(isDevParams({ [s.id]: 'x' }), s.id).toBe(true);
      if (s.type === 'select') {
        expect(s.options.map((o) => o.value)).toContain(s.default);
        for (const o of s.options) expect(isDevParams({ [s.id]: o.value }), `${s.id}=${o.value}`).toBe(true);
      }
    }
    expect(DEV_SETTINGS.map((s) => s.id)).toEqual(['netStats', 'deviceGateBypass', 'audioDebug', 'aiStyle']);
  });

  it('nothing is on by default, and a not-yet-available entry cannot be turned on (not even by a stored value)', () => {
    expect(devStore(mem()).active()).toEqual([]);
    expect(devStore(mem()).matchParams()).toBeUndefined();
    const s = mem();
    const store = devStore(s, TEST_SETTINGS);
    store.set('soon', true);
    expect(store.get('soon')).toBe(false);
    s.setItem(DEV_STORAGE_KEY, JSON.stringify({ v: 1, values: { soon: true } }));
    expect(devStore(s, TEST_SETTINGS).active()).toEqual([]);
    expect(DEV_SETTINGS.find((x) => x.id === 'audioDebug')?.unavailable).toBeUndefined(); // live with the audio PR
  });

  it('AI style is live: its options are exactly the engine\'s AI_STYLES, and attacking is sent as a match param', () => {
    const entry = DEV_SETTINGS.find((x) => x.id === 'aiStyle')!;
    expect(entry.unavailable).toBeUndefined();
    expect(entry.type === 'select' && entry.options.map((o) => o.value)).toEqual([...AI_STYLES]);
    const store = devStore(mem());
    store.set('aiStyle', 'attacking');
    expect(store.matchParams()).toEqual({ aiStyle: 'attacking' });
    expect(devAiStyles({ localStorage: mem() as unknown as Storage })).toBeNull();
    const ls = mem();
    devStore(ls).set('aiStyle', 'attacking');
    expect(devAiStyles({ localStorage: ls as unknown as Storage })).toEqual({ home: 'attacking', away: 'attacking' });
  });

  it('persists namespaced and versioned; garbage, other versions and wrong types read as defaults; Reset all clears', () => {
    const s = mem();
    const store = devStore(s, TEST_SETTINGS);
    store.set('netStats', true);
    store.set('aiStyle', 'attacking');
    expect(JSON.parse(s.data.get(DEV_STORAGE_KEY)!)).toEqual({ v: 1, values: { netStats: true, aiStyle: 'attacking' } });
    expect(devStore(s, TEST_SETTINGS).get('aiStyle')).toBe('attacking'); // survives a reload
    for (const raw of ['{', JSON.stringify({ v: 2, values: { netStats: true } }), JSON.stringify({ v: 1, values: { netStats: 'yes', aiStyle: 'evil' } })]) {
      s.data.set(DEV_STORAGE_KEY, raw);
      expect(devStore(s, TEST_SETTINGS).active()).toEqual([]);
    }
    store.set('netStats', true);
    store.resetAll();
    expect(s.data.has(DEV_STORAGE_KEY)).toBe(false);
    expect(store.active()).toEqual([]);
  });

  it("'match' scope: only non-default, usable values are sent, as valid protocol dev params", () => {
    const store = devStore(mem(), TEST_SETTINGS);
    store.set('netStats', true); // local: never sent
    expect(store.matchParams()).toBeUndefined();
    store.set('aiStyle', 'attacking');
    expect(store.matchParams()).toEqual({ aiStyle: 'attacking' });
    expect(isDevParams(store.matchParams())).toBe(true);
    store.set('aiStyle', 'standard');
    expect(store.matchParams()).toBeUndefined();
  });

  it('blocked storage still works for the page', () => {
    const throwing: DevStorage = { getItem: () => { throw new Error('blocked'); }, setItem: () => { throw new Error('blocked'); }, removeItem: () => { throw new Error('blocked'); } };
    const store = devStore(throwing, TEST_SETTINGS);
    store.set('netStats', true);
    expect(store.get('netStats')).toBe(true);
    expect(() => store.resetAll()).not.toThrow();
  });

  it('the badge names the room settings with registry labels', () => {
    expect(matchBadge(undefined)).toBeNull();
    expect(matchBadge({})).toBeNull();
    expect(matchBadge({ aiStyle: 'attacking' })).toBe('DEV: AI style: Attacking');
    expect(matchBadge({ mystery: 'on' })).toBe('DEV: mystery: on');
  });
});
