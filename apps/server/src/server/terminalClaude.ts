/**
 * Phase 22 — watch the Claude Code CLI someone runs in the room's shared
 * terminal (docs/plans/phase-22-completion.md, unit 9; the user chose WATCH
 * ONLY: that Claude Code is approved in its own terminal prompt, not by the room).
 *
 * How it reaches the room without reading the screen or Claude Code's private
 * transcript files (CLAUDE.md §6): every terminal a desktop room opens gets a
 * small `claude` wrapper first on its PATH. The wrapper runs the person's real
 * Claude Code with SynCode's hooks ADDED via `--settings` — their own config is
 * untouched. The hooks POST each Edit/Write/MultiEdit (before and after it runs)
 * to this room's server over loopback with a per-room secret, and the room sees
 * it type into the editor as a ghost and land.
 *
 * The hooks only REPORT. They print nothing (stdout could be read as a
 * permission decision), time out in 2 s, and never fail the tool.
 */
import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { EditPreview, LiveFrame } from '@syncode/protocol/livepreview';
import { PREVIEW_TOOLS, previewFromToolStart } from '@syncode/protocol/livepreview';
import { redactString } from '../log/redact.js';

/** The agent id terminal edits carry. Never a real agent: no runtime has it. */
export const TERMINAL_AGENT_ID = 'terminal';

const REPORT =
  'curl -s -m 2 -X POST -H \'content-type: application/json\' -H "X-SynCode-Hook: $SYNCODE_HOOK_TOKEN" ' +
  '--data-binary @- "$SYNCODE_HOOK_URL" > /dev/null 2>&1 || true';

/** Claude Code settings that report edits to SynCode — added, never replacing the user's own. */
export function claudeHookSettings(): Record<string, unknown> {
  const report = [{ type: 'command', command: REPORT }];
  return {
    hooks: {
      PreToolUse: [{ matcher: 'Edit|Write|MultiEdit', hooks: report }],
      PostToolUse: [{ matcher: 'Edit|Write|MultiEdit', hooks: report }],
      Stop: [{ hooks: report }],
    },
  };
}

const SHIM = `#!/bin/sh
# SynCode: run your own Claude Code with SynCode's watch-only hooks added, so
# the room sees its edits type into the editor. Your settings are untouched.
self_dir=$(cd "$(dirname "$0")" && pwd)
PATH=$(printf '%s' "$PATH" | tr ':' '\\n' | grep -vxF "$self_dir" | paste -sd: -)
export PATH
real=$(command -v claude) || { echo "claude: command not found" >&2; exit 127; }
exec "$real" --settings "$SYNCODE_CLAUDE_SETTINGS" "$@"
`;

/** Writes the wrapper and its settings into `dir` (created 0700). */
export function writeClaudeShim(dir: string): { dir: string; settingsPath: string } {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const settingsPath = join(dir, 'syncode-claude-settings.json');
  writeFileSync(settingsPath, JSON.stringify(claudeHookSettings()));
  // `claude` takes over when this directory is first on PATH; `syncode-claude`
  // always resolves, because login profiles reorder PATH (macOS path_helper,
  // rc files prepending ~/.local/bin) but keep this directory on it.
  for (const name of ['claude', 'syncode-claude']) {
    const shim = join(dir, name);
    writeFileSync(shim, SHIM);
    chmodSync(shim, 0o755);
  }
  return { dir, settingsPath };
}

export type HookOutcome =
  | { kind: 'preview'; frame: Extract<LiveFrame, { kind: 'edit_preview' }> }
  | { kind: 'applied'; toolUseId: string }
  | { kind: 'stop' }
  | { kind: 'ignored' };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function redactPreview(preview: EditPreview): EditPreview {
  return {
    ...preview,
    path: preview.path === null ? null : redactString(preview.path),
    hunks: preview.hunks.map((h) => ({ ...h, old: redactString(h.old), new: redactString(h.new) })),
  };
}

/**
 * What one Claude Code hook payload means for the room. Null when the payload
 * is malformed (the route answers 400). Terminal ids are prefixed so they can
 * never collide with a SynCode agent's tool-use id.
 */
export function framesForHook(payload: unknown): HookOutcome | null {
  if (!isRecord(payload)) return null;
  const event = payload['hook_event_name'];
  if (event === 'Stop') return { kind: 'stop' };
  if (event !== 'PreToolUse' && event !== 'PostToolUse') return null;
  const toolName = payload['tool_name'];
  const id = payload['tool_use_id'];
  if (typeof toolName !== 'string') return null;
  if (!PREVIEW_TOOLS.has(toolName)) return { kind: 'ignored' };
  if (typeof id !== 'string' || id === '' || id.length > 200) return null;
  const toolUseId = `term_${id}`;
  if (event === 'PostToolUse') return { kind: 'applied', toolUseId };
  const preview = previewFromToolStart({ toolUseId, toolName, input: payload['tool_input'], agentId: TERMINAL_AGENT_ID });
  if (preview === null) return null;
  return { kind: 'preview', frame: { kind: 'edit_preview', preview: redactPreview({ ...preview, origin: 'terminal' }) } };
}
