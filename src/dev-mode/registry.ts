// DEV MODE settings registry (docs/dev-mode.md). Only reachable from DEV MODE builds (`npm run dev`, staging):
// main.ts imports this folder behind `if (__DEV_MODE__)`, which is the literal `false` in production builds.
//
// Adding a setting is ONE entry in DEV_SETTINGS. Scope rules:
// - 'local': this browser only (overlays, panels, the phone-gate bypass). Never sent anywhere.
// - 'match': changes the simulation, so both players must run it. The online host sends the non-default values in
//   its hello (`MatchParams.dev`); only a staging/dev relay accepts them, and every player in the room sees a badge.
//   Values are short strings (protocol `isDevParams`): ids and values of [A-Za-z0-9_-], at most 8 settings.
import type { DevParams } from '../net/protocol';
import { AI_STYLES } from '../game/ai-style';

export type DevScope = 'local' | 'match';

type Base = {
  /** Stable key (localStorage, and the `MatchParams.dev` key for 'match' scope): lowerCamelCase, <= 32 chars. */
  id: string;
  label: string;
  description: string;
  scope: DevScope;
  /** Shown instead of the control when the setting cannot be used yet (e.g. waiting on another PR). */
  unavailable?: string;
};
export type DevToggle = Base & { type: 'toggle'; default: boolean };
export type DevSelect = Base & { type: 'select'; default: string; options: readonly { value: string; label: string }[] };
/** A button that runs something now (opens a panel). Has no stored value. */
export type DevAction = Base & { type: 'action'; actionLabel: string };
export type DevSetting = DevToggle | DevSelect | DevAction;
export type DevValue = boolean | string;

/** Text and attributes that only exist in DEV MODE builds (the production bundle scan looks for these). */
export const DEV_MODE_TITLE = 'DEV / STAGING ONLY';
export const DEV_MODE_ATTR = 'data-dev-mode';

export const DEV_SETTINGS: readonly DevSetting[] = [
  {
    id: 'netStats',
    label: 'Net stats overlay',
    description: 'During an online match: tick, rollbacks (count, average and max depth), round trip and hash/resync status.',
    scope: 'local',
    type: 'toggle',
    default: false,
  },
  {
    id: 'deviceGateBypass',
    label: 'Skip the phone and tablet gate',
    description: 'Load the game on a touch-only device (the same as ?device=ignore). Takes effect on the next page load.',
    scope: 'local',
    type: 'toggle',
    default: false,
  },
  {
    id: 'audioDebug',
    label: 'Audio debug panel',
    description:
      'Audio diagnostics (context state, unlock and first-sound times, music, last error) with a Test sound button; play every cue and music loop; pick the wall-hit and check variants.',
    scope: 'local',
    type: 'action',
    actionLabel: 'Open',
  },
  {
    // MatchSetup.aiStyle / MatchParams.aiStyle. Solo: the computer opponent (both sides when watching AI vs AI);
    // online: the host's pick, mapped by a staging/dev relay to MatchParams.aiStyle for both sides' AI athletes.
    id: 'aiStyle',
    label: 'AI style',
    description: 'How the AI athletes play. Solo: the computer opponent (both sides in AI vs AI). Online: every AI athlete, set by the host for both players. Applies from the next match.',
    scope: 'match',
    type: 'select',
    default: 'standard',
    options: AI_STYLES.map((value) => ({ value, label: value === 'standard' ? 'Standard' : value === 'attacking' ? 'Attacking' : value })),
  },
];

// ---- persistence: namespaced, versioned ----

export const DEV_STORAGE_KEY = 'sportsball9000.dev.v1';
type Stored = { v: 1; values: Record<string, DevValue> };
export type DevStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

const read = (storage: DevStorage | null): Record<string, DevValue> => {
  try {
    const raw = storage?.getItem(DEV_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw) as Partial<Stored>;
    return parsed && parsed.v === 1 && typeof parsed.values === 'object' && parsed.values !== null ? parsed.values : {};
  } catch {
    return {}; // blocked storage or garbage: defaults
  }
};

/** Is a stored value valid for this setting (right type, a known option)? Anything else reads as the default. */
const valid = (s: DevSetting, v: unknown): v is DevValue =>
  s.type === 'toggle' ? typeof v === 'boolean' : s.type === 'select' ? typeof v === 'string' && s.options.some((o) => o.value === v) : false;

export interface DevStore {
  get(id: string): DevValue | undefined;
  set(id: string, value: DevValue): void;
  resetAll(): void;
  /** Settings changed from their default (and usable): what the panel and the badge list as active. */
  active(): { setting: DevSetting; value: DevValue }[];
  /** The 'match'-scope settings to send (non-default only): absent when nothing is changed. */
  matchParams(): DevParams | undefined;
}

export function devStore(storage: DevStorage | null, settings: readonly DevSetting[] = DEV_SETTINGS): DevStore {
  let values = read(storage);
  const find = (id: string) => settings.find((s) => s.id === id);
  const write = () => {
    try {
      storage?.setItem(DEV_STORAGE_KEY, JSON.stringify({ v: 1, values } satisfies Stored));
    } catch {
      /* storage full or blocked: the change lasts for this page only */
    }
  };
  const get = (id: string): DevValue | undefined => {
    const s = find(id);
    if (!s || s.type === 'action') return undefined;
    // An unavailable setting is always its default: nothing auto-enables before it is real.
    if (s.unavailable) return s.default;
    const v = values[id];
    return valid(s, v) ? v : s.default;
  };
  const store: DevStore = {
    get,
    set(id, value) {
      const s = find(id);
      if (!s || s.type === 'action' || s.unavailable || !valid(s, value)) return;
      values = { ...values, [id]: value };
      write();
    },
    resetAll() {
      values = {};
      try {
        storage?.removeItem(DEV_STORAGE_KEY);
      } catch {
        /* ignore */
      }
    },
    active() {
      return settings.flatMap((s) => {
        if (s.type === 'action' || s.unavailable) return [];
        const v = get(s.id)!;
        return v !== s.default ? [{ setting: s, value: v }] : [];
      });
    },
    matchParams() {
      const entries = store.active().filter((a) => a.setting.scope === 'match').map((a) => [a.setting.id, String(a.value)] as const);
      return entries.length > 0 ? Object.fromEntries(entries) : undefined;
    },
  };
  return store;
}

/** Human text for an active setting ("AI style: Attacking", "Net stats overlay"), for the panel and the badge. */
export function describeValue(setting: DevSetting, value: DevValue): string {
  if (setting.type === 'toggle') return setting.label;
  if (setting.type === 'select') return `${setting.label}: ${setting.options.find((o) => o.value === value)?.label ?? String(value)}`;
  return setting.label;
}

/** Badge text for a room's 'match'-scope settings as the relay started them (every player sees it), or null. */
export function matchBadge(dev: DevParams | undefined, settings: readonly DevSetting[] = DEV_SETTINGS): string | null {
  if (!dev || Object.keys(dev).length === 0) return null;
  const parts = Object.entries(dev).map(([id, v]) => {
    const s = settings.find((x) => x.id === id);
    return s && s.type !== 'action' ? describeValue(s, s.type === 'toggle' ? v === 'true' : v) : `${id}: ${v}`;
  });
  return `DEV: ${parts.join(', ')}`;
}
