import type { SynCodeEvent } from '@syncode/protocol/events';

/**
 * True while the room's API key is known to be bad: the server logged an
 * `agent_error` with `code: 'api_key_rejected'` and nobody has since logged
 * `api_key_replaced`. Derived from the log (I3), so a late joiner and a
 * replayed room agree. A structured code, never a match on message text.
 */
export function deriveKeyRejected(events: readonly SynCodeEvent[]): boolean {
  let rejected = false;
  for (const event of events) {
    if (event.type === 'agent_error' && event.code === 'api_key_rejected') rejected = true;
    else if (event.type === 'api_key_replaced') rejected = false;
  }
  return rejected;
}
