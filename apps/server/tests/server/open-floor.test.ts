import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createServer } from '../../src/server/index.js';
import { createRoom } from '../../src/server/rooms.js';
import { attachRoom } from '../../src/server/ws.js';
import type { ServerFrame } from '@syncode/protocol/wire';
import type {
  SynCodeEvent,
  PromptBatchDelivered,
  PromptBatchDiscarded,
} from '@syncode/protocol/events';

let port = 0;
let started: ReturnType<typeof createServer>;

beforeAll(async () => {
  started = createServer();
  await new Promise<void>((resolve) => {
    started.server.listen(0, '127.0.0.1', () => {
      port = (started.server.address() as { port: number }).port;
      resolve();
    });
  });
});
afterAll(() => started.server.close());

const settle = () => new Promise((r) => setTimeout(r, 80));

function connect(qs: string): Promise<{ socket: WebSocket; frames: ServerFrame[] }> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?${qs}`);
    const frames: ServerFrame[] = [];
    socket.on('message', (d) => frames.push(JSON.parse(String(d)) as ServerFrame));
    socket.on('open', () => resolve({ socket, frames }));
    socket.on('error', reject);
  });
}

/**
 * A stub session that never emits, so the agent stays mid-turn for the whole
 * test and every prompt after the first is buffered. `seen` records what the
 * SDK was actually handed, which is how we prove a discarded batch never
 * reached it — an assertion about events alone could not.
 */
function stubbedRoom() {
  const seen: string[] = [];
  const created = createRoom({
    apiKey: 'sk-ant-api03-TESTONLY-not-a-real-key',
    cwd: process.cwd(),
    repoUrl: null,
  });
  attachRoom(created, undefined, {
    runQuery: ((opts: { prompt: AsyncIterable<{ message: { content: string } }> }) => {
      void (async () => {
        for await (const message of opts.prompt) seen.push(message.message.content);
      })();
      return {
        async *[Symbol.asyncIterator]() {
          await new Promise<never>(() => {
            /* the turn never ends */
          });
        },
        interrupt: async () => undefined,
      };
    }) as never,
  });
  return { room: created, seen };
}

const events = (frames: ServerFrame[]): SynCodeEvent[] =>
  frames.filter((f) => f.kind === 'event').map((f) => (f as { event: SynCodeEvent }).event);

const batches = (frames: ServerFrame[]): PromptBatchDelivered[] =>
  events(frames).filter((e): e is PromptBatchDelivered => e.type === 'prompt_batch_delivered');

const seqOf = (frames: ServerFrame[], text: string): number => {
  const found = events(frames).find((e) => e.type === 'user_prompt' && e.text === text);
  if (found === undefined) throw new Error(`no user_prompt logged for ${text}`);
  return found.seq;
};

describe('open floor — turn batching over real sockets', () => {
  it('delivers the first prompt into an idle room immediately, in its own batch', async () => {
    const { room, seen } = stubbedRoom();
    const ada = await connect(`room=${room.id}&token=${room.token}&name=Ada`);
    await settle();

    ada.socket.send(JSON.stringify({ kind: 'prompt', text: 'hello' }));
    await settle();

    expect(batches(ada.frames)).toHaveLength(1);
    expect(batches(ada.frames)[0]?.promptSeqs).toEqual([seqOf(ada.frames, 'hello')]);
    // Unchanged rendering for a lone prompt — the acceptance run depends on it.
    expect(seen).toEqual(['[Ada]: hello']);

    ada.socket.close();
  });

  // Phase 22: mid-turn prompts no longer wait for the turn to end and coalesce;
  // they STEER the running agent (the user's decision). Still admitted, ordered
  // and attributed by the server (I2'), and the driver is still marked.
  it('two people typing during one turn both reach the agent at once, each attributed', async () => {
    const { room, seen } = stubbedRoom();
    const qs = `room=${room.id}&token=${room.token}`;
    const ada = await connect(`${qs}&name=Ada`);
    await settle();
    const bob = await connect(`${qs}&name=Bob`);
    await settle();

    ada.socket.send(JSON.stringify({ kind: 'prompt', text: 'occupy the turn' }));
    await settle();
    ada.socket.send(JSON.stringify({ kind: 'prompt', text: 'add error handling' }));
    bob.socket.send(JSON.stringify({ kind: 'prompt', text: 'also update the README' }));
    await settle();

    // Both were logged — nobody was turned away — and in order.
    const texts = events(ada.frames)
      .filter((e) => e.type === 'user_prompt')
      .map((e) => e.text);
    expect(texts).toEqual(['occupy the turn', 'add error handling', 'also update the README']);

    // All three reached the agent: the later two mid-turn, saying so.
    expect(batches(ada.frames)).toHaveLength(3);
    expect(seen[0]).toBe('[Ada]: occupy the turn');
    expect(seen[1]).toMatch(/^\[Ada( — driver)?, while you were working\]: add error handling$/);
    expect(seen[2]).toBe('[Bob, while you were working]: also update the README');

    ada.socket.close();
    bob.socket.close();
  });

  it('Stop is logged with who stopped it, drops nothing already steered in, and the next prompt starts a fresh turn', async () => {
    const { room, seen } = stubbedRoom();
    const qs = `room=${room.id}&token=${room.token}`;
    const ada = await connect(`${qs}&name=Ada`);
    await settle();
    const bob = await connect(`${qs}&name=Bob`);
    await settle();

    ada.socket.send(JSON.stringify({ kind: 'prompt', text: 'occupy the turn' }));
    await settle();
    bob.socket.send(JSON.stringify({ kind: 'prompt', text: 'steered in' }));
    await settle();

    bob.socket.send(JSON.stringify({ kind: 'interrupt' }));
    await settle();

    expect(events(ada.frames).some((e) => e.type === 'prompt_batch_discarded')).toBe(false);
    const stopped = events(ada.frames).find((e) => e.type === 'interrupted');
    expect(stopped !== undefined && 'displayName' in stopped && stopped.displayName).toBe('Bob');

    ada.socket.send(JSON.stringify({ kind: 'prompt', text: 'next task' }));
    await settle();
    expect(seen.at(-1)).toBe('[Ada]: next task');

    ada.socket.close();
    bob.socket.close();
  });

  it('accepts a prompt again after a stop, without waiting for a turn boundary', async () => {
    const { room, seen } = stubbedRoom();
    const qs = `room=${room.id}&token=${room.token}`;
    const ada = await connect(`${qs}&name=Ada`);
    await settle();

    ada.socket.send(JSON.stringify({ kind: 'prompt', text: 'occupy the turn' }));
    await settle();
    ada.socket.send(JSON.stringify({ kind: 'interrupt' }));
    await settle();
    ada.socket.send(JSON.stringify({ kind: 'prompt', text: 'try again' }));
    await settle();

    expect(seen).toEqual(['[Ada]: occupy the turn', '[Ada]: try again']);

    ada.socket.close();
  });
});
