/**
 * Where Claude Code's native binary is, for `query()`'s
 * `pathToClaudeCodeExecutable` (SDK 0.3.x, phase 22).
 *
 * SDK 0.1.x spawned a JavaScript CLI through `node`, which once failed on a
 * desktop install whose PATH had no node ("spawn node ENOENT") and was fixed by
 * running it through Electron's own binary. SDK 0.3.x ships the CLI as a native
 * per-platform binary in an optional package (`@anthropic-ai/claude-agent-sdk-
 * <platform>-<arch>`), so no Node is involved any more and that fix is gone.
 *
 * What replaces it: in a packaged Electron app the package resolves INSIDE
 * `app.asar`, and nothing inside an asar archive can be executed. electron-
 * builder unpacks the package (`asarUnpack` in electron-builder.yml) to
 * `app.asar.unpacked`, so the resolved path is rewritten to point there.
 * Everywhere else the path is exactly what the SDK would resolve itself.
 * Mirrors the SDK's own lookup (sdk.mjs `A7`): `claude.exe` on Windows; on
 * Linux the glibc package first, then musl.
 */
import { createRequire } from 'node:module';

export interface ExecutableLookup {
  resolve?: (id: string) => string;
  platform?: NodeJS.Platform;
  arch?: string;
}

const ASAR_SEGMENT = /([\\/])app\.asar([\\/])/;

export function claudeCodeExecutablePath(lookup: ExecutableLookup = {}): string | undefined {
  const resolve = lookup.resolve ?? createRequire(import.meta.url).resolve;
  const platform = lookup.platform ?? process.platform;
  const arch = lookup.arch ?? process.arch;
  const base = '@anthropic-ai/claude-agent-sdk';
  const packages = platform === 'linux' ? [`${base}-linux-${arch}`, `${base}-linux-${arch}-musl`] : [`${base}-${platform}-${arch}`];
  const binary = platform === 'win32' ? 'claude.exe' : 'claude';
  for (const pkg of packages) {
    try {
      return resolve(`${pkg}/${binary}`).replace(ASAR_SEGMENT, '$1app.asar.unpacked$2');
    } catch {
      // not installed for this platform; try the next candidate
    }
  }
  return undefined;
}
