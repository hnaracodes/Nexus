import { describe, expect, it } from 'vitest';
import type { SynCodeEvent } from '@syncode/protocol/events';
import { deriveKeyRejected } from '../apiKey.js';

const base = { seq: 1, ts: 't', roomId: 'r' };
const rejected = { ...base, type: 'agent_error', message: 'x', code: 'api_key_rejected' } as SynCodeEvent;
const plainError = { ...base, type: 'agent_error', message: 'Invalid API key' } as SynCodeEvent;
const replaced = { ...base, type: 'api_key_replaced', participantId: null, displayName: null } as SynCodeEvent;

describe('deriveKeyRejected', () => {
  it('is false with no signal, and ignores error text without the structured code', () => {
    expect(deriveKeyRejected([])).toBe(false);
    expect(deriveKeyRejected([plainError])).toBe(false);
  });
  it('is true after a rejection and false again once the key is replaced', () => {
    expect(deriveKeyRejected([rejected])).toBe(true);
    expect(deriveKeyRejected([rejected, replaced])).toBe(false);
    expect(deriveKeyRejected([rejected, replaced, rejected])).toBe(true);
  });
});
