/**
 * Phase 22 — the live channel for the adapters that own their tool loop
 * (OpenAI, Gemini). One round of the loop = one chat message + any number of
 * tool calls; this gives an adapter the three things it needs:
 *   - chat text as `assistant_delta`, redacted, keyed by the id the adapter
 *     will log its `assistant_message` under;
 *   - file-writing tool calls as edit previews (arguments streamed in, or the
 *     whole call at once — both go through the same `PreviewFeed`);
 *   - `abandonAll` for interrupt / error / turn end.
 *
 * TRANSIENT (I3): nothing here is logged. With no sink every method is a no-op,
 * so an adapter built without a live channel behaves exactly as before.
 */
import { PRIMARY_AGENT_ID } from '@syncode/protocol/events';
import { previewToolFor } from '@syncode/protocol/livepreview';
import { createPreviewFeed } from './liveStream.js';
import type { LiveSink } from './liveStream.js';
import { StreamRedactor } from './streamRedactor.js';

export interface AdapterLive {
  /** Begin a round's chat message; `messageId` is what its `assistant_message` will carry. */
  beginMessage(messageId: string): void;
  /** A piece of the model's chat text. */
  text(delta: string): void;
  /**
   * The round's text is complete. Releases the held tail NOW, so it precedes the
   * logged `assistant_message`; after this the message is closed and nothing more
   * is ever released for it (a late tail would be an orphan bubble).
   */
  endMessage(): void;
  /** A tool call started streaming. No-op unless it is a file-writing tool. */
  toolStart(toolUseId: string, toolName: string): void;
  toolArgs(toolUseId: string, partialJson: string): void;
  toolEnd(toolUseId: string): void;
  /** Whether a streamed preview for this call is open (so `toolEnd`/`toolWhole` can pick). */
  toolOpen(toolUseId: string): boolean;
  /** A call that arrived whole: preview it (snapshot + complete) before the gate decides. */
  toolWhole(toolUseId: string, toolName: string, args: unknown): void;
  /** Interrupt, error or turn end: nothing still in flight happened. */
  abandonAll(): void;
}

export function createAdapterLive(sink: LiveSink | undefined, maxPreviewBytes?: number): AdapterLive {
  if (sink === undefined) {
    const noop = (): void => undefined;
    return {
      beginMessage: noop,
      text: noop,
      endMessage: noop,
      toolStart: noop,
      toolArgs: noop,
      toolEnd: noop,
      toolOpen: () => false,
      toolWhole: noop,
      abandonAll: noop,
    };
  }
  // ws.ts stamps the real agent id over every frame (see `AgentDeps.live`).
  const feed = createPreviewFeed({ agentId: PRIMARY_AGENT_ID, sink, ...(maxPreviewBytes === undefined ? {} : { maxPreviewBytes }) });
  let messageId: string | null = null;
  let redactor: StreamRedactor | null = null;

  return {
    beginMessage(id) {
      messageId = id;
      redactor = new StreamRedactor();
    },
    text(delta) {
      if (messageId === null || redactor === null || delta === '') return;
      const released = redactor.push(delta);
      if (released !== '') sink({ kind: 'assistant_delta', messageId, text: released });
    },
    endMessage() {
      if (messageId !== null && redactor !== null) {
        const rest = redactor.flush();
        if (rest !== '') sink({ kind: 'assistant_delta', messageId, text: rest });
      }
      messageId = null;
      redactor = null;
    },
    toolStart(toolUseId, toolName) {
      const tool = previewToolFor(toolName);
      if (tool !== null) feed.start(toolUseId, tool);
    },
    toolArgs(toolUseId, partialJson) {
      feed.json(toolUseId, partialJson);
    },
    toolEnd(toolUseId) {
      feed.finish(toolUseId);
    },
    toolOpen(toolUseId) {
      return feed.has(toolUseId);
    },
    toolWhole(toolUseId, toolName, args) {
      const tool = previewToolFor(toolName);
      if (tool === null) return;
      feed.start(toolUseId, tool);
      feed.json(toolUseId, JSON.stringify(args ?? {}));
      feed.finish(toolUseId);
    },
    abandonAll() {
      feed.abandonAll();
      messageId = null;
      redactor = null;
    },
  };
}
