import { pathToFileURL } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { target } from './release.mjs';

const count = value => Number.isSafeInteger(value) && value >= 0;

export function healthy(body, environment, sha) {
  if (body?.ok !== true || body.environment !== environment ||
      !/^[a-f0-9]{40}$/.test(body.build ?? '') || !count(body.matchesToday) ||
      !count(body.cap) || body.cap === 0 || typeof body.busy !== 'boolean' ||
      ![body.rooms, body.connections].every(n => n === undefined || count(n))) return false;
  // An operational alert is distinct from verifying the version just published.
  return sha === undefined ? !body.busy && body.matchesToday / body.cap < 0.7 : body.build === sha;
}

export async function smoke(env, request = fetch, wait = sleep) {
  const { TARGET, APP_NAME, ZONE_NAME, EXPECTED_SHA } = env;
  const { origin } = target(TARGET, APP_NAME, ZONE_NAME);
  const attempts = EXPECTED_SHA === undefined ? 3 : 12;
  const get = async path => {
    const response = await request(origin + path, { redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (response.status !== 200) throw new Error('Unexpected status');
    return response;
  };
  for (let i = 0; i < attempts; i++) {
    try {
      const health = await (await get('/health')).json();
      if (healthy(health, TARGET, EXPECTED_SHA) && /<html\b/i.test(await (await get('/')).text())) return;
    } catch {
      // Never print network errors, URLs or response bodies to public logs.
    }
    if (i + 1 < attempts) await wait(5000);
  }
  throw new Error('Smoke check failed');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  smoke(process.env).catch(() => {
    console.error('Health, capacity or site check failed. Investigate privately.');
    process.exitCode = 1;
  });
}
