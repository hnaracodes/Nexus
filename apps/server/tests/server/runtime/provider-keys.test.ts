import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UnsequencedEvent } from '@syncode/protocol/events';

/**
 * Each provider gets ITS OWN key. Before this, an OpenAI or Gemini agent in a
 * room built its client from `room.getApiKey()` — the room's ANTHROPIC key —
 * and so sent it to OpenAI/Google (found in the phase-22 OpenAI live run).
 * The SDK constructors are mocked so the test sees exactly what key each gets.
 */
const seen = vi.hoisted(() => ({ openai: [] as string[], google: [] as string[] }));

vi.mock('openai', () => ({
  default: class {
    responses = {
      create: async () => {
        throw new Error('mock openai: no network in tests');
      },
    };
    constructor(opts: { apiKey: string }) {
      seen.openai.push(opts.apiKey);
    }
  },
}));
vi.mock('@google/genai', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  GoogleGenAI: class {
    models = {
      generateContentStream: async () => {
        throw new Error('mock gemini: no network in tests');
      },
    };
    constructor(opts: { apiKey: string }) {
      seen.google.push(opts.apiKey);
    }
  },
}));

const { startOpenAiAgent } = await import('../../../src/server/runtime/openai.js');
const { startGeminiAgent } = await import('../../../src/server/runtime/gemini.js');
const { __resetRooms, createRoom, getProviderKey, setProviderKey } = await import('../../../src/server/rooms.js');

const ANTHROPIC = 'sk-ant-api03-TESTONLY-the-rooms-anthropic-key';
const OPENAI = 'sk-proj-TESTONLY-openai-key-0123456789';
const GOOGLE = 'AIzaTESTONLY-google-key-0123456789abcd';

beforeEach(() => {
  __resetRooms();
  seen.openai.length = 0;
  seen.google.length = 0;
});

const prompt = { seq: 1, displayName: 'Ada', text: 'hello', wasDriver: true };
const settle = () => new Promise((resolve) => setTimeout(resolve, 50));

describe('provider keys never cross providers', () => {
  it('the room key is the Anthropic key; OpenAI and Google have none until set', () => {
    const room = createRoom({ apiKey: ANTHROPIC, cwd: process.cwd(), repoUrl: null });
    expect(getProviderKey(room, 'anthropic')).toBe(ANTHROPIC);
    expect(getProviderKey(room, 'openai')).toBeNull();
    expect(getProviderKey(room, 'google')).toBeNull();
    setProviderKey(room, 'openai', OPENAI);
    expect(getProviderKey(room, 'openai')).toBe(OPENAI);
    expect(getProviderKey(room, 'google')).toBeNull();
  });

  it('an OpenAI agent with no OpenAI key never builds a client with the Anthropic key, and says what is missing', async () => {
    const room = createRoom({ apiKey: ANTHROPIC, cwd: process.cwd(), repoUrl: null });
    const events: UnsequencedEvent[] = [];
    startOpenAiAgent(room, (e) => events.push(e)).submit(prompt);
    await settle();
    expect(seen.openai).not.toContain(ANTHROPIC);
    const error = events.find((e) => e.type === 'agent_error');
    expect(error && 'message' in error ? error.message : '').toMatch(/OpenAI API key/);
    expect(JSON.stringify(events)).not.toContain(ANTHROPIC);
  });

  it('once the room has an OpenAI key, the OpenAI client gets THAT key (positive case)', async () => {
    const room = createRoom({ apiKey: ANTHROPIC, cwd: process.cwd(), repoUrl: null });
    setProviderKey(room, 'openai', OPENAI);
    startOpenAiAgent(room, () => undefined).submit(prompt);
    await settle();
    expect(seen.openai).toEqual([OPENAI]);
  });

  it('a Gemini agent likewise: never the Anthropic key; its own key once set', async () => {
    const room = createRoom({ apiKey: ANTHROPIC, cwd: process.cwd(), repoUrl: null });
    const events: UnsequencedEvent[] = [];
    startGeminiAgent(room, (e) => events.push(e)).submit(prompt);
    await settle();
    expect(seen.google).not.toContain(ANTHROPIC);
    const error = events.find((e) => e.type === 'agent_error');
    expect(error && 'message' in error ? error.message : '').toMatch(/Gemini \(Google\) API key/);

    setProviderKey(room, 'google', GOOGLE);
    startGeminiAgent(room, () => undefined).submit(prompt);
    await settle();
    expect(seen.google).toEqual([GOOGLE]);
  });
});
