import { describe, expect, it } from 'vitest';
import { detectUnsupportedDevice, type DeviceInput } from './device';

type Media = Record<string, boolean>;
const media = (m: Media) => (query: string) => ({ matches: m[query] === true });

/** A desktop-class device: mouse or trackpad, hover. */
const DESKTOP_MEDIA: Media = { '(pointer: fine)': true, '(any-pointer: fine)': true, '(hover: hover)': true, '(any-hover: hover)': true };
/** A touch-only handheld. */
const TOUCH_MEDIA: Media = { '(pointer: coarse)': true, '(any-pointer: coarse)': true, '(hover: none)': true, '(any-hover: none)': true };

const UA = {
  iphoneSafari:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  iphoneChrome:
    'Mozilla/5.0 (iPhone; CPU iPhone OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/124.0.6367.88 Mobile/15E148 Safari/604.1',
  androidPhone:
    'Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Mobile Safari/537.36',
  androidFirefoxPhone: 'Mozilla/5.0 (Android 14; Mobile; rv:125.0) Gecko/125.0 Firefox/125.0',
  androidTablet:
    'Mozilla/5.0 (Linux; Android 13; SM-X700) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  ipadMobile:
    'Mozilla/5.0 (iPad; CPU OS 17_4 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Mobile/15E148 Safari/604.1',
  ipadDesktopMode:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  silk: 'Mozilla/5.0 (Linux; Android 9; KFMAWI) AppleWebKit/537.36 (KHTML, like Gecko) Silk/124.2.1 like Chrome/124.0.0.0 Safari/537.36',
  windowsPhone:
    'Mozilla/5.0 (Windows Phone 10.0; Android 6.0.1; Microsoft; Lumia 950) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/52.0.2743.116 Mobile Safari/537.36 Edge/15.15254',
  operaMini: 'Opera/9.80 (Android; Opera Mini/36.2.2254/119.132; U; en) Presto/2.12.423 Version/12.16',
  windowsChrome:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  windowsEdgeSurface:
    'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36 Edg/124.0.0.0',
  macSafari:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.4 Safari/605.1.15',
  macChrome:
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  chromebook:
    'Mozilla/5.0 (X11; CrOS x86_64 15823.51.0) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
  linuxFirefox: 'Mozilla/5.0 (X11; Linux x86_64; rv:125.0) Gecko/20100101 Firefox/125.0',
} as const;

const input = (over: Partial<DeviceInput> & { userAgent: string }): DeviceInput => ({
  maxTouchPoints: 0,
  matchMedia: media(DESKTOP_MEDIA),
  ...over,
});

describe('detectUnsupportedDevice: phones and tablets are blocked', () => {
  it.each([
    ['iPhone Safari', input({ userAgent: UA.iphoneSafari, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }), 'phone'],
    ['iPhone Chrome (CriOS)', input({ userAgent: UA.iphoneChrome, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }), 'phone'],
    [
      'Android Chrome phone',
      input({ userAgent: UA.androidPhone, userAgentData: { mobile: true }, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }),
      'phone',
    ],
    ['Android Firefox phone (no userAgentData)', input({ userAgent: UA.androidFirefoxPhone, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }), 'phone'],
    ['Windows Phone', input({ userAgent: UA.windowsPhone, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }), 'phone'],
    ['Opera Mini', input({ userAgent: UA.operaMini, matchMedia: media(TOUCH_MEDIA) }), 'phone'],
    ['iPad Safari, mobile mode', input({ userAgent: UA.ipadMobile, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }), 'tablet'],
    [
      'iPad Safari, desktop mode (Macintosh UA + touch + coarse pointer)',
      input({ userAgent: UA.ipadDesktopMode, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }),
      'tablet',
    ],
    [
      'Android tablet (no "Mobile" in the UA, userAgentData.mobile false)',
      input({ userAgent: UA.androidTablet, userAgentData: { mobile: false }, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }),
      'tablet',
    ],
    ['Kindle Silk', input({ userAgent: UA.silk, maxTouchPoints: 5, matchMedia: media(TOUCH_MEDIA) }), 'tablet'],
  ] as const)('%s', (_name, device, reason) => {
    expect(detectUnsupportedDevice(device)).toEqual({ supported: false, reason });
  });

  it('trusts userAgentData.mobile when the UA looks like a desktop (a phone asking for the desktop site)', () => {
    const desktopSite = input({
      userAgent: UA.linuxFirefox,
      userAgentData: { mobile: true },
      maxTouchPoints: 5,
      matchMedia: media(TOUCH_MEDIA),
    });
    expect(detectUnsupportedDevice(desktopSite)).toEqual({ supported: false, reason: 'phone' });
  });

  it('a touch-only device with a desktop UA is blocked as touch-only', () => {
    const kiosk = input({ userAgent: UA.windowsChrome, maxTouchPoints: 10, matchMedia: media(TOUCH_MEDIA) });
    expect(detectUnsupportedDevice(kiosk)).toEqual({ supported: false, reason: 'touch-only' });
  });
});

describe('detectUnsupportedDevice: desktops and laptops are NOT blocked', () => {
  it.each([
    ['Windows Chrome desktop', input({ userAgent: UA.windowsChrome, userAgentData: { mobile: false } })],
    ['Mac Safari', input({ userAgent: UA.macSafari })],
    ['Mac Chrome', input({ userAgent: UA.macChrome, userAgentData: { mobile: false } })],
    ['Linux Firefox', input({ userAgent: UA.linuxFirefox })],
    [
      'Surface touch laptop (touch screen AND a fine pointer)',
      input({
        userAgent: UA.windowsEdgeSurface,
        userAgentData: { mobile: false },
        maxTouchPoints: 10,
        matchMedia: media({ ...DESKTOP_MEDIA, '(any-pointer: coarse)': true }),
      }),
    ],
    [
      'Chromebook with a trackpad and a touch screen',
      input({
        userAgent: UA.chromebook,
        userAgentData: { mobile: false },
        maxTouchPoints: 10,
        matchMedia: media({ ...DESKTOP_MEDIA, '(any-pointer: coarse)': true }),
      }),
    ],
    [
      'Mac whose touch points are 0 even if the pointer query is coarse (external display quirks)',
      input({ userAgent: UA.macSafari, maxTouchPoints: 0, matchMedia: media({ '(pointer: coarse)': true }) }),
    ],
  ] as const)('%s', (_name, device) => {
    expect(detectUnsupportedDevice(device)).toEqual({ supported: true });
  });

  it('tolerates a missing matchMedia and a missing userAgentData', () => {
    expect(detectUnsupportedDevice({ userAgent: UA.windowsChrome, maxTouchPoints: 0 })).toEqual({ supported: true });
    expect(detectUnsupportedDevice({ userAgent: UA.iphoneSafari, maxTouchPoints: 5 })).toEqual({ supported: false, reason: 'phone' });
    expect(detectUnsupportedDevice({ userAgent: '', maxTouchPoints: 0 })).toEqual({ supported: true });
  });

  it('an iPad with a trackpad in desktop mode still counts as a tablet (primary pointer is touch)', () => {
    const ipad = input({
      userAgent: UA.ipadDesktopMode,
      maxTouchPoints: 5,
      matchMedia: media({ '(pointer: coarse)': true, '(any-pointer: coarse)': true, '(any-pointer: fine)': true, '(hover: none)': true }),
    });
    expect(detectUnsupportedDevice(ipad)).toEqual({ supported: false, reason: 'tablet' });
  });
});
