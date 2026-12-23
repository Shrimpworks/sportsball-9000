// Ubuntu CI only. The default Vitest suite needs neither Bash nor jq.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const deploy = readFileSync('.github/workflows/deploy.yml', 'utf8');
const sha = 'a'.repeat(40);

test('requires a fresh remote tag match after building, even for a published release', () => {
  const verify = deploy.split('- name: Verify current main')[1].split('- name: Publish')[0].split('run: |')[1];
  assert.ok(deploy.indexOf(verify) > deploy.indexOf('Build production assets'));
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
    env: { PATH: process.env.PATH, GITHUB_REPOSITORY: 'owner/repo', GITHUB_SHA: sha,
      TARGET: 'production', CONFIRM: 'deploy production', TAG: 'v1', REMOTE_TAG_SHA: remote },
  }).status;
  assert.equal(check(sha), 0);
  assert.equal(check('b'.repeat(40)), 1);
  assert.equal(check(''), 1);
});

test('refuses to render state configuration without a safe literal alias', () => {
  for (const alias of ['', 'bad\nvalue', 'x/y', 'a"b']) {
    const result = spawnSync('bash', ['infra/tofu/prepare.sh', 'prod'], { env: { STATE_METADATA_ALIAS: alias } });
    assert.equal(result.status, 1);
  }
});
