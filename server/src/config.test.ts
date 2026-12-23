import { describe, expect, it } from 'vitest';
import { DEFAULT_LIMITS, corsHeaders, environmentOf, hashIp, originAllowed, parseLimits } from './config';


describe('limits', () => {
  it('the lobby timeout default is the shared constant the host is told about (3 minutes)', () => {
    expect(DEFAULT_LIMITS.lobbyTimeoutMs).toBe(180_000);
  });

  it('safe defaults, env overrides, clamping and garbage ignored', () => {
    expect(parseLimits({})).toEqual(DEFAULT_LIMITS);
    expect(parseLimits({ MAX_SNAPSHOT_BYTES: '1024' }).maxMessageBytes).toBe(1024);
    expect(DEFAULT_LIMITS.matchCapPerDay).toBe(150);
    expect(DEFAULT_LIMITS.lobbyTimeoutMs).toBe(180_000);
    expect(parseLimits({ MATCH_CAP_PER_DAY: '12', MAX_MSGS_PER_SEC: '30', LOBBY_TIMEOUT_MS: '5000' })).toMatchObject({ matchCapPerDay: 12, maxMsgsPerSec: 30, lobbyTimeoutMs: 5000 });
    expect(parseLimits({ MAX_MESSAGE_BYTES: 'banana', MAX_ROOMS: '' }).maxMessageBytes).toBe(DEFAULT_LIMITS.maxMessageBytes);
    expect(parseLimits({ MAX_MESSAGE_BYTES: '1' }).maxMessageBytes).toBe(256); // clamped: a limit must still fit a hello
    expect(parseLimits({ MATCH_CAP_PER_DAY: '0' }).matchCapPerDay).toBe(0); // 0 = refuse every new match (kill switch)
  });
  it('unknown ENVIRONMENT values are treated as production', () => {
    expect(environmentOf({})).toBe('production');
    expect(environmentOf({ ENVIRONMENT: 'prod' })).toBe('production');
    expect(environmentOf({ ENVIRONMENT: 'staging' })).toBe('staging');
    expect(environmentOf({ ENVIRONMENT: 'development' })).toBe('development');
  });
});

describe('WebSocket Origin rule', () => {
  const host = 'sportsball.example.org';
  it('production and staging: only https://<Host>', () => {
    for (const environment of ['production', 'staging']) {
      const env = { ENVIRONMENT: environment };
      expect(originAllowed(`https://${host}`, host, env)).toBe(true);
      expect(originAllowed(null, host, env)).toBe(false);
      expect(originAllowed('', host, env)).toBe(false);
      expect(originAllowed(`http://${host}`, host, env)).toBe(false);
      expect(originAllowed('https://evil.example', host, env)).toBe(false);
      expect(originAllowed(`https://${host}.evil.example`, host, env)).toBe(false);
      expect(originAllowed('https://other.example.org', host, env)).toBe(false);
      expect(originAllowed('http://localhost:5173', host, env)).toBe(false);
      expect(originAllowed('http://127.0.0.1:4173', host, env)).toBe(false);
    }
  });
  it('an unset ENVIRONMENT behaves as production', () => {
    expect(originAllowed('http://localhost:5173', host, {})).toBe(false);
  });
  it('development also allows localhost origins and a missing Origin (node scripts)', () => {
    const env = { ENVIRONMENT: 'development' };
    expect(originAllowed('http://localhost:5173', 'localhost:8787', env)).toBe(true);
    expect(originAllowed('http://127.0.0.1:4173', '127.0.0.1:8787', env)).toBe(true);
    expect(originAllowed(null, 'localhost:8787', env)).toBe(true);
    expect(originAllowed('https://evil.example', 'localhost:8787', env)).toBe(false);
    expect(originAllowed('http://localhost.evil.example', 'localhost:8787', env)).toBe(false);
  });
  it('ALLOWED_ORIGIN adds exact extra origins (custom domain)', () => {
    const env = { ENVIRONMENT: 'production', ALLOWED_ORIGIN: 'https://play.example.com, https://b.example' };
    expect(originAllowed('https://play.example.com', host, env)).toBe(true);
    expect(originAllowed('https://b.example', host, env)).toBe(true);
    expect(originAllowed('https://play.example.com.evil', host, env)).toBe(false);
  });
  it('plain responses never carry a wildcard CORS header', () => {
    expect(corsHeaders(`https://${host}`, host, { ENVIRONMENT: 'production' })['access-control-allow-origin']).toBe(`https://${host}`);
    expect(corsHeaders('https://evil.example', host, { ENVIRONMENT: 'production' })['access-control-allow-origin']).toBeUndefined();
    expect(corsHeaders(null, host, { ENVIRONMENT: 'production' })['access-control-allow-origin']).toBeUndefined();
    expect(corsHeaders('http://localhost:5173', 'localhost:8787', { ENVIRONMENT: 'development' })['access-control-allow-origin']).toBe('http://localhost:5173');
  });
});

describe('client address hash', () => {
  it('is stable, short and not the address', async () => {
    const a = await hashIp('203.0.113.9');
    expect(a).toBe(await hashIp('203.0.113.9'));
    expect(a).not.toBe(await hashIp('203.0.113.10'));
    expect(a).toMatch(/^[0-9a-f]{16}$/);
    expect(a).not.toContain('203');
  });
});

it('rejects opaque or noncanonical extras and limits developer exceptions to a loopback destination', () => {
  const env = { ALLOWED_ORIGIN: 'null, http://other.test, https://a.test/path, https://ok.test' };
  for (const value of ['null', 'http://other.test', 'https://a.test/path']) expect(originAllowed(value, 'example.test', env)).toBe(false);
  expect(originAllowed('https://ok.test', 'example.test', env)).toBe(true);
  expect(originAllowed(null, 'example.test', { ENVIRONMENT: 'development' })).toBe(false);
  expect(originAllowed('', 'localhost', { ENVIRONMENT: 'development' })).toBe(false);
});
