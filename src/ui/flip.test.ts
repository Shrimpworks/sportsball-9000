import { describe, expect, it } from 'vitest';
import { COURT } from '../game/config';
import { flipDir, flipPoint, flipX, goalSide, isFlipped } from './flip';

describe('flip helpers', () => {
  it('flips only the away seat', () => {
    expect(isFlipped('away')).toBe(true);
    expect(isFlipped('home')).toBe(false);
    expect(isFlipped(undefined)).toBe(false);
  });

  it('mirrors x about the court centre and leaves y alone', () => {
    expect(flipX(0, true)).toBe(COURT.width);
    expect(flipX(COURT.width, true)).toBe(0);
    expect(flipX(300, true)).toBe(660);
    expect(flipX(300, false)).toBe(300);
    expect(flipPoint({ x: 100, y: 40 }, true)).toEqual({ x: 860, y: 40 });
    expect(flipPoint({ x: 100, y: 40 }, false)).toEqual({ x: 100, y: 40 });
  });

  it('is its own inverse', () => {
    const p = { x: 123.5, y: 77 };
    expect(flipPoint(flipPoint(p, true), true)).toEqual(p);
    expect(flipX(flipX(250, true), true)).toBe(250);
  });

  it('flips directions by sign only', () => {
    expect(flipDir({ x: 1, y: -2 }, true)).toEqual({ x: -1, y: -2 });
    expect(flipDir({ x: 1, y: -2 }, false)).toEqual({ x: 1, y: -2 });
  });

  it('puts the net a team scored in on the side the player sees', () => {
    expect(goalSide('home', false)).toBe('right');
    expect(goalSide('away', false)).toBe('left');
    // Away player: home scored at sim x=960, which is their left-hand (defended) goal.
    expect(goalSide('home', true)).toBe('left');
    expect(goalSide('away', true)).toBe('right');
  });
});
