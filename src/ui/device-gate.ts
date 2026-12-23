// The "not playable on this device" page. Shown instead of the game on phones and tablets, before any
// game code (and Phaser) is loaded. Invite links (?join=CODE) show the room code and link so the player can
// open them on a computer. `?device=ignore` is a QA override: documented, never linked.
import { GAME_NAME } from '../game/config';
import { inviteLink, parseJoinInput } from '../net/room-code';
import { detectUnsupportedDevice, type DeviceReason } from './device';
import { devGateBypassed } from '../dev-mode/gate-bypass';

export type GateInvite = { code: string; link: string };
export type Gate = { reason: DeviceReason; invite: GateInvite | null };

/** The slice of `window` the gate reads (so tests can pass a plain object). */
export type GateWindow = {
  navigator: { userAgent: string; maxTouchPoints: number; userAgentData?: { mobile?: boolean } | null };
  matchMedia?: (query: string) => { matches: boolean };
  location: { search: string; origin: string };
  /** DEV MODE builds only: where the DEV panel's "skip the gate" setting lives. */
  localStorage?: Storage;
};

/** `null` when the game should run; a gate description when the device is unsupported. */
export function gateForWindow(win: GateWindow): Gate | null {
  const params = new URLSearchParams(win.location.search);
  if (params.get('device') === 'ignore') return null;
  // DEV MODE (staging/dev builds only; removed from production): the panel's "Skip the phone and tablet gate".
  if (__DEV_MODE__ && win.localStorage && devGateBypassed(win as { localStorage: Storage })) return null;
  const verdict = detectUnsupportedDevice({
    userAgent: win.navigator.userAgent,
    userAgentData: win.navigator.userAgentData ?? null,
    maxTouchPoints: win.navigator.maxTouchPoints ?? 0,
    matchMedia: win.matchMedia ? (q) => win.matchMedia!(q) : undefined,
  });
  if (verdict.supported) return null;
  const join = params.get('join');
  const parsed = join ? parseJoinInput(join) : null;
  const invite = parsed?.valid ? { code: parsed.code, link: inviteLink(win.location.origin, parsed.code) } : null;
  return { reason: verdict.reason, invite };
}

const DEVICE_LINES: Record<DeviceReason, string> = {
  phone: 'Phones do not have the keyboard this game needs.',
  tablet: 'Tablets do not have the keyboard this game needs.',
  'touch-only': 'Touch-only devices are not supported yet.',
};

const COPIED_MS = 1800;

export interface DeviceGateView {
  destroy(): void;
}

type Props = Record<string, string | boolean>;

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  props: Props = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  for (const [key, value] of Object.entries(props)) {
    if (key === 'class') node.className = String(value);
    else node.setAttribute(key, String(value));
  }
  node.append(...children);
  return node;
}

export function mountDeviceGate(host: HTMLElement, gate: Gate): DeviceGateView {
  const children: Node[] = [
    el('h1', { class: 'device-gate-title' }, `${GAME_NAME} is not playable on this device yet`),
    el(
      'p',
      { class: 'device-gate-body' },
      `${GAME_NAME} needs a keyboard and a larger screen. It is not playable on phones or tablets yet. Please open it on a desktop or laptop (Chrome or Edge).`,
    ),
    el('p', { class: 'device-gate-device', 'data-gate': 'device' }, DEVICE_LINES[gate.reason]),
  ];

  let timer: ReturnType<typeof setTimeout> | null = null;
  if (gate.invite) {
    const { code, link } = gate.invite;
    const linkField = el('input', { class: 'device-gate-link', type: 'text', 'aria-label': 'Invite link', 'data-gate': 'link' });
    linkField.value = link;
    linkField.readOnly = true;
    const copy = el('button', { type: 'button', class: 'arena-button', 'data-gate': 'copy' }, 'Copy link');
    const reset = (label: string): void => {
      copy.textContent = label;
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => (copy.textContent = 'Copy link'), COPIED_MS);
    };
    copy.addEventListener('click', () => {
      const write = navigator.clipboard ? navigator.clipboard.writeText(link) : Promise.reject(new Error('no clipboard'));
      write.then(
        () => reset('Copied'),
        () => {
          linkField.focus();
          linkField.select();
          reset('Press and hold the link to copy it');
        },
      );
    });
    children.push(
      el(
        'section',
        { class: 'device-gate-invite', 'data-gate': 'invite', 'aria-label': 'Invite' },
        el('p', { class: 'device-gate-body' }, 'You were invited to a match. On a computer, open this link, or choose Play Online, then Join a room, and type the code:'),
        el('p', { class: 'device-gate-code', 'data-gate': 'code' }, code),
        el('div', { class: 'device-gate-row' }, linkField, copy),
      ),
    );
  }

  const page = el('main', { class: 'device-gate' }, el('div', { class: 'device-gate-card' }, ...children));
  host.append(page);
  return {
    destroy(): void {
      if (timer) clearTimeout(timer);
      page.remove();
    },
  };
}
