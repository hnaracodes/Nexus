#!/usr/bin/env node
// Tests for scripts/docker-entrypoint.sh. Run: node --test scripts/docker-entrypoint.test.mjs
// Proves the secret never reaches the exec'd command's environment, and arrives as a 0400 file.
import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, statSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('./docker-entrypoint.sh', import.meta.url));

function run(env, cmd) {
  const base = mkdtempSync(join(tmpdir(), 'entry-test-'));
  return spawnSync('sh', [SCRIPT, 'sh', '-c', cmd], {
    env: { PATH: process.env.PATH, SYNCODE_SECRETS_BASE: base, ...env },
    encoding: 'utf8',
  });
}

test('secrets are absent from the command env but present as 0400 files', () => {
  const r = run(
    { GITHUB_APP_CLIENT_SECRET: 'fake-client', GITHUB_APP_PRIVATE_KEY_B64: 'ZmFrZQ==', KEEP: 'yes' },
    'env; echo DIR=$SYNCODE_SECRETS_DIR',
  );
  assert.equal(r.status, 0, r.stderr);
  assert.ok(!r.stdout.includes('fake-client'));
  assert.ok(!r.stdout.includes('ZmFrZQ=='));
  assert.ok(!/^GITHUB_APP_(CLIENT_SECRET|PRIVATE_KEY_B64)=/m.test(r.stdout));
  assert.match(r.stdout, /^KEEP=yes$/m);
  const dir = r.stdout.match(/^DIR=(.+)$/m)[1];
  assert.equal(readFileSync(join(dir, 'GITHUB_APP_CLIENT_SECRET'), 'utf8'), 'fake-client');
  assert.equal(readFileSync(join(dir, 'GITHUB_APP_PRIVATE_KEY_B64'), 'utf8'), 'ZmFrZQ==');
  assert.equal(statSync(join(dir, 'GITHUB_APP_CLIENT_SECRET')).mode & 0o777, 0o400);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
});

test('values with quotes, spaces, $ and newlines round-trip exactly', () => {
  const v = `a "b" 'c' $HOME \`x\`\nline2`;
  const r = run({ GITHUB_APP_CLIENT_SECRET: v }, 'echo $SYNCODE_SECRETS_DIR');
  assert.equal(readFileSync(join(r.stdout.trim(), 'GITHUB_APP_CLIENT_SECRET'), 'utf8'), v);
});

test('unset secrets produce no file; the command still runs', () => {
  const r = run({}, 'echo $SYNCODE_SECRETS_DIR');
  assert.equal(r.status, 0);
  assert.deepEqual(readdirSync(r.stdout.trim()), []);
});

test('SYNCODE_SECRET_VARS extends the list; a bad name is refused', () => {
  const r = run({ SYNCODE_SECRET_VARS: 'MY_TOKEN', MY_TOKEN: 'tok' }, 'env');
  assert.ok(!/MY_TOKEN=/.test(r.stdout));
  assert.ok(!r.stdout.includes('SYNCODE_SECRET_VARS'));
  const bad = run({ SYNCODE_SECRET_VARS: 'a;b' }, 'true');
  assert.equal(bad.status, 64);
});
