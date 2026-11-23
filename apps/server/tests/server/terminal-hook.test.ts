import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import type { ServerFrame } from '@syncode/protocol/wire';
import { createServer, listenForRelay } from '../../src/server/index.js';
import type { RelayListener } from '../../src/server/index.js';
import { createRoom } from '../../src/server/rooms.js';
import type { Room } from '../../src/server/rooms.js';
import { attachRoom } from '../../src/server/ws.js';
import type { PtyFactory } from '../../src/server/terminals.js';

/** Phase 22: Claude Code in the room's terminal reports its edits; the room watches. */

const KEY = 'sk-ant-api03-TESTONLY-not-a-real-key';
const opened: { env?: Record<string, string>; pathPrefix?: string }[] = [];
const quietShell: PtyFactory = (options) => {
  opened.push({ ...(options.env === undefined ? {} : { env: options.env }), ...(options.pathPrefix === undefined ? {} : { pathPrefix: options.pathPrefix }) });
  return { onData: () => undefined, onExit: () => undefined, write: () => undefined, resize: () => undefined, kill: () => undefined };
};

let started: ReturnType<typeof createServer>;
let port = 0;
let relaySocket: RelayListener;
beforeAll(async () => {
  started = createServer({ terminals: quietShell });
  port = await new Promise<number>((resolve) => started.server.listen(0, '127.0.0.1', () => resolve((started.server.address() as AddressInfo).port)));
  relaySocket = await listenForRelay(started.server);
});
afterAll(async () => {
  await relaySocket.close();
  started.server.closeAllConnections();
  await new Promise<void>((resolve) => started.server.close(() => resolve()));
});

function stubbedRoom(): Room {
  const room = createRoom({ apiKey: KEY, cwd: process.cwd(), repoUrl: null });
  attachRoom(room, undefined, {
    runQuery: (() => ({ async *[Symbol.asyncIterator]() {}, interrupt: async () => undefined, setModel: async () => undefined, supportedModels: async () => [] })) as never,
  });
  return room;
}
async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 3000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 10));
  }
}
const post = (url: string, token: string | undefined, body: unknown) =>
  fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token === undefined ? {} : { 'X-SynCode-Hook': token }) }, body: JSON.stringify(body) });

const FILE = `${process.cwd()}/src/a.ts`;
const pre = { hook_event_name: 'PreToolUse', tool_name: 'Edit', tool_use_id: 'toolu_t1', session_id: 's', cwd: process.cwd(), tool_input: { file_path: FILE, old_string: 'x = 1', new_string: 'x = 2' } };

describe('terminal Claude reports its edits to the room (watch only)', () => {
  it('a terminal gets the hook address, secret and wrapper; reported edits reach the room and land', async () => {
    const room = stubbedRoom();
    const frames: ServerFrame[] = [];
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?room=${room.id}&token=${room.token}&name=Ada`);
    ws.on('message', (d) => frames.push(JSON.parse(String(d)) as ServerFrame));
    await new Promise((r) => ws.on('open', r));
    await until(() => frames.some((f) => f.kind === 'replay_complete'), 'replay');
    ws.send(JSON.stringify({ kind: 'term_open', cols: 80, rows: 24 }));
    await until(() => opened.length > 0, 'a terminal to open');
    const env = opened.at(-1)!.env!;
    expect(env['SYNCODE_HOOK_URL']).toBe(`http://127.0.0.1:${port}/api/rooms/${encodeURIComponent(room.id)}/terminal-hook`);
    expect(env['SYNCODE_HOOK_TOKEN']).toMatch(/^[0-9a-f]{64}$/);
    expect(env['SYNCODE_CLAUDE_SETTINGS']).toMatch(/syncode-claude-settings\.json$/);
    expect(opened.at(-1)!.pathPrefix).toBeTruthy();
    expect(frames.find((f) => f.kind === 'terminals')).toMatchObject({ claudeWatch: true });

    const url = env['SYNCODE_HOOK_URL']!;
    const token = env['SYNCODE_HOOK_TOKEN']!;
    expect((await post(url, token, pre)).status).toBe(200);
    await until(() => frames.some((f) => f.kind === 'edit_preview'), 'the ghost');
    expect(frames.find((f) => f.kind === 'edit_preview')).toMatchObject({ preview: { toolUseId: 'term_toolu_t1', origin: 'terminal', agentId: 'terminal', path: FILE } });

    expect((await post(url, token, { ...pre, hook_event_name: 'PostToolUse', tool_response: {} })).status).toBe(200);
    await until(() => frames.some((f) => f.kind === 'edit_preview_end'), 'applied');
    expect(frames.find((f) => f.kind === 'edit_preview_end')).toMatchObject({ toolUseId: 'term_toolu_t1', reason: 'applied' });
    ws.close();
  });

  it('refuses a wrong or missing secret, and anything not from this machine', async () => {
    const room = stubbedRoom();
    const url = `http://127.0.0.1:${port}/api/rooms/${room.id}/terminal-hook`;
    // No terminal opened yet, so this room has no secret at all.
    expect((await post(url, 'a'.repeat(64), pre)).status).toBe(401);
    expect((await post(url, undefined, pre)).status).toBe(401);
    // Over the relay's private socket — how a web guest arrives — the peer is not loopback.
    const status = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify(pre);
      const req = httpRequest({ socketPath: relaySocket.socketPath, method: 'POST', path: `/api/rooms/${room.id}/terminal-hook`, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) } }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('error', reject);
      req.end(body);
    });
    expect(status).toBe(403);
  });
});
