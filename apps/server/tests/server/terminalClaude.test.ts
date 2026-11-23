import { execFileSync } from 'node:child_process';
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { claudeHookSettings, framesForHook, writeClaudeShim } from '../../src/server/terminalClaude.js';

/**
 * Phase 22: watch the Claude Code CLI someone runs in the room's terminal.
 * Watch only — it is approved in that terminal. The hooks only REPORT.
 */

const EDIT = { file_path: '/room/src/a.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' };

describe('hook settings', () => {
  it('reports Edit/Write/MultiEdit before and after, and Stop, and never decides anything', () => {
    const settings = claudeHookSettings() as { hooks: Record<string, { matcher?: string; hooks: { type: string; command: string }[] }[]> };
    expect(settings.hooks['PreToolUse']?.[0]?.matcher).toBe('Edit|Write|MultiEdit');
    expect(settings.hooks['PostToolUse']?.[0]?.matcher).toBe('Edit|Write|MultiEdit');
    expect(settings.hooks['Stop']).toBeDefined();
    for (const groups of Object.values(settings.hooks)) {
      for (const hook of groups[0]!.hooks) {
        // Sends stdin to SynCode, never prints (stdout could be read as a decision), never fails the tool.
        expect(hook.command).toContain('--data-binary @-');
        expect(hook.command).toContain('$SYNCODE_HOOK_URL');
        expect(hook.command).toMatch(/>\s*\/dev\/null 2>&1 \|\| true$/);
      }
    }
  });
});

describe.skipIf(process.platform === 'win32')('the claude wrapper (POSIX shells only)', () => {
  it('runs the real claude with SynCode settings added, and removes itself from PATH', () => {
    const shim = writeClaudeShim(mkdtempSync(join(tmpdir(), 'syncode-shim-')));
    const realDir = mkdtempSync(join(tmpdir(), 'real-claude-'));
    const record = join(realDir, 'called.txt');
    writeFileSync(join(realDir, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\nprintf '%s' "$PATH" >> "${record}"\n`);
    chmodSync(join(realDir, 'claude'), 0o755);
    execFileSync(join(shim.dir, 'claude'), ['-p', 'hello world'], {
      env: { PATH: `${shim.dir}:${realDir}:/usr/bin:/bin`, SYNCODE_CLAUDE_SETTINGS: shim.settingsPath },
    });
    const lines = readFileSync(record, 'utf8').split('\n');
    expect(lines.slice(0, 4)).toEqual(['--settings', shim.settingsPath, '-p', 'hello world']);
    expect(lines.at(-1)).not.toContain(shim.dir);
    expect(JSON.parse(readFileSync(shim.settingsPath, 'utf8'))).toEqual(claudeHookSettings());
  });

  it('also answers to syncode-claude, which still works when a login profile reorders PATH', () => {
    const shim = writeClaudeShim(mkdtempSync(join(tmpdir(), 'syncode-shim-')));
    const realDir = mkdtempSync(join(tmpdir(), 'real-claude-'));
    const record = join(realDir, 'called.txt');
    writeFileSync(join(realDir, 'claude'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${record}"\n`);
    chmodSync(join(realDir, 'claude'), 0o755);
    // The real claude comes FIRST here, as after macOS path_helper + ~/.local/bin.
    execFileSync(join(shim.dir, 'syncode-claude'), ['--resume'], {
      env: { PATH: `${realDir}:/usr/bin:/bin:${shim.dir}`, SYNCODE_CLAUDE_SETTINGS: shim.settingsPath },
    });
    expect(readFileSync(record, 'utf8').split('\n').slice(0, 3)).toEqual(['--settings', shim.settingsPath, '--resume']);
  });

  it('says plainly when there is no claude to run', () => {
    const shim = writeClaudeShim(mkdtempSync(join(tmpdir(), 'syncode-shim-')));
    let status = 0;
    try {
      execFileSync(join(shim.dir, 'claude'), [], { env: { PATH: `${shim.dir}:/usr/bin:/bin`, SYNCODE_CLAUDE_SETTINGS: shim.settingsPath }, stdio: 'pipe' });
    } catch (error) {
      status = (error as { status: number }).status;
    }
    expect(status).toBe(127);
  });
});

describe('framesForHook', () => {
  it('PreToolUse on an edit → a terminal preview, redacted, keyed apart from agent tool ids', () => {
    const out = framesForHook({
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { ...EDIT, new_string: 'const key = "sk-ant-api03-SECRETSECRET0123";' },
      tool_use_id: 'toolu_abc',
      session_id: 's',
      cwd: '/room',
    });
    expect(out?.kind).toBe('preview');
    if (out?.kind !== 'preview') throw new Error('expected a preview');
    expect(out.frame.preview).toMatchObject({ toolUseId: 'term_toolu_abc', agentId: 'terminal', origin: 'terminal', streaming: false, path: '/room/src/a.ts' });
    expect(JSON.stringify(out.frame)).not.toContain('SECRETSECRET');
  });

  it('PostToolUse → applied; Stop → stop; other tools and junk → ignored or refused', () => {
    expect(framesForHook({ hook_event_name: 'PostToolUse', tool_name: 'Edit', tool_input: EDIT, tool_use_id: 'toolu_abc', tool_response: {} })).toEqual({ kind: 'applied', toolUseId: 'term_toolu_abc' });
    expect(framesForHook({ hook_event_name: 'Stop' })).toEqual({ kind: 'stop' });
    expect(framesForHook({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'ls' }, tool_use_id: 'x' })).toEqual({ kind: 'ignored' });
    expect(framesForHook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: EDIT })).toBeNull();
    expect(framesForHook('nope')).toBeNull();
    expect(framesForHook({ hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_input: EDIT, tool_use_id: 'x'.repeat(500) })).toBeNull();
  });
});
