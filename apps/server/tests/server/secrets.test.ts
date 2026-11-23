import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { takeSecretFiles } from '../../src/server/secrets.js';

function dirWith(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'secrets-test-'));
  for (const [n, v] of Object.entries(files)) writeFileSync(join(dir, n), v, { mode: 0o400 });
  return dir;
}

describe('takeSecretFiles', () => {
  it('returns each file value, then unlinks the files and the directory', () => {
    const dir = dirWith({ GITHUB_APP_CLIENT_SECRET: 's3cret', GITHUB_APP_PRIVATE_KEY_B64: 'a2V5' });
    const out = takeSecretFiles(dir);
    expect(out).toEqual({ GITHUB_APP_CLIENT_SECRET: 's3cret', GITHUB_APP_PRIVATE_KEY_B64: 'a2V5' });
    expect(existsSync(join(dir, 'GITHUB_APP_CLIENT_SECRET'))).toBe(false);
    expect(existsSync(dir)).toBe(false);
  });

  it('ignores non-secret-shaped names and subdirectories', () => {
    const dir = dirWith({ 'lower.txt': 'x', GOOD: 'y' });
    mkdirSync(join(dir, 'SUBDIR'));
    const out = takeSecretFiles(dir);
    expect(out).toEqual({ GOOD: 'y' });
    expect(existsSync(join(dir, 'lower.txt'))).toBe(false);
  });

  it('returns {} for an unset, empty or missing directory without throwing', () => {
    expect(takeSecretFiles(undefined)).toEqual({});
    expect(takeSecretFiles('')).toEqual({});
    expect(takeSecretFiles(join(tmpdir(), 'definitely-not-here-xyz'))).toEqual({});
  });

  it('clears SYNCODE_SECRETS_DIR from the environment', () => {
    process.env['SYNCODE_SECRETS_DIR'] = '/nonexistent';
    takeSecretFiles();
    expect(process.env['SYNCODE_SECRETS_DIR']).toBeUndefined();
  });
});
