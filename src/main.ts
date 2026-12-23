// App entry: gate unsupported devices, otherwise mount one session (views, input and the fixed-step
// driver) into #app. The session (and Phaser with it) is imported only after the device check, so a phone
// or tablet only ever loads the small "not playable on this device" page.
import './ui/styles.css';
import { GAME_NAME } from './game/config';
import { gateForWindow, mountDeviceGate } from './ui/device-gate';
import { installAudioCore } from './audio/core';

document.title = GAME_NAME;
const host = document.querySelector<HTMLElement>('#app');
if (!host) throw new Error('Missing #app host element');

const gate = gateForWindow(window);
let teardown: () => void;
if (gate) {
  teardown = mountDeviceGate(host, gate).destroy;
} else {
  // Before the big session chunk loads: the page's audio core (src/audio/core.ts) starts the menu music as soon as the
  // browser allows it (at once if autoplay is allowed, else on the first click or key press, with a hint until then).
  installAudioCore(window);
  const { mountSession } = await import('./session');
  teardown = mountSession(host);
}

// DEV MODE (docs/dev-mode.md): the staging-only settings menu. `__DEV_MODE__` is the literal `false` in production
// builds, so this import, its chunk and its strings are not in them (checked by src/dev-mode/bundle.test.ts).
if (__DEV_MODE__) {
  void import('./dev-mode/index').then((m) =>
    m.installDevMode(window, { openAudioDebug: () => void import('./audio/debug').then((d) => d.openAudioDebug(window)) }),
  );
}

// Dev only: tear down listeners, frames and views before a hot reload remounts.
if (import.meta.hot) {
  import.meta.hot.dispose(() => teardown());
}
