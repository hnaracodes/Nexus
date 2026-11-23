import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { createServer } from '../../src/server/index.js';
import { createRoom } from '../../src/server/rooms.js';
import type { Room } from '../../src/server/rooms.js';
import { attachRoom, getRuntime } from '../../src/server/ws.js';

/**
 * Fixing a WRONG key from inside the room. Allowed only while the key is
 * demonstrably bad (the provider refused it, it never worked); refused for a
 * working room; the new key must reach the new agent's env; the old session is
 * closed before the new one starts (I1); no key appears in any event or frame
 * (I4).
 */

const OLD = 'sk-ant-api03-OLDOLDOLDOLDOLDOLD-bad';
const NEW = 'sk-ant-api03-NEWNEWNEWNEWNEWNEW-good';

let port = 0;
let started: ReturnType<typeof createServer>;

beforeAll(async () => {
  started = createServer();
  await new Promise<void>((resolve) => {
    started.server.listen(0, '127.0.0.1', () => {
      port = (started.server.address() as AddressInfo).port;
      resolve();
    });
  });
});
afterAll(async () => {
  await new Promise<void>((resolve) => started.server.close(() => resolve()));
});

type Script = 'auth_fail' | 'works' | 'silent';

interface Call {
  key: string | undefined;
  prompt: AsyncIterable<unknown>;
}

type QueryArgs = { prompt: AsyncIterable<unknown>; options: { env?: Record<string, string> } };

function assistant(text: string) {
  return { type: 'assistant', message: { id: 'm1', content: [{ type: 'text', text }] }, parent_tool_use_id: null };
}

function fakeSession(messages: unknown[]) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const m of messages) yield m;
      // Then idle forever-ish: a healthy session waits for the next prompt.
    },
    interrupt: async () => undefined,
    setModel: async () => undefined,
    supportedModels: async () => [],
  };
}

/** A fake `query()`: records the env it was started with, then plays a script. */
function fakeQuery(scripts: Script[], calls: Call[]) {
  return ((args: QueryArgs) => {
    const script = scripts[calls.length] ?? 'silent';
    calls.push({ key: args.options.env?.['ANTHROPIC_API_KEY'], prompt: args.prompt });
    if (script === 'auth_fail') {
      return fakeSession([assistant('Invalid API key · Fix external API key'), { type: 'result', subtype: 'success' }]);
    }
    if (script === 'works') {
      return fakeSession([assistant('Hello, here is your answer.'), { type: 'result', subtype: 'success' }]);
    }
    return fakeSession([]);
  }) as never;
}

function roomWith(scripts: Script[]): { room: Room; calls: Call[] } {
  const calls: Call[] = [];
  const room = createRoom({ apiKey: OLD, cwd: process.cwd(), repoUrl: null });
  attachRoom(room, undefined, { runQuery: fakeQuery(scripts, calls) });
  return { room, calls };
}

async function until(check: () => boolean, what: string): Promise<void> {
  for (let i = 0; i < 300; i += 1) {
    if (check()) return;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${what}`);
}

function post(room: Room, token: string | null, apiKey: string): Promise<Response> {
  return fetch(`http://127.0.0.1:${port}/api/rooms/${room.id}/key`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token === null ? {} : { 'X-SynCode-Token': token }) },
    body: JSON.stringify({ apiKey }),
  });
}

const rejected = (room: Room): boolean =>
  getRuntime(room.id)!
    .sink.read()
    .some((e) => e.type === 'agent_error' && (e as { code?: string }).code === 'api_key_rejected');

const loggedTypes = (room: Room): string[] =>
  getRuntime(room.id)!
    .sink.read()
    .map((e) => e.type);

describe('replacing a rejected API key from inside the room', () => {
  it('is allowed after an auth failure, restarts the agent on the new key, and never leaks a key', async () => {
    const { room, calls } = roomWith(['auth_fail', 'silent']);
    const runtime = getRuntime(room.id)!;
    const frames: string[] = [];
    const socket = new WebSocket(`ws://127.0.0.1:${port}/ws?room=${room.id}&token=${room.token}&name=ann`);
    socket.on('message', (d) => frames.push(String(d)));
    await new Promise<void>((resolve, reject) => {
      socket.on('open', () => resolve());
      socket.on('error', reject);
    });
    await until(() => rejected(room), 'the api_key_rejected error');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.key).toBe(OLD);
    const oldInput = calls[0]!.prompt[Symbol.asyncIterator]();

    const res = await post(room, room.token, NEW);
    expect(res.status).toBe(200);

    // Exactly one new session, started with the NEW key.
    expect(calls).toHaveLength(2);
    expect(calls[1]!.key).toBe(NEW);
    // I1: the old session's input was closed; one agent in the map.
    await expect(oldInput.next()).resolves.toMatchObject({ done: true });
    expect(runtime.agents.size).toBe(1);

    expect(loggedTypes(room)).toContain('api_key_replaced');
    await until(() => frames.some((f) => f.includes('api_key_replaced')), 'the broadcast');
    for (const blob of [JSON.stringify(runtime.sink.read()), frames.join('\n')]) {
      expect(blob).not.toContain(OLD);
      expect(blob).not.toContain(NEW);
    }
    // The replacement is itself unproven, so a second swap is refused until it
    // is shown bad too.
    expect((await post(room, room.token, OLD)).status).toBe(409);
    socket.close();
  });

  it('refuses a room whose key has worked', async () => {
    const { room, calls } = roomWith(['works']);
    const runtime = getRuntime(room.id)!;
    await until(() => runtime.sink.read().some((e) => e.type === 'agent_idle'), 'a successful turn');
    const res = await post(room, room.token, NEW);
    expect(res.status).toBe(409);
    expect(calls).toHaveLength(1);
    expect(loggedTypes(room)).not.toContain('api_key_replaced');
  });

  it('refuses a room whose key has not been shown bad', async () => {
    const { room, calls } = roomWith(['silent']);
    const res = await post(room, room.token, NEW);
    expect(res.status).toBe(409);
    expect(calls).toHaveLength(1);
  });

  it('refuses without the room token, even for a rejected key', async () => {
    const { room, calls } = roomWith(['auth_fail']);
    await until(() => rejected(room), 'rejection');
    expect((await post(room, null, NEW)).status).toBe(401);
    expect((await post(room, 'wrong-token', NEW)).status).toBe(401);
    expect(calls).toHaveLength(1);
  });

  it('does not let a model that merely talks about a 401 look like a bad key', async () => {
    const room = createRoom({ apiKey: OLD, cwd: process.cwd(), repoUrl: null });
    attachRoom(room, undefined, {
      runQuery: (() =>
        fakeSession([
          assistant('Your handler returns 401 Unauthorized; the invalid api key check is in auth.ts.'),
          { type: 'result', subtype: 'success' },
        ])) as never,
    });
    const runtime = getRuntime(room.id)!;
    await until(() => runtime.sink.read().some((e) => e.type === 'agent_idle'), 'the turn');
    expect(rejected(room)).toBe(false);
    expect((await post(room, room.token, NEW)).status).toBe(409);
  });
});
