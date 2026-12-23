import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export function target(environment, base, zone) {
  if (!['staging', 'production'].includes(environment) ||
      !/^[a-z][a-z0-9]{2,40}$/.test(base ?? '') ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(zone ?? '')) {
    throw new Error('Invalid release configuration');
  }
  const name = environment === 'staging' ? base + '-staging' : base;
  if (name.length + zone.length + 1 > 253) throw new Error('Invalid hostname length');
  return { name, origin: 'https://' + name + '.' + zone };
}

export function publish(env, run = execFileSync) {
  const { TARGET, APP_NAME, ZONE_NAME, GITHUB_SHA, CLOUDFLARE_ACCOUNT_ID, CLOUDFLARE_API_TOKEN } = env;
  const { name } = target(TARGET, APP_NAME, ZONE_NAME);
  if (env.GITHUB_EVENT_NAME !== 'workflow_dispatch' || env.GITHUB_REF !== 'refs/heads/main' ||
      env.GITHUB_REPOSITORY !== 'Shrimpworks/sportsball-9000' ||
      !/^[a-f0-9]{40}$/.test(GITHUB_SHA ?? '') || !/^[a-f0-9]{32}$/.test(CLOUDFLARE_ACCOUNT_ID ?? '') ||
      !CLOUDFLARE_API_TOKEN?.trim() || (TARGET === 'production' && env.CONFIRM !== 'deploy production')) {
    throw new Error('Release guard failed');
  }

  const wrangler = resolve('server/node_modules/.bin/wrangler');
  const options = ['--config', 'server/wrangler.release.json', '--env', TARGET, '--name', name];
  const invoke = (...args) => run(wrangler, [...args, ...options], {
    encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...env, WRANGLER_SEND_METRICS: 'false' },
  });
  // Never create a new Worker because an owner misconfigured the account or name.
  const history = JSON.parse(invoke('deployments', 'list', '--json'));
  if (!Array.isArray(history) || !history.length) throw new Error('No existing deployment');
  invoke('deploy', '--var', 'BUILD_SHA:' + GITHUB_SHA);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    publish(process.env);
  } catch {
    // CLI diagnostics can include account details, hostnames and binding values.
    console.error('Worker preflight or publication failed. Check the target and credentials privately.');
    process.exitCode = 1;
  }
}
