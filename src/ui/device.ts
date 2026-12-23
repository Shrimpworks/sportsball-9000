// Handheld gate (pure): is this a phone or tablet the game cannot be played on yet?
//
// The game needs a keyboard and a large screen. A touch laptop or Chromebook has both, so touch
// alone never blocks: a fine pointer (mouse, trackpad) anywhere on the device means it is a computer.
// Detection order: iPad, phone UA tokens, Android/Kindle tablets, userAgentData.mobile, iPadOS in
// desktop mode, then touch-only hardware.

export type DeviceReason = 'phone' | 'tablet' | 'touch-only';
export type DeviceVerdict = { supported: true } | { supported: false; reason: DeviceReason };

export type DeviceInput = {
  userAgent: string;
  /** `navigator.userAgentData` where it exists (Chromium). */
  userAgentData?: { mobile?: boolean } | null;
  maxTouchPoints: number;
  /** `window.matchMedia`; absent in old engines, treated as "no match". */
  matchMedia?: (query: string) => { matches: boolean };
};

const PHONE_UA = /iPhone|iPod|Windows Phone|IEMobile|Opera Mini|Opera Mobi|BlackBerry|BB10|webOS|\bMobile\b/i;
const TABLET_UA = /Tablet|PlayBook|Silk|Kindle|\bKF[A-Z]{3,}\b/i;

export function detectUnsupportedDevice(input: DeviceInput): DeviceVerdict {
  const ua = input.userAgent ?? '';
  const matches = (query: string): boolean => input.matchMedia?.(query).matches === true;
  const blocked = (reason: DeviceReason): DeviceVerdict => ({ supported: false, reason });

  if (/iPad/i.test(ua)) return blocked('tablet');
  if (PHONE_UA.test(ua)) return blocked('phone');
  if (TABLET_UA.test(ua) || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return blocked('tablet');
  // Chromium says so itself (this also catches a phone asking for the desktop site).
  if (input.userAgentData?.mobile === true) return blocked('phone');

  const coarse = matches('(pointer: coarse)');
  // iPadOS in desktop mode reports a Mac. Real Macs have no touch points.
  if (/Macintosh/i.test(ua) && input.maxTouchPoints > 1 && coarse) return blocked('tablet');
  // Touch is the only way in: no mouse or trackpad, nothing hovers.
  if (coarse && !matches('(any-pointer: fine)') && matches('(hover: none)')) return blocked('touch-only');

  return { supported: true };
}
