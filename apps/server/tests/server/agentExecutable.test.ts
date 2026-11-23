import { describe, expect, it } from 'vitest';
import { claudeCodeExecutablePath } from '../../src/server/agentExecutable.js';

/**
 * SDK 0.3.x runs Claude Code as a native per-platform binary from an optional
 * package. In a packaged Electron app that package resolves INSIDE app.asar,
 * which cannot be executed; electron-builder unpacks it (asarUnpack), so the
 * path must point at app.asar.unpacked. Elsewhere it is the SDK's own choice.
 */
const resolver = (existing: string[]) => (id: string): string => {
  const hit = existing.find((p) => p.endsWith(id));
  if (hit === undefined) throw new Error(`Cannot find module '${id}'`);
  return hit;
};

describe('claudeCodeExecutablePath', () => {
  it('returns the platform package binary as-is outside a packaged app', () => {
    const p = '/srv/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude';
    expect(claudeCodeExecutablePath({ resolve: resolver([p]), platform: 'linux', arch: 'x64' })).toBe(p);
  });

  it('rewrites a path inside app.asar to app.asar.unpacked (macOS and Windows separators)', () => {
    const mac = '/Applications/SynCode.app/Contents/Resources/app.asar/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude';
    expect(claudeCodeExecutablePath({ resolve: resolver([mac]), platform: 'darwin', arch: 'arm64' })).toBe(
      '/Applications/SynCode.app/Contents/Resources/app.asar.unpacked/node_modules/@anthropic-ai/claude-agent-sdk-darwin-arm64/claude',
    );
    const win = 'C:\\Program Files\\SynCode\\resources\\app.asar\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe';
    expect(
      claudeCodeExecutablePath({ resolve: (id) => (id.endsWith('claude.exe') ? win : (() => { throw new Error('no'); })()), platform: 'win32', arch: 'x64' }),
    ).toBe('C:\\Program Files\\SynCode\\resources\\app.asar.unpacked\\node_modules\\@anthropic-ai\\claude-agent-sdk-win32-x64\\claude.exe');
  });

  it('asks for claude.exe on Windows and claude elsewhere', () => {
    const asked: string[] = [];
    const record = (id: string): string => {
      asked.push(id);
      throw new Error('missing');
    };
    claudeCodeExecutablePath({ resolve: record, platform: 'win32', arch: 'x64' });
    claudeCodeExecutablePath({ resolve: record, platform: 'darwin', arch: 'x64' });
    expect(asked).toEqual(['@anthropic-ai/claude-agent-sdk-win32-x64/claude.exe', '@anthropic-ai/claude-agent-sdk-darwin-x64/claude']);
  });

  it('on Linux falls back to the musl package, and returns undefined when nothing is installed', () => {
    const musl = '/app/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64-musl/claude';
    expect(claudeCodeExecutablePath({ resolve: resolver([musl]), platform: 'linux', arch: 'x64' })).toBe(musl);
    expect(claudeCodeExecutablePath({ resolve: resolver([]), platform: 'linux', arch: 'x64' })).toBeUndefined();
  });

  it('does not rewrite a directory that merely contains "app.asar" in its name', () => {
    const p = '/home/u/my-app.asar-notes/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude';
    expect(claudeCodeExecutablePath({ resolve: resolver([p]), platform: 'linux', arch: 'x64' })).toBe(p);
  });
});
