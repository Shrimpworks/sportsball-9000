// DEV MODE: the solo session's AI style from the DEV menu (src/session.ts calls this only behind `__DEV_MODE__`, so
// production builds drop it). Online, the same setting travels as the host's dev params instead (relay-core maps it).
import type { AiStyle, Team } from '../game/types';
import { isAiStyle } from '../game/ai-style';
import { devStore } from './registry';

export function devAiStyles(win: Pick<Window, 'localStorage'>): Partial<Record<Team, AiStyle>> | null {
  let storage: Storage | null = null;
  try {
    storage = win.localStorage;
  } catch {
    return null;
  }
  const v = devStore(storage).get('aiStyle');
  return isAiStyle(v) && v !== 'standard' ? { home: v, away: v } : null;
}
