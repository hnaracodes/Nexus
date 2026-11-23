/**
 * Deployment secrets delivered as files instead of environment variables.
 *
 * On Linux `/proc/<pid>/environ` keeps the ORIGINAL environment, so a secret
 * that was ever in this process's env stays readable by any shell on the box
 * (an agent's `run_command`), whatever `delete process.env[...]` does. In the
 * container, `scripts/docker-entrypoint.sh` therefore moves the secrets into
 * a private directory and starts node without them, and this module reads each
 * file once and unlinks it.
 *
 * Local dev and tests set no `SYNCODE_SECRETS_DIR`, so this returns `{}` and
 * callers fall back to `process.env` (github.ts still deletes those).
 */

import { lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const NAME = /^[A-Z][A-Z0-9_]*$/;

/**
 * Read every secret file in `dir`, unlink each (and the directory), and return
 * name -> value. Never throws: an unreadable or missing directory yields `{}`,
 * and the caller then treats the feature as unconfigured.
 */
export function takeSecretFiles(
  dir: string | undefined = process.env['SYNCODE_SECRETS_DIR'],
): Record<string, string> {
  delete process.env['SYNCODE_SECRETS_DIR'];
  const out: Record<string, string> = {};
  if (dir === undefined || dir === '') return out;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return out;
  }
  for (const name of names) {
    const path = join(dir, name);
    try {
      if (NAME.test(name) && lstatSync(path).isFile()) {
        out[name] = readFileSync(path, 'utf8');
      }
    } catch {
      // unreadable: treat as absent
    }
    try {
      unlinkSync(path);
    } catch {
      // already gone
    }
  }
  try {
    rmdirSync(dir);
  } catch {
    // not empty or already gone
  }
  return out;
}
