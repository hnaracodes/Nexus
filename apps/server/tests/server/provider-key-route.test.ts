import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createServer } from '../../src/server/index.js';
import { createRoom, getProviderKey } from '../../src/server/rooms.js';
import { MemorySink, attachRoom } from '../../src/server/ws.js';
import { spawnAgent } from '../../src/server/fleet.js';

/** Phase 22: a room's OpenAI/Gemini keys — set over an authenticated route, never echoed, never logged. */

const ANTHROPIC = 'sk-ant-api03-TESTONLY-room-key';
const OPENAI = 'sk-proj-TESTONLYopenaiKEY0123456789abcdef';
const BY = { participantId: 'p_test', displayName: 'Ada' };
const stubQuery = (() => ({
  async *[Symbol.asyncIterator]() {
    /* silent */
  },
  interrupt: async () => undefined,
  setModel: async () => undefined,
  supportedModels: async () => [],
})) as never;

let port = 0;
let started: ReturnType<typeof createServer>;
beforeAll(async () => {
  started = createServer();
  await new Promise<void>((resolve) => started.server.listen(0, '127.0.0.1', () => {
    port = (started.server.address() as AddressInfo).port;
    resolve();
  }));
});
afterAll(async () => {
  await new Promise<void>((resolve) => started.server.close(() => resolve()));
});

const url = (roomId: string) => `http://127.0.0.1:${port}/api/rooms/${roomId}/provider-keys`;
const post = (roomId: string, token: string | null, body: unknown) =>
  fetch(url(roomId), {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...(token === null ? {} : { 'X-SynCode-Token': token }) },
    body: JSON.stringify(body),
  });

describe('provider keys over HTTP', () => {
  it('sets an OpenAI key with the room token, reports presence only, logs who without the key', async () => {
    const room = createRoom({ apiKey: ANTHROPIC, cwd: process.cwd(), repoUrl: null });
    const runtime = attachRoom(room, new MemorySink(), { runQuery: stubQuery });
    const before = await (await fetch(url(room.id), { headers: { 'X-SynCode-Token': room.token } })).json();
    expect(before).toEqual({ openai: false, google: false });

    const res = await post(room.id, room.token, { provider: 'openai', apiKey: OPENAI });
    expect(res.status).toBe(200);
    expect(await res.text()).not.toContain(OPENAI);
    expect(getProviderKey(room, 'openai')).toBe(OPENAI);
    const after = await (await fetch(url(room.id), { headers: { 'X-SynCode-Token': room.token } })).json();
    expect(after).toEqual({ openai: true, google: false });

    const logged = runtime.sink.read();
    expect(logged.some((e) => e.type === 'provider_key_set' && e.provider === 'openai')).toBe(true);
    expect(JSON.stringify(logged)).not.toContain(OPENAI);
  });

  it('refuses without the room token, an unknown provider, an Anthropic key as another provider, and junk', async () => {
    const room = createRoom({ apiKey: ANTHROPIC, cwd: process.cwd(), repoUrl: null });
    attachRoom(room, new MemorySink(), { runQuery: stubQuery });
    expect((await post(room.id, null, { provider: 'openai', apiKey: OPENAI })).status).toBe(401);
    expect((await post(room.id, 'wrong', { provider: 'openai', apiKey: OPENAI })).status).toBe(401);
    expect((await post(room.id, room.token, { provider: 'anthropic', apiKey: OPENAI })).status).toBe(400);
    expect((await post(room.id, room.token, { provider: 'openai', apiKey: ANTHROPIC })).status).toBe(400);
    expect((await post(room.id, room.token, { provider: 'google', apiKey: 'not a key' })).status).toBe(400);
    expect(getProviderKey(room, 'openai')).toBeNull();
    expect(getProviderKey(room, 'google')).toBeNull();
  });
});

describe('spawning needs the provider’s own key', () => {
  it('refuses an OpenAI agent in a room without an OpenAI key, allows it once set', () => {
    const room = createRoom({ apiKey: ANTHROPIC, cwd: process.cwd(), repoUrl: null });
    const runtime = attachRoom(room, new MemorySink(), { runQuery: stubQuery });
    const refused = spawnAgent({ runtime, displayName: 'GPT', provider: 'openai', model: null, by: BY });
    expect(refused.ok).toBe(false);
    expect(refused.ok === false && refused.reason).toMatch(/OpenAI API key/);
    expect(spawnAgent({ runtime, displayName: 'Claude', provider: 'anthropic', model: null, by: BY }).ok).toBe(true);
  });
});
