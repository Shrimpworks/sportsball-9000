import { describe, expect, it } from 'vitest';
import { isValidRoomCode, ROOM_ALPHABET, ROOM_CODE_PART, randomRoomCode, suggestRoomCode } from './room-code';

describe('room code rule', () => {
  it('accepts 5-6 chars from the alphabet only', () => {
    for (const ok of ['TESTA', 'ABCDE', 'ABC234', 'ZZZZZ9']) expect(isValidRoomCode(ok), ok).toBe(true);
    for (const bad of ['TEST1', 'TEST0', 'TESTI', 'TESTO', 'ABCD', 'ABCDEFG', 'abcde', 'AB DE', '']) expect(isValidRoomCode(bad), bad).toBe(false);
  });
  it('the relay route fragment is the same rule', () => {
    const route = new RegExp(`^/ws/(${ROOM_CODE_PART})$`);
    expect(route.test('/ws/TESTA')).toBe(true);
    expect(route.test('/ws/TEST1')).toBe(false);
    expect(route.test('/ws/TESTI')).toBe(false);
  });
  it('random and suggested codes are always valid', () => {
    for (let i = 0; i < 200; i++) expect(isValidRoomCode(randomRoomCode())).toBe(true);
    expect(ROOM_ALPHABET).toHaveLength(32);
    const s = suggestRoomCode('TEST1');
    expect(isValidRoomCode(s)).toBe(true);
    expect(s.startsWith('TEST')).toBe(true);
    expect(isValidRoomCode(suggestRoomCode('0-1'))).toBe(true);
    expect(suggestRoomCode('abcdefgh')).toBe('ABCDEF');
  });
});

import { inviteLink, parseJoinInput, ROOM_CODE_ERRORS } from './room-code';
describe('join input', () => {
  it('normalises typed codes and extracts codes from pasted invite links', () => {
    expect(parseJoinInput(' ab cd e ')).toEqual({ code: 'ABCDE', valid: true, error: null, incomplete: false });
    expect(parseJoinInput('abc-de2')).toMatchObject({ code: 'ABCDE2', valid: true });
    expect(parseJoinInput('http://localhost:5173/?join=tesTA')).toMatchObject({ code: 'TESTA', valid: true });
    expect(parseJoinInput('https://x.example/online.html?room=ABCDE&role=guest')).toMatchObject({ code: 'ABCDE', valid: true });
    expect(parseJoinInput('')).toEqual({ code: '', valid: false, error: null, incomplete: false });
    expect(parseJoinInput('   ')).toMatchObject({ code: '', error: null });
  });
  it('forgives a pasted lobby label, other link shapes and a broken escape', () => {
    expect(parseJoinInput('Room K7QXM')).toMatchObject({ code: 'K7QXM', valid: true });
    expect(parseJoinInput('ROOM: k7qxm')).toMatchObject({ code: 'K7QXM', valid: true });
    expect(parseJoinInput('roomk7qxm')).toMatchObject({ code: 'K7QXM', valid: true }); // no code contains O, so none starts with ROOM
    expect(parseJoinInput('https://x.example/?ref=a&join=k7qxm#top')).toMatchObject({ code: 'K7QXM', valid: true });
    expect(parseJoinInput('https://x.example/?join=%E0%A4%A')).toMatchObject({ valid: false }); // never throws
    expect(parseJoinInput('\tk7-qx_m\n')).toMatchObject({ code: 'K7QXM', valid: true });
  });
  it('flags invalid codes with the specific problem, without silently altering them', () => {
    expect(parseJoinInput('TEST1')).toEqual({ code: 'TEST1', valid: false, error: ROOM_CODE_ERRORS.lookalike, incomplete: false });
    expect(parseJoinInput('k0qxm')).toMatchObject({ code: 'K0QXM', error: ROOM_CODE_ERRORS.lookalike });
    expect(parseJoinInput('KOQXM')).toMatchObject({ error: ROOM_CODE_ERRORS.lookalike });
    expect(parseJoinInput('K1QXM')).toMatchObject({ error: ROOM_CODE_ERRORS.lookalike });
    expect(parseJoinInput('KIQXM')).toMatchObject({ error: ROOM_CODE_ERRORS.lookalike });
    expect(parseJoinInput('K7Q!M')).toMatchObject({ error: ROOM_CODE_ERRORS.chars });
    expect(parseJoinInput('ABC')).toEqual({ code: 'ABC', valid: false, error: ROOM_CODE_ERRORS.short, incomplete: true });
    expect(parseJoinInput('ABCDEFG')).toMatchObject({ valid: false, error: ROOM_CODE_ERRORS.long, incomplete: false });
    expect(parseJoinInput('ABCDEF')).toMatchObject({ valid: true });
  });
  it('builds invite links', () => {
    expect(inviteLink('https://play.example/', 'ABCDE')).toBe('https://play.example/?join=ABCDE');
  });
});
