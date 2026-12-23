// DEV ONLY: entry for online.html. Validates the room code with the relay's own rule BEFORE any
// socket is opened; a bad code gets a clear message and a link, not a misleading "Disconnected".
import { isValidRoomCode, randomRoomCode, ROOM_CODE_HELP, suggestRoomCode } from '../net/room-code';
import { netlogPath } from '../net/netlog';

const q = new URLSearchParams(location.search);
const raw = q.get('room');
const room = raw?.toUpperCase();

if (room !== undefined && !isValidRoomCode(room)) {
  const suggestion = suggestRoomCode(room);
  const fresh = new URL(location.href);
  fresh.searchParams.set('room', randomRoomCode());
  document.body.innerHTML = '';
  const box = document.createElement('div');
  Object.assign(box.style, { position: 'fixed', inset: '0', display: 'flex', flexDirection: 'column', alignItems: 'center', justifyContent: 'center', gap: '14px', background: '#101418', color: '#fff', font: '600 22px/1.4 system-ui, sans-serif', textAlign: 'center', padding: '24px' });
  const title = document.createElement('div');
  title.textContent = `Invalid room code ${raw}`;
  Object.assign(title.style, { fontSize: '36px', fontWeight: '800' });
  const body = document.createElement('div');
  body.textContent = `Invalid room code ${raw}: ${ROOM_CODE_HELP}. Try ${suggestion}`;
  Object.assign(body.style, { maxWidth: '760px', fontSize: '18px', fontWeight: '500', color: '#c9d1d9' });
  const link = document.createElement('a');
  link.textContent = 'Start a new room';
  link.href = fresh.toString();
  Object.assign(link.style, { color: '#ffd23f', fontSize: '18px' });
  box.append(title, body, link);
  document.body.append(box);
  // Leave a trace for `npm run netlog` (best effort; the dev server middleware only accepts 5-6 [A-Z0-9]).
  const logRoom = room.replace(/[^A-Z0-9]/g, '').padEnd(5, 'X').slice(0, 6);
  void fetch(netlogPath(logRoom, q.get('role') ?? 'auto', Date.now()), {
    method: 'POST',
    body: JSON.stringify({ type: 'room_invalid', w: Date.now(), room: raw, href: location.href, userAgent: navigator.userAgent, suggestion }) + '\n',
  }).catch(() => {});
} else {
  void import('./online-entry');
}
