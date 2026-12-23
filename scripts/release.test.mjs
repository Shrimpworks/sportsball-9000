import { describe, expect, it, vi } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { target, publish } from './release.mjs';
import { relayResult } from './relay-result.ts';
import { healthy, smoke } from './smoke.mjs';

const read = path => readFileSync(path, 'utf8');
const sha = 'a'.repeat(40);
const staging = { TARGET: 'staging', APP_NAME: 'sampleapp', ZONE_NAME: 'example.invalid' };
const release = {
  ...staging, GITHUB_EVENT_NAME: 'workflow_dispatch', GITHUB_REPOSITORY: 'Shrimpworks/sportsball-9000',
  GITHUB_REF: 'refs/heads/main', GITHUB_SHA: sha,
  CLOUDFLARE_ACCOUNT_ID: '1'.repeat(32), CLOUDFLARE_API_TOKEN: 'fixture',
};

describe('release targets and Worker contract', () => {
  it('keeps untrusted values out of names and hosts', () => {
    expect(target('production', 'sampleapp', 'example.invalid').name).toBe('sampleapp');
    expect(target('staging', 'sampleapp', 'example.invalid').origin).toBe('https://sampleapp-staging.example.invalid');
    for (const value of [undefined, 'wrong/name', 'x@y', 'bad name', 'x\n', '', '--flag']) {
      expect(() => target(value, 'sampleapp', 'example.invalid')).toThrow();
      expect(() => target('production', value, 'example.invalid')).toThrow();
      expect(() => target('production', 'sampleapp', value)).toThrow();
    }
  });

  it('preserves bindings, SQLite classes and strict production settings', () => {
    const config = JSON.parse(read('server/wrangler.release.json'));
    expect(config.assets).toEqual({ directory: '../dist', binding: 'ASSETS', run_worker_first: ['/ws/*', '/health', '/debug/*'] });
    for (const name of ['production', 'staging']) {
      const env = config.env[name];
      expect(env.durable_objects.bindings).toEqual([{ name: 'ROOM', class_name: 'Room' }, { name: 'GATE', class_name: 'Gate' }]);
      expect(env.migrations).toEqual([{ tag: 'v1', new_sqlite_classes: ['Room', 'Gate'] }]);
      expect(env.workers_dev).toBe(false);
      expect(env.preview_urls).toBe(false);
      expect(env.vars).toEqual({
        ENVIRONMENT: name, DEBUG_ENDPOINT: name === 'production' ? '0' : '1',
        MATCH_CAP_PER_DAY: '150', BUILD_SHA: 'unknown',
      });
    }
  });

  it('rejects unauthorized events, ambiguous names, missing credentials and unconfirmed production', () => {
    const run = vi.fn();
    for (const overrides of [
      { GITHUB_REF: 'refs/heads/work' }, { GITHUB_REPOSITORY: 'other/fork' },
      { GITHUB_EVENT_NAME: 'pull_request' }, { GITHUB_SHA: 'main' }, { APP_NAME: '' },
      { CLOUDFLARE_API_TOKEN: '' }, { CLOUDFLARE_ACCOUNT_ID: '' }, { TARGET: 'production' },
    ]) expect(() => publish({ ...release, ...overrides }, run)).toThrow();
    expect(run).not.toHaveBeenCalled();
  });

  it('refuses to create a new service and passes the same name to preflight and deploy', () => {
    const run = vi.fn().mockReturnValueOnce('[]').mockReturnValue('[{}]');
    expect(() => publish(release, run)).toThrow();
    expect(run).toHaveBeenCalledTimes(1);
    publish(release, run);
    expect(run.mock.calls[1][1]).toContain('deployments');
    expect(run.mock.calls[2][1]).toContain('BUILD_SHA:' + sha);
    expect(run.mock.calls[1][1].slice(-6)).toEqual(run.mock.calls[2][1].slice(-6));
    publish({ ...release, TARGET: 'production', CONFIRM: 'deploy production' }, run);
    expect(run.mock.calls.at(-1)[1].slice(-4)).toEqual(['--env', 'production', '--name', 'sampleapp']);
  });
});

describe('post-release smoke and read-only monitoring', () => {
  const body = { ok: true, environment: 'staging', matchesToday: 69, cap: 100, busy: false, build: sha };
  it('rejects malformed telemetry, mismatched builds and wrong environments', () => {
    expect(healthy(body, 'staging', sha)).toBe(true);
    for (const patch of [
      { ok: false }, { environment: 'production' }, { build: 'old' }, { matchesToday: '0' },
      { rooms: -1 }, { connections: 0.1 }, { busy: 1 }, { cap: 0 },
    ]) expect(healthy({ ...body, ...patch }, 'staging', sha)).toBe(false);
    expect(healthy(body, 'staging', 'b'.repeat(40))).toBe(false);
  });

  it('alerts at 70% or busy independently of deployment success', () => {
    expect(healthy(body, 'staging')).toBe(true);
    for (const patch of [{ busy: true }, { matchesToday: 70 }]) {
      expect(healthy({ ...body, ...patch }, 'staging')).toBe(false);
      expect(healthy({ ...body, ...patch }, 'staging', sha)).toBe(true);
    }
  });

  it('retries transient failures and requires actual HTML without redirects', async () => {
    const wait = vi.fn();
    const request = vi.fn().mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(Response.json(body)).mockResolvedValueOnce(new Response('missing'))
      .mockResolvedValueOnce(Response.json(body)).mockResolvedValueOnce(new Response('<HTML lang="en">'));
    await smoke({ ...staging, EXPECTED_SHA: sha }, request, wait);
    expect(wait).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.at(-1)).toEqual(['https://sampleapp-staging.example.invalid/', expect.objectContaining({ redirect: 'error' })]);
  });

  it('fails without returning remote details and bounds retries', async () => {
    const request = vi.fn().mockRejectedValue(new Error('private details'));
    await expect(smoke(staging, request, vi.fn())).rejects.toThrow(/^Smoke check failed$/);
    expect(request).toHaveBeenCalledTimes(3);
  });
});

describe('workflow boundaries', () => {
  const workflow = name => read('.github/workflows/' + name).replace(/#.*$/gm, '');
  const deploy = workflow('deploy.yml');
  it('keeps PRs and reusable CI outside the release environment', () => {
    for (const file of readdirSync('.github/workflows')) {
      const text = workflow(file);
      expect(text).not.toMatch(/pull_request_target|secrets: inherit|permissions: write-all/);
      for (const [, action] of text.matchAll(/uses: (\S+)/g)) {
        if (!action.startsWith('./')) expect(action).toMatch(/@[0-9a-f]{40}$/);
      }
      if (file !== 'deploy.yml') expect(text).not.toMatch(/CLOUDFLARE_|scripts\/release\.mjs/);
      if (text.includes('pull_request:')) expect(text).not.toMatch(/secrets\.|environment:|: write/);
    }
    expect(workflow('ci.yml')).toContain('  workflow_call:');
    expect(deploy).toContain('uses: ./.github/workflows/ci.yml');
    expect(deploy).toContain('needs: ci');
    expect(workflow('tofu-validate.yml')).toContain('init -backend=false -input=false -lockfile=readonly');
  });

  it('only accepts manual protected main with explicit production opt-in', () => {
    const events = deploy.split('permissions:')[0].match(/^  \w+:/gm);
    expect(events).toEqual(['  workflow_dispatch:']);
    for (const guard of ["github.repository == 'Shrimpworks/sportsball-9000'", "github.ref == 'refs/heads/main'",
      "vars.DEPLOY_ENABLED == 'true'", 'github.ref_protected', "vars.PRODUCTION_ENABLED == 'true'",
      "inputs.confirm == 'deploy production'"]) expect(deploy.split(guard)).toHaveLength(3);
    expect(deploy).toContain('environment: ${{ inputs.target }}');
    expect(deploy).toContain('EXPECTED_SHA: ${{ github.sha }}');
    expect(deploy).toContain('.isDraft == false and .isPrerelease == false');
    expect(deploy.match(/VITE_DEV_MODE/g)).toHaveLength(1);
    expect(deploy).toMatch(/if: inputs.target == 'staging'\s+env:\s+VITE_DEV_MODE: '1'/);
  });

  it('requires a fresh remote tag match after building, even for a published release', () => {
    const verify = deploy.split('- name: Verify current main')[1].split('- name: Publish')[0].split('run: |')[1];
    expect(deploy.indexOf(verify)).toBeGreaterThan(deploy.indexOf('Build production assets'));
    const mocks = `
      git() { echo "$GITHUB_SHA"; }
      gh() {
        case "$1 $2" in
          "api repos/$GITHUB_REPOSITORY/git/ref/heads/main") echo "$GITHUB_SHA" ;;
          "release view") echo '{"tagName":"v1","isDraft":false,"isPrerelease":false}' ;;
          "api repos/$GITHUB_REPOSITORY/commits/tags/v1") echo "$REMOTE_TAG_SHA" ;;
          *) exit 2 ;;
        esac
      }
    `;
    const check = remote => spawnSync('bash', ['-c', mocks + verify], {
      env: { ...release, TARGET: 'production', CONFIRM: 'deploy production', TAG: 'v1', REMOTE_TAG_SHA: remote },
    }).status;
    expect(check(sha)).toBe(0);
    expect(check('b'.repeat(40))).toBe(1);
    expect(check('')).toBe(1);
  });

  it('refuses to render state configuration without a safe literal alias', () => {
    for (const alias of ['', 'bad\nvalue', 'x/y', 'a"b']) {
      const result = spawnSync('bash', ['infra/tofu/prepare.sh', 'prod'], { env: { STATE_METADATA_ALIAS: alias } });
      expect(result.status).toBe(1);
    }
  });
});

describe('relay result confirmation', () => {
  const seat = (reason, digest = 'same') => ({
    endInfo: reason ? { reason, winner: null } : null, sim: { hash: () => digest },
  });
  const finished = seat('finished');

  it('keeps pumping matching local results until both confirmations arrive', () => {
    expect(relayResult(seat(), seat(), false)).toBe('pending');
    expect(relayResult(finished, seat(), false)).toBe('pending');
    expect(relayResult(seat(), finished, false)).toBe('pending');
    expect(relayResult(finished, finished, false)).toBe('passed');
  });

  it('fails on timeout, refusal, absent simulation or divergent hashes', () => {
    expect(relayResult(finished, seat(), true)).toBe('failed');
    for (const reason of ['abort', 'forfeit']) {
      expect(relayResult(seat(reason), finished, false)).toBe('failed');
      expect(relayResult(finished, seat(reason), false)).toBe('failed');
    }
    expect(relayResult(finished, { ...finished, sim: null }, false)).toBe('failed');
    expect(relayResult(finished, seat('finished', 'different'), false)).toBe('failed');
  });
});
