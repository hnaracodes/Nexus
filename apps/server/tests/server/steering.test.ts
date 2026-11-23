import { beforeEach, describe, expect, it } from 'vitest';
import type { UnsequencedEvent } from '@syncode/protocol/events';
import { startAgent } from '../../src/server/agent.js';
import { __resetRooms, createRoom } from '../../src/server/rooms.js';

/**
 * Phase 22: anyone's message reaches a running agent ("steering"). Measured on
 * SDK 0.3.330 with the real model: a user message pushed mid-turn with
 * `priority: 'next'` is folded into the running turn at its next step.
 */

const KEY = 'sk-ant-api03-TESTONLY-not-a-real-key';
type Msg = { message: { content: string }; priority?: string };
type Hook = (input: unknown, id: string, o: { signal: AbortSignal }) => Promise<unknown>;

beforeEach(() => __resetRooms());

function harness() {
  const room = createRoom({ apiKey: KEY, cwd: process.cwd(), repoUrl: null });
  const events: UnsequencedEvent[] = [];
  const sent: Msg[] = [];
  const out: unknown[] = [];
  let wake: (() => void) | null = null;
  let options: Record<string, unknown> = {};
  const handle = startAgent(room, (e) => events.push(e), {
    runQuery: ((args: { prompt: AsyncIterable<Msg>; options: Record<string, unknown> }) => {
      options = args.options;
      void (async () => {
        for await (const m of args.prompt) sent.push(m);
      })();
      return {
        async *[Symbol.asyncIterator]() {
          for (;;) {
            while (out.length > 0) yield out.shift();
            await new Promise<void>((resolve) => {
              wake = resolve;
            });
          }
        },
        interrupt: async () => undefined,
      };
    }) as never,
  });
  const emitFromSdk = (m: unknown) => {
    out.push(m);
    const w = wake;
    wake = null;
    w?.();
  };
  const hook = () => (options['hooks'] as { PreToolUse: { hooks: Hook[] }[] }).PreToolUse[0]!.hooks[0]!;
  return { events, sent, handle, emitFromSdk, hook };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 20));
const prompt = (seq: number, name: string, text: string) => ({ seq, displayName: name, text, wasDriver: false });
const delivered = (events: UnsequencedEvent[]) =>
  events.filter((e): e is Extract<UnsequencedEvent, { type: 'prompt_batch_delivered' }> => e.type === 'prompt_batch_delivered');

describe('steering a running agent', () => {
  it('a message sent mid-turn goes in immediately with priority next, attributed', async () => {
    const h = harness();
    h.handle.submit(prompt(1, 'Ada', 'refactor the parser'));
    await settle();
    h.handle.submit(prompt(2, 'Bob', 'actually, keep the old API'));
    await settle();
    expect(delivered(h.events).map((e) => e.promptSeqs)).toEqual([[1], [2]]);
    expect(h.sent).toHaveLength(2);
    expect(h.sent[0]!.priority).toBeUndefined();
    expect(h.sent[1]!.priority).toBe('next');
    expect(h.sent[1]!.message.content).toContain('[Bob, while you were working]');
    expect(h.sent[1]!.message.content).toContain('actually, keep the old API');
  });

  it('when the SDK says another turn is queued, that turn may still use tools (the room is asked)', async () => {
    const h = harness();
    h.handle.submit(prompt(1, 'Ada', 'go'));
    h.handle.submit(prompt(2, 'Bob', 'also do this'));
    h.emitFromSdk({ type: 'result', subtype: 'success', modelUsage: {}, queued_turn_count: 1 });
    await settle();
    void h.hook()({ tool_name: 'Bash', tool_input: { command: 'ls' } }, 'toolu_next_turn', { signal: new AbortController().signal });
    await settle();
    expect(h.events.some((e) => e.type === 'permission_requested')).toBe(true);
  });

  it('when nothing is queued, the turn ends and tools are refused again', async () => {
    const h = harness();
    h.handle.submit(prompt(1, 'Ada', 'go'));
    h.emitFromSdk({ type: 'result', subtype: 'success', modelUsage: {}, queued_turn_count: 0 });
    await settle();
    const out = (await h.hook()({ tool_name: 'Bash', tool_input: { command: 'ls' } }, 'toolu_after', { signal: new AbortController().signal })) as {
      hookSpecificOutput?: { permissionDecision?: string };
    };
    expect(out.hookSpecificOutput?.permissionDecision).toBe('deny');
  });
});
