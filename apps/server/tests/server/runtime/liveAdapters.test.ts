/**
 * Phase 22 unit 5 — OpenAI and Gemini agents on the transient live channel:
 * chat deltas + edit previews, both directions (what streams, and what must not).
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import type { ResponseStreamEvent } from 'openai/resources/responses/responses';
import type { UnsequencedEvent } from '@syncode/protocol/events';
import { applyLiveFrame, previewFromToolStart } from '@syncode/protocol/livepreview';
import type { EditPreview } from '@syncode/protocol/livepreview';
import type { Decision, PermissionGate } from '../../../src/server/permissions.js';
import { __resetRooms, createRoom } from '../../../src/server/rooms.js';
import { startGeminiAgent } from '../../../src/server/runtime/gemini.js';
import type { GeminiClient, GeminiStreamChunk } from '../../../src/server/runtime/gemini.js';
import { startOpenAiAgent } from '../../../src/server/runtime/openai.js';
import type { OpenAiClient } from '../../../src/server/runtime/openai.js';
import type { LiveOutFrame } from '../../../src/server/live/liveStream.js';
import type { PendingPrompt } from '../../../src/server/turnGate.js';

const SECRET = 'sk-ant-api03-LEAKYLEAKYLEAKYLEAKYLEAKY';
const OAI_KEY = 'sk-proj-TESTONLY000000000000000000';
const G_KEY = 'AIzaSyTESTONLY0000000000000';
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const prompt = (): PendingPrompt => ({ seq: 1, displayName: 'Ada', text: '[Ada] go', wasDriver: true });
const by = { participantId: 'p', displayName: 'Ada' };

function gate(seen: string[]): PermissionGate {
  return {
    request: async (toolName: string): Promise<Decision> => {
      seen.push(toolName);
      return { decision: 'allow', participantId: 'p', displayName: 'Ada', via: 'first_response', reason: null };
    },
    resolve: () => false,
    pendingIds: () => [],
  };
}
/** Never answers: the tool call stays pending. */
const hangGate: PermissionGate = { request: () => new Promise<Decision>(() => {}), resolve: () => false, pendingIds: () => [] };

function room(key: string) {
  return createRoom({ apiKey: key, cwd: mkdtempSync(join(tmpdir(), 'syncode-live-')), repoUrl: null });
}

function fold(frames: LiveOutFrame[]): Record<string, EditPreview> {
  let previews: Record<string, EditPreview> = {};
  for (const f of frames) if (f.kind !== 'assistant_delta') previews = applyLiveFrame(previews, f);
  return previews;
}
const deltas = (frames: LiveOutFrame[]): string =>
  frames.flatMap((f) => (f.kind === 'assistant_delta' ? [f.text] : [])).join('');
function pieces(s: string, n: number): string[] {
  const out: string[] = [];
  for (let i = 0; i < s.length; i += n) out.push(s.slice(i, i + n));
  return out;
}
const neverLogged = (emitted: UnsequencedEvent[]): boolean =>
  !emitted.some((e) => {
    const t = (e as { type: string }).type;
    return t === 'assistant_delta' || t.startsWith('edit_preview');
  });

// ---- OpenAI ------------------------------------------------------------------

const oa = (e: Record<string, unknown>): ResponseStreamEvent => e as unknown as ResponseStreamEvent;
const oaText = (delta: string) => oa({ type: 'response.output_text.delta', delta });
const oaAdded = (id: string, callId: string, name: string) =>
  oa({ type: 'response.output_item.added', item: { type: 'function_call', id, call_id: callId, name, arguments: '' } });
const oaArgs = (id: string, delta: string) => oa({ type: 'response.function_call_arguments.delta', item_id: id, delta });
const oaDone = (id: string, callId: string, name: string, args: string) =>
  oa({ type: 'response.output_item.done', item: { type: 'function_call', id, call_id: callId, name, arguments: args } });

type OaRound = ResponseStreamEvent[] | (() => AsyncGenerator<ResponseStreamEvent>);
function oaClient(rounds: OaRound[]): OpenAiClient {
  let i = 0;
  return {
    responses: {
      create: async () => {
        const r = rounds[i++];
        if (typeof r === 'function') return r();
        return (async function* () {
          for (const e of r ?? []) yield e;
        })();
      },
    },
  };
}

beforeEach(() => __resetRooms());

describe('OpenAI live channel', () => {
  it('streams chat text under the logged message id; deltas fold to the final text', async () => {
    const frames: LiveOutFrame[] = [];
    const emitted: UnsequencedEvent[] = [];
    const full = 'Sure, I will do that right now and tell you after.';
    const rt = startOpenAiAgent(room(OAI_KEY), (e) => emitted.push(e), { client: oaClient([pieces(full, 4).map(oaText)]), live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    const msg = emitted.find((e) => e.type === 'assistant_message') as { messageId: string; text: string };
    expect(msg.text).toBe(full);
    expect(deltas(frames)).toBe(full);
    expect(frames.length).toBeGreaterThan(1);
    expect(frames.every((f) => f.kind === 'assistant_delta' && f.messageId === msg.messageId)).toBe(true);
    expect(neverLogged(emitted)).toBe(true);
  });

  it('streams edit_file as a preview that folds to the exact args, keeping the logged toolUseId', async () => {
    const frames: LiveOutFrame[] = [];
    const emitted: UnsequencedEvent[] = [];
    const args = { path: 'src/a.ts', oldText: 'const a = 1;\n', newText: 'const a = 2;\nconst b = 3;\n' };
    const json = JSON.stringify(args);
    const client = oaClient([[oaAdded('fc_1', 'call_1', 'edit_file'), ...pieces(json, 5).map((p) => oaArgs('fc_1', p)), oaDone('fc_1', 'call_1', 'edit_file', json)], []]);
    const seen: string[] = [];
    const rt = startOpenAiAgent(room(OAI_KEY), (e) => emitted.push(e), { client, gate: gate(seen), live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    expect(fold(frames)['call_1']).toMatchObject({
      toolName: 'Edit',
      path: 'src/a.ts',
      mode: 'replace',
      streaming: false,
      hunks: [{ old: args.oldText, new: args.newText, oldDone: true, newDone: true }],
    });
    expect(frames.filter((f) => f.kind === 'edit_preview_text').length).toBeGreaterThan(2);
    expect(frames.at(-1)).toEqual({ kind: 'edit_preview_end', toolUseId: 'call_1', reason: 'complete' });
    const start = emitted.find((e) => e.type === 'tool_start') as { toolUseId: string; toolName: string; input: unknown };
    expect(start.toolUseId).toBe('call_1');
    // A late joiner rebuilds the same preview from the logged tool_start.
    expect(previewFromToolStart(start)).toMatchObject({ toolUseId: 'call_1', path: 'src/a.ts', hunks: [{ old: args.oldText, new: args.newText }] });
    expect(seen).toEqual(['edit_file']);
    expect(neverLogged(emitted)).toBe(true);
  });

  it('previews a write_file call that arrives whole', async () => {
    const frames: LiveOutFrame[] = [];
    const args = { path: 'n.txt', content: 'hello\nworld\n' };
    const client = oaClient([[oaDone('fc_1', 'call_9', 'write_file', JSON.stringify(args))], []]);
    const rt = startOpenAiAgent(room(OAI_KEY), () => {}, { client, gate: gate([]), live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    expect(fold(frames)['call_9']).toMatchObject({ toolName: 'Write', mode: 'write', path: 'n.txt', hunks: [{ old: '', new: args.content }] });
  });

  it('does not preview tools that are not file writers', async () => {
    const frames: LiveOutFrame[] = [];
    const client = oaClient([[oaAdded('fc_1', 'c1', 'read_file'), oaArgs('fc_1', '{"path":"a"}'), oaDone('fc_1', 'c1', 'read_file', '{"path":"a"}')], []]);
    const rt = startOpenAiAgent(room(OAI_KEY), () => {}, { client, gate: gate([]), live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    expect(frames).toEqual([]);
  });

  it('never shows a secret in any frame (chat, path, typed content)', async () => {
    const frames: LiveOutFrame[] = [];
    const args = { path: 'k.txt', content: `KEY=${SECRET}\nrest\n` };
    const json = JSON.stringify(args);
    const client = oaClient([
      [...pieces(`my key is ${SECRET} ok`, 3).map(oaText), oaAdded('fc_1', 'c1', 'write_file'), ...pieces(json, 3).map((p) => oaArgs('fc_1', p)), oaDone('fc_1', 'c1', 'write_file', json)],
      [],
    ]);
    const rt = startOpenAiAgent(room(OAI_KEY), () => {}, { client, gate: gate([]), live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    expect(deltas(frames)).toContain('my key is');
    expect(fold(frames)['c1']?.hunks[0]?.new).toContain('rest');
    expect(JSON.stringify(frames)).not.toContain('LEAKYLEAKY');
  });

  it('abandons an in-flight preview on interrupt and emits nothing after it', async () => {
    const frames: LiveOutFrame[] = [];
    let release: () => void = () => {};
    const gateOpen = new Promise<void>((r) => (release = r));
    const client = oaClient([
      async function* () {
        yield oaText('partial words ');
        yield oaAdded('fc_1', 'c1', 'write_file');
        yield oaArgs('fc_1', '{"path":"x.txt","content":"half typed ');
        await gateOpen;
        yield oaArgs('fc_1', 'more text"}');
      },
    ]);
    const rt = startOpenAiAgent(room(OAI_KEY), () => {}, { client, gate: hangGate, live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    expect(fold(frames)['c1']?.streaming).toBe(true);
    await rt.interrupt(by);
    expect(frames.at(-1)).toEqual({ kind: 'edit_preview_end', toolUseId: 'c1', reason: 'abandoned' });
    expect(fold(frames)['c1']).toBeUndefined();
    const count = frames.length;
    release();
    await settle();
    expect(frames.length).toBe(count);
  });

  it('with no live sink behaves exactly as before', async () => {
    const emitted: UnsequencedEvent[] = [];
    const rt = startOpenAiAgent(room(OAI_KEY), (e) => emitted.push(e), { client: oaClient([[oaText('hi there')]]) });
    rt.submit(prompt());
    await settle();
    expect(emitted.some((e) => e.type === 'assistant_message')).toBe(true);
  });
});

// ---- Gemini ------------------------------------------------------------------

function gClient(rounds: GeminiStreamChunk[][]): GeminiClient {
  let i = 0;
  return {
    models: {
      generateContentStream: async () =>
        (async function* () {
          for (const c of rounds[i++] ?? []) yield c;
        })(),
    },
  };
}
const gText = (text: string) => ({ text }) as unknown as GeminiStreamChunk;
const gCall = (name: string, args: Record<string, unknown>, id?: string) =>
  ({ functionCalls: [{ name, args, ...(id === undefined ? {} : { id }) }] }) as unknown as GeminiStreamChunk;

describe('Gemini live channel', () => {
  it('streams chat text under the logged message id; deltas fold to the final text', async () => {
    const frames: LiveOutFrame[] = [];
    const emitted: UnsequencedEvent[] = [];
    const full = 'Here is a plan that has several words in it.';
    const rt = startGeminiAgent(room(G_KEY), (e) => emitted.push(e), { client: gClient([pieces(full, 6).map(gText)]), live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    const msg = emitted.find((e) => e.type === 'assistant_message') as { messageId: string; text: string };
    expect(msg.text).toBe(full);
    expect(deltas(frames)).toBe(full);
    expect(frames.every((f) => f.kind === 'assistant_delta' && f.messageId === msg.messageId)).toBe(true);
    expect(neverLogged(emitted)).toBe(true);
  });

  it('previews a whole call BEFORE the gate is asked, under the id tool_start logs (minted when Gemini sends none); secrets scrubbed', async () => {
    const frames: LiveOutFrame[] = [];
    const emitted: UnsequencedEvent[] = [];
    const args = { path: 'a.ts', oldText: 'x\n', newText: `y ${SECRET}\nz\n` };
    let framesWhenAsked = -1;
    const g: PermissionGate = {
      request: async () => {
        framesWhenAsked = frames.length;
        return { decision: 'allow', participantId: 'p', displayName: 'Ada', via: 'first_response', reason: null };
      },
      resolve: () => false,
      pendingIds: () => [],
    };
    const rt = startGeminiAgent(room(G_KEY), (e) => emitted.push(e), { client: gClient([[gCall('edit_file', args)], []]), gate: g, live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    expect(framesWhenAsked).toBeGreaterThan(0);
    const start = emitted.find((e) => e.type === 'tool_start') as { toolUseId: string };
    const p = fold(frames)[start.toolUseId];
    expect(p).toMatchObject({ toolName: 'Edit', path: 'a.ts', streaming: false, hunks: [{ old: 'x\n' }] });
    expect(p?.hunks[0]?.new.endsWith('\nz\n')).toBe(true);
    expect(JSON.stringify(frames)).not.toContain('LEAKYLEAKY');
    expect(neverLogged(emitted)).toBe(true);
  });

  it('folds an explicit-id write_file call to the exact args', async () => {
    const frames: LiveOutFrame[] = [];
    const args = { path: 'w.txt', content: 'one\ntwo\n' };
    const rt = startGeminiAgent(room(G_KEY), () => {}, { client: gClient([[gCall('write_file', args, 'gid_1')], []]), gate: gate([]), live: (f) => frames.push(f) });
    rt.submit(prompt());
    await settle();
    expect(fold(frames)['gid_1']).toMatchObject({ toolName: 'Write', mode: 'write', hunks: [{ old: '', new: 'one\ntwo\n' }] });
  });

  it('interrupt while the gate waits: the whole-call preview was already complete (the log owns it); nothing more is emitted', async () => {
    const frames: LiveOutFrame[] = [];
    const rt = startGeminiAgent(room(G_KEY), () => {}, {
      client: gClient([[gText('thinking '), gCall('write_file', { path: 'p.txt', content: 'x' }, 'pend')]]),
      gate: hangGate,
      live: (f) => frames.push(f),
    });
    rt.submit(prompt());
    await settle();
    await rt.interrupt(by);
    expect(fold(frames)['pend']).toMatchObject({ streaming: false });
    expect(frames.some((f) => f.kind === 'edit_preview_end' && f.reason === 'abandoned')).toBe(false);
    const count = frames.length;
    await settle();
    expect(frames.length).toBe(count);
  });
});
