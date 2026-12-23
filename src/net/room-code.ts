// Room code rule shared by the dev page and the relay (worker + Durable Object), so they cannot drift:
// 5 or 6 characters from an alphabet without the look-alikes 0, 1, I and O.

export const ROOM_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const ROOM_CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5,6}$/;
/** The same rule as a regex source fragment, for route patterns. */
export const ROOM_CODE_PART = '[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{5,6}';

/** A room nobody starts a match in is closed after this long (the relay's LOBBY_TIMEOUT_MS default; the host is told). */
export const LOBBY_TIMEOUT_MS = 180_000;

export const isValidRoomCode = (code: string): boolean => ROOM_CODE_RE.test(code);

export const randomRoomCode = (rand: () => number = Math.random, length = 5): string =>
  Array.from({ length }, () => ROOM_ALPHABET[Math.floor(rand() * ROOM_ALPHABET.length)]).join('');

/** A valid code close to what the user typed: invalid characters dropped, padded with random ones. */
export const suggestRoomCode = (raw: string, rand: () => number = Math.random): string => {
  const kept = [...raw.toUpperCase()].filter((c) => ROOM_ALPHABET.includes(c)).slice(0, 6).join('');
  return kept.length >= 5 ? kept : kept + randomRoomCode(rand, 5 - kept.length);
};

export const ROOM_CODE_HELP = 'use 5-6 letters/digits, no 0, 1, I or O';

export const ROOM_CODE_ERROR = 'Room codes have 5 or 6 letters or digits, and never use 0, O, 1 or I.';

/** The specific thing wrong with what was typed (each says what to fix). */
export const ROOM_CODE_ERRORS = {
  /** 0, O, 1 and I are left out of every code so they cannot be mixed up. */
  lookalike: 'Room codes never use 0, O, 1 or I. Check those characters with your friend.',
  chars: 'Room codes use only letters and digits.',
  short: 'Room codes have 5 or 6 characters.',
  long: 'Room codes have 5 or 6 characters. Check for an extra one.',
} as const;

export type JoinInput = {
  /** Normalised code: uppercase, whitespace/dashes/underscores removed (never silently drops 0/1/I/O). */
  code: string;
  valid: boolean;
  /** Player-facing message when there is something wrong to show (never for an empty field). */
  error: string | null;
  /**
   * Only too short so far (every character is allowed): the player is probably still typing, so the form shows the
   * message after Enter or leaving the field, not on every key.
   */
  incomplete: boolean;
};

/**
 * What the player typed or pasted into the Join field: a bare code, a full invite link (?join=CODE or ?room=CODE),
 * or the lobby's "Room K7QXM" label copied whole. Case, spaces, dashes and underscores do not matter.
 */
export function parseJoinInput(raw: string): JoinInput {
  let text = raw.trim();
  const link = /[?&](?:join|room)=([^&#\s]+)/i.exec(text);
  if (link) {
    try {
      text = decodeURIComponent(link[1]!);
    } catch {
      text = link[1]!;
    }
  }
  text = text.replace(/^room[\s:#]*/i, ''); // safe: no code contains O, so none starts with ROOM
  const code = text.toUpperCase().replace(/[\s\-_]+/g, '');
  if (code === '') return { code, valid: false, error: null, incomplete: false };
  if (isValidRoomCode(code)) return { code, valid: true, error: null, incomplete: false };
  const bad = [...code].filter((c) => !ROOM_ALPHABET.includes(c));
  if (bad.some((c) => '01IO'.includes(c))) return { code, valid: false, error: ROOM_CODE_ERRORS.lookalike, incomplete: false };
  if (bad.length > 0) return { code, valid: false, error: ROOM_CODE_ERRORS.chars, incomplete: false };
  if (code.length > 6) return { code, valid: false, error: ROOM_CODE_ERRORS.long, incomplete: false };
  return { code, valid: false, error: ROOM_CODE_ERRORS.short, incomplete: true };
}

/** Invite link for a room: <origin>/?join=CODE opens the Join screen with the code filled and joins. */
export const inviteLink = (origin: string, code: string): string => `${origin.replace(/\/+$/, '')}/?join=${code}`;

/** A seat credential is independent of the short, shareable invite code. */
export function seatToken(stored: string | null): string {
  if (stored && /^[A-Za-z0-9_-]{8,128}$/.test(stored)) return stored;
  return Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('');
}
