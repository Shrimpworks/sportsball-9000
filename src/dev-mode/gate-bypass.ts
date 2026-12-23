// DEV MODE: the phone/tablet gate bypass, read synchronously before the gate decides (src/ui/device-gate.ts calls
// this only inside `if (__DEV_MODE__ ...)`, so production builds drop it). Turned on from the DEV panel.
import { devStore } from './registry';

export function devGateBypassed(win: Pick<Window, 'localStorage'>): boolean {
  let storage: Storage | null = null;
  try {
    storage = win.localStorage;
  } catch {
    return false;
  }
  return devStore(storage).get('deviceGateBypass') === true;
}
