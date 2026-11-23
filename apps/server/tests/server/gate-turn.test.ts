import { beforeEach, describe, expect, it } from 'vitest';
import type { UnsequencedEvent } from '@syncode/protocol/events';
import { startAgent } from '../../src/server/agent.js';
import { __resetRooms, createRoom } from '../../src/server/rooms.js';

/**
 * Nothing runs outside a turn. The bundled CLI "warms up" its built-in
 * subagents at startup (cli.js sends each the prompt "Warmup"); the Explore
 * warmup can call Bash/Glob, which reached the room's gate as an approval card
 * before anyone had asked for anything (seen in the first real-model run).
 * Every legitimate tool call happens between a prompt's delivery and its turn's
 * result, so the gate refuses anything else — quietly: no card, no log entry.
 */

const KEY = 'sk-ant-api03-TESTONLY-not-a-real-key';
type Hook = (input: unknown, id: string, o: { signal: AbortSignal }) => Promise<{ hookSpecificOutput?: { permissionDecision?: string; permissionDecisionReason?: string } }>;
type CanUse = (name: string, input: unknown, o: { signal: AbortSignal; toolUseID?: string }) => Promise<{ behavior: string; message?: string }>;

beforeEach(() => __resetRooms());

function harness() {
  const room = createRoom({ apiKey: KEY, cwd: process.cwd(), repoUrl: null });
  const events: UnsequencedEvent[] = [];
  let options: Record<string, unknown> = {};
  const queue: unknown[] = [];
  let wake: (() => void) | null = null;
  const handle = startAgent(room, (event) => events.push(event), {
    runQuery: ((args: { options: Record<string, unknown> }) => {
      options = args.options;
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (queue.length > 0) yield queue.shift();
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        },
        interrupt: async () => undefined,
      };
    }) as never,
  });
  const hook = (options['hooks'] as { PreToolUse: { hooks: Hook[] }[] }).PreToolUse[0]!.hooks[0]!;
  const canUseTool = options['canUseTool'] as CanUse;
  const push = (m: unknown) => {
    queue.push(m);
    const w = wake;
    wake = null;
    w?.();
  };
  return { events, handle, hook, canUseTool, push };
}

const signal = () => new AbortController().signal;
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const asked = (events: UnsequencedEvent[]) => events.filter((e) => e.type === 'permission_requested').length;

describe('the gate only runs tools inside a turn', () => {
  it('refuses a tool call before anyone has prompted, with no card and no log', async () => {
    const h = harness();
    const out = await h.hook({ tool_name: 'Bash', tool_input: { command: 'ls -la' } }, 'toolu_warm', { signal: signal() });
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    const viaCanUse = await h.canUseTool('Glob', { pattern: '**/*' }, { signal: signal(), toolUseID: 'toolu_warm2' });
    expect(viaCanUse.behavior).toBe('deny');
    await settle();
    expect(asked(h.events)).toBe(0);
    expect(h.events.filter((e) => e.type === 'permission_decided')).toEqual([]);
  });

  it('asks the room as usual during a turn (positive case)', async () => {
    const h = harness();
    h.handle.submit({ seq: 1, displayName: 'Ada', text: 'list files', wasDriver: true });
    void h.hook({ tool_name: 'Bash', tool_input: { command: 'ls' } }, 'toolu_turn', { signal: signal() });
    await settle();
    expect(asked(h.events)).toBe(1);
  });

  it('refuses again once the turn has ended', async () => {
    const h = harness();
    h.handle.submit({ seq: 1, displayName: 'Ada', text: 'hi', wasDriver: true });
    h.push({ type: 'result', subtype: 'success', modelUsage: {} });
    await settle();
    expect(h.events.some((e) => e.type === 'agent_idle')).toBe(true);
    const out = await h.hook({ tool_name: 'Bash', tool_input: { command: 'ls' } }, 'toolu_after', { signal: signal() });
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
    expect(asked(h.events)).toBe(0);
  });
});
