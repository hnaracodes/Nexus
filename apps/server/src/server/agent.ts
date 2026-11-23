import { query } from '@anthropic-ai/claude-agent-sdk';
import type { CanUseTool, HookJSONOutput, PermissionResult } from '@anthropic-ai/claude-agent-sdk';
import type { SynCodeEvent, UnsequencedEvent } from '@syncode/protocol/events';
import { PRIMARY_AGENT_ID } from '@syncode/protocol/events';
import type { Room } from './rooms.js';
import { createGithubMcpServer } from './publishTool.js';
import { AsyncQueue } from './queue.js';
import { createPermissionGate } from './permissions.js';
import type { AgentRuntime, Interrupter, ModelChoice } from './runtime/types.js';
import type { Decision, PermissionGate, RequestVisibility } from './permissions.js';
import { createTurnGate } from './turnGate.js';
import { checkCommand, checkPath } from './sandbox.js';
import { buildAgentEnv } from './subprocessEnv.js';
import { claudeCodeExecutablePath } from './agentExecutable.js';
import type { Batch, PendingPrompt, Roster } from './turnGate.js';
import { toUserMessage } from './errors.js';
import { repoInstructionsSection } from './repoInstructions.js';
import { createLiveStream } from './live/liveStream.js';
import type { LiveSink } from './live/liveStream.js';

export type EmitFn = (event: UnsequencedEvent) => void;

/**
 * The Claude implementation's handle IS the provider-neutral contract — not a
 * subtype of it, not a wrapper around it. Phase 10 found that `AgentHandle`'s
 * shape was already right and only two things leaked: the SDK's `ModelInfo`
 * (now `ModelChoice`) and an assumption that `interrupt` can promise the
 * provider stopped working, which is false for Gemini. Both are documented on
 * `AgentRuntime`.
 *
 * Aliasing rather than re-declaring is what prevents the two drifting: there is
 * no second definition to forget to update.
 */
export type AgentHandle = AgentRuntime;
export type { Interrupter, ModelChoice } from './runtime/types.js';

/** Injection seam so tests can drive the loop without a live API key. */
export interface AgentDeps {
  runQuery?: typeof query;
  /** Overridable for tests. Must stay above phase-2c's 120s decision timeout. */
  idleTimeoutMs?: number;
  /**
   * The room's logged events, for state the agent's tools must derive from the
   * log rather than from memory (I3) — currently the last published commit sha.
   * Supplied by `attachRoom`, which is the only place that holds the sink.
   */
  readEvents?: () => SynCodeEvent[];
  /**
   * Phase 21: where this agent's live stream goes — chat text as it is
   * written and Edit/MultiEdit/Write calls as they are typed (transient,
   * never logged; see live/liveStream.ts). Bound per agent by ws.ts. Absent
   * (tests, older callers) means no partial messages are requested at all.
   */
  live?: LiveSink;
  /**
   * The room's approval-queue seam (phase 12, D3). When supplied, this agent's
   * gate does not start a request's timeout clock until the room's queue says
   * the request is visible — so a request sitting behind others cannot expire
   * before anyone has seen it. Absent, the gate surfaces every request
   * immediately, which is exactly the pre-fleet behaviour.
   */
  visibility?: RequestVisibility;
  /**
   * This agent's current view of its siblings, or null when it is alone —
   * phase 17d. Called fresh at EVERY turn boundary (both call sites below),
   * never cached: `turnGate.ts`'s `render` is a pure function of whatever
   * this returns, so a value going stale between two turns is the only way
   * the preamble can go stale, and it should be able to — a spawn or a stop
   * that happens mid-turn reaches the very next turn with no restart, exactly
   * as I1 requires (one `query()` for an agent's whole life; nothing here
   * ever opens a second one).
   *
   * Absent for every room that has not wired a fleet — in particular every
   * existing single-agent room, and every test above that does not inject
   * it — in which case a turn renders exactly as it did before this phase.
   * The production implementation is `fleet.ts`'s `buildRosterView`, which a
   * caller closes over its own agent id to produce.
   */
  roster?: () => Roster | null;
}

/**
 * If a submitted prompt gets no `result` message within this long, something
 * is wrong (most commonly: an invalid API key). The SDK does not always
 * surface that as a thrown error — the session can just go quiet — so relying
 * on the `catch` below alone leaves the room silently unresponsive forever.
 * Kept comfortably above phase-2c's 120s room-decision timeout so a pending
 * permission request is never mistaken for a dead agent.
 */
const DEFAULT_IDLE_TIMEOUT_MS = 150_000;

/** Why a tool call outside any turn is refused (see `turnActive` in startAgent). */
const OUTSIDE_TURN =
  'No prompt is in progress in this room, so nothing may run. SynCode refuses tool calls outside a turn.';

/**
 * The reconciliation rule (I2'). The server deliberately does not try to detect
 * whether two prompts conflict — it cannot, without an LLM, and the agent is
 * one. So it forwards both, marks who holds the driver token, and states the
 * precedence rule here. Compatible instructions are then simply all carried
 * out, with no conflict-detection code anywhere.
 */
const ROOM_SYSTEM_PROMPT = [
  'You are working in a shared session. Several people are connected to the same',
  'room and any of them may send you instructions.',
  '',
  'Prompts reach you tagged with their author, as `[Name]` or `[Name — driver]`.',
  'Sometimes several arrive together under a line saying they arrived at the same',
  'time; that means the people typed concurrently, not that they agreed in advance.',
  '',
  'Carry out every instruction that can be carried out together — that is the',
  'normal case, and you should not treat concurrent prompts as a conflict merely',
  'because they came from different people.',
  '',
  'When two instructions genuinely conflict — they cannot both be satisfied —',
  'follow the one tagged `— driver`. Then say plainly which instruction you set',
  'aside and why, so its author can re-send it or take the driver token. Never',
  'silently drop one. If no prompt in the batch is tagged as driver, say that the',
  'instructions conflict and ask the room to resolve it rather than picking one.',
  '',
  'You may also be one of several AGENTS working in this room at once, each with',
  'its own independent context and its own conversation with the people here.',
  'When that is true, a turn may open with a roster naming the others and saying',
  'which one you are. Treat it as informational, not as a guarantee: it is a',
  'snapshot from the moment this turn began, so another agent can have spawned,',
  'stopped, or changed since — never assume it is still accurate. You share the',
  'working directory with every agent named there, so a file may already differ',
  'from what you last read it as, including one you are mid-edit on. There is no',
  'channel on which to message another agent or wait for it to finish — you',
  'cannot pause a turn to coordinate. If your instructions might overlap with',
  'what a sibling is doing, say so plainly to the room and proceed on the best',
  'information you have; do not stall waiting for a coordination step that',
  'does not exist.',
].join('\n');

/**
 * The SDK's SDKUserMessage, derived from the installed signature rather than
 * restated — verified against @anthropic-ai/claude-agent-sdk 0.1.77, where
 * query() accepts `prompt: string | AsyncIterable<SDKUserMessage>`.
 */
type PromptMessage =
  Parameters<typeof query>[0]['prompt'] extends string | AsyncIterable<infer M> ? M : never;


/**
 * Returns the refusal reason when a tool input names a path or command the
 * sandbox forbids, or null when it is fine.
 *
 * Checks `file_path` as well as `path` because the Claude SDK's built-in tools
 * use the former. Fails CLOSED on the key names this system actually uses to
 * name a filesystem target: a tool that invents a third spelling is a gap, and
 * saying so here is more useful than implying completeness.
 */
function sandboxDenial(input: unknown, roomCwd: string): string | null {
  if (typeof input !== 'object' || input === null) return null;
  const record = input as Record<string, unknown>;
  for (const key of ['path', 'file_path', 'notebook_path']) {
    const value = record[key];
    if (typeof value !== 'string') continue;
    const verdict = checkPath(value, roomCwd);
    if (!verdict.allowed) return verdict.reason;
  }
  const command = record['command'];
  if (typeof command === 'string') {
    const verdict = checkCommand(command, roomCwd);
    if (!verdict.allowed) return verdict.reason;
  }
  return null;
}

export function startAgent(room: Room, emit: EmitFn, deps: AgentDeps = {}): AgentHandle {
  const runQuery = deps.runQuery ?? query;
  const idleTimeoutMs = deps.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
  const prompts = new AsyncQueue<PromptMessage>();
  const gate = createPermissionGate(
    room,
    emit,
    deps.visibility === undefined ? {} : { visibility: deps.visibility },
  );

  /**
   * Bypass detection. The SDK gives SynCode no way to know when it has skipped a
   * permission check — a bypassed tool call is byte-identical to a gated one —
   * and that is precisely how the gate came to be dead in production without a
   * single test, log line or alert noticing. So SynCode keeps its own books: every
   * tool the gate decides on is recorded here, every tool that reports a result
   * is checked against it, and a result with no decision behind it is said out
   * loud in the room and written to the append-only log.
   *
   * Both sets are per-session and unbounded in principle; in practice they are
   * bounded by the tool calls of one room's lifetime, and each entry is a short
   * id. Trimming them would risk a false alarm, which is worse than the bytes.
   */
  const gatedToolUses = new Set<string>();
  const seenToolUses = new Map<string, string>();

  /**
   * One decision per tool USE, shared by both gate seams.
   *
   * SynCode wires the gate into the SDK twice on purpose (see the options below),
   * and a future SDK may honour both. Redundancy at the seam must not become
   * redundancy at the human: without this, one tool call mints two requestIds
   * and puts two approval cards in the room. Under `firstResponseWins` those two
   * cards are decided INDEPENDENTLY, so the room could allow one and deny the
   * other for the same call — and which one governs depends on the seam the SDK
   * happens to read. It also trains people to click through duplicate cards,
   * which is the habit the whole feature exists to prevent.
   *
   * Keyed by the SDK's tool-use id, never by tool name: two `Bash` calls in one
   * turn are two decisions, and collapsing them would let a single approval
   * carry a command the room never saw. When the SDK supplies no id there is no
   * way to prove two calls are the same call, so the room is asked again —
   * prompting twice is the safe failure, silently reusing an approval is not.
   */
  const decisions = new Map<string, Promise<Decision>>();

  function decide(
    toolUseId: string | undefined,
    toolName: string,
    input: unknown,
    signal: AbortSignal,
  ): Promise<Decision> {
    if (typeof toolUseId !== 'string') return gate.request(toolName, input, signal);
    const existing = decisions.get(toolUseId);
    if (existing !== undefined) return existing;
    // Recorded here rather than in the hook, so a call gated through EITHER seam
    // counts as gated and the bypass detector below stays truthful.
    gatedToolUses.add(toolUseId);
    const pending = gate.request(toolName, input, signal, toolUseId);
    decisions.set(toolUseId, pending);
    return pending;
  }

  const turns = createTurnGate();
  // Phase 21: the model's stream, turned into previews the room watches live.
  // This module does not know its own agent id; the `live` sink ws.ts binds per
  // agent stamps the real one on every frame (server-side attribution, like
  // commitAs), so the id given here is only a placeholder that never escapes.
  const live = deps.live === undefined ? null : createLiveStream({ agentId: PRIMARY_AGENT_ID, sink: deps.live });

  // Null for a room with no GitHub binding, so a plain room simply has no
  // publish tool rather than one that fails the moment it is called.
  const githubTools = createGithubMcpServer(room, emit, deps.readEvents ?? (() => []));

  let watchdog: ReturnType<typeof setTimeout> | null = null;
  /**
   * Whether a prompt is being worked on: from a batch's delivery to its turn's
   * result (or a Stop). Every legitimate tool call happens inside a turn. The
   * bundled CLI also "warms up" its built-in subagents at startup (cli.js sends
   * each the prompt "Warmup"), and the Explore warmup can call Bash/Glob — which
   * reached the room as an approval card before anyone had asked for anything
   * (first real-model run, 2026-11-23). Outside a turn the gate refuses quietly.
   */
  let turnActive = false;

  function clearWatchdog(): void {
    if (watchdog === null) return;
    clearTimeout(watchdog);
    watchdog = null;
  }

  /**
   * One watchdog covers however many prompts are outstanding, not one per prompt.
   *
   * It measures SILENCE, not turn length: every message the session yields
   * re-arms it (see the loop below), so a long, busy turn is never called dead.
   * And a turn blocked on the room's approval is waiting on people, not dead:
   * while any request is pending, the timer re-arms instead of firing. Both
   * were false alarms before — any turn over 150s, or any slow approval, showed
   * "No response from the agent" (found watching a real browser, phase 21).
   */
  function armWatchdog(): void {
    if (watchdog !== null) return;
    watchdog = setTimeout(() => {
      watchdog = null;
      if (gate.pendingIds().length > 0) {
        armWatchdog();
        return;
      }
      emit({
        type: 'agent_error',
        message:
          `No response from the agent within ${Math.round(idleTimeoutMs / 1000)}s. ` +
          'This usually means the API key is invalid or the model is unreachable.',
      });
    }, idleTimeoutMs);
  }

  /**
   * The single path from the turn gate to the agent. Three call sites reach it
   * — a prompt into an idle room, a batch released at a turn boundary, and
   * nothing else — so the watchdog and the delivery event cannot drift apart.
   *
   * The watchdog is armed HERE, not in submit(). Arming it at submit would
   * start the 150s dead-agent timer on a prompt that is merely queued behind a
   * healthy long turn, and a slow-but-working agent would trip a spurious
   * "No response from the agent" error.
   */
  function deliver(batch: Batch, priority?: 'next'): void {
    turnActive = true;
    armWatchdog();
    emit({
      type: 'prompt_batch_delivered',
      promptSeqs: batch.promptSeqs,
      driverId: room.driverId,
    });
    prompts.push({
      type: 'user',
      message: { role: 'user', content: batch.text },
      parent_tool_use_id: null,
      session_id: room.id,
      // Phase 22 steering: 'next' folds a mid-turn message into the running
      // turn at its next step (measured with the real model on SDK 0.3.330:
      // the agent changed course after its current tool call, in one turn).
      ...(priority === undefined ? {} : { priority }),
    } as PromptMessage);
  }

  // Exactly one query() call for this room, for the room's whole lifetime (I1).
  const session = runQuery({
    prompt: prompts,
    options: {
      cwd: room.cwd,
      // Phase 21: stream_event messages carry the model's output as it is
      // generated — chat text and tool-call arguments — for live previews.
      // Requested only when someone is listening.
      ...(live === null ? {} : { includePartialMessages: true }),
      // The Claude Code preset plus our room rules, so the model gets Claude
      // Code's own tool guidance and not only the tools. (The old bare-string /
      // omitted form REPLACED the preset entirely: sdk.mjs query() maps an
      // omitted prompt to customSystemPrompt = "" and a string to the custom
      // slot; only `type: 'preset'` keeps the default and uses `append`. Shape:
      // runtimeTypes.d.ts:538-542.) The repo's CLAUDE.md is appended by us,
      // jailed and capped (repoInstructions.ts). The key is never in here (I4).
      systemPrompt: {
        type: 'preset' as const,
        preset: 'claude_code' as const,
        append: ROOM_SYSTEM_PROMPT + repoInstructionsSection(room.cwd),
      },
      // Explicitly NO filesystem settings. A repo's .claude/settings.json can
      // define hooks (shell commands) that would run outside the approval gate.
      // The SDK default when omitted is also none (runtimeTypes.d.ts:499-507),
      // but the safety property is pinned here and by a test.
      settingSources: [],
      // The publish tool. Registered here so it reaches the agent through the
      // SAME canUseTool gate as Bash or Write — pushing to someone's repository
      // is precisely what the room's four-eyes approval exists for, and routing
      // it this way needed no change to permissions.ts at all.
      ...(githubTools === null ? {} : { mcpServers: { nexus_github: githubTools } }),
      // The key is read here and nowhere else. It is never stored on anything
      // we serialize, never logged, never sent over the wire (I4).
      /**
       * An ALLOW-LIST, not the whole server environment (phase 15).
       *
       * This line used to be `{ ...process.env, ANTHROPIC_API_KEY: ... }`,
       * which handed the agent every variable this process holds — and a
       * participant can ask the agent to run `printenv`. The mitigation until
       * now was `github.ts` deleting its own secrets at import, which covers
       * exactly the secrets somebody remembered to delete. `buildAgentEnv`
       * inverts that: the next deployment secret is dropped because it was
       * never allowed, not because it matched a pattern.
       */
      /**
       * SDK 0.3.x runs Claude Code as a native binary (agentExecutable.ts):
       * pointed at explicitly so a packaged desktop app runs the copy unpacked
       * from app.asar. Undefined (not installed) leaves the SDK's own lookup.
       */
      ...((): { pathToClaudeCodeExecutable?: string } => {
        const binary = claudeCodeExecutablePath();
        return binary === undefined ? {} : { pathToClaudeCodeExecutable: binary };
      })(),
      /**
       * Manual approval, pinned. In SDK 0.3.x an OMITTED permissionMode no
       * longer means 'default': Claude Code picks a mode as for `claude -p`,
       * which may be 'auto' — a model classifier that can approve a call before
       * `canUseTool` is ever consulted. The PreToolUse hook below still gates
       * every call, but the room's second seam must not silently go unreliable.
       */
      permissionMode: 'default',
      env: buildAgentEnv(process.env, room.getApiKey()),
      /**
       * THE GATE. Not `canUseTool` — a PreToolUse hook.
       *
       * `canUseTool` below is retained, but it is NOT what enforces four-eyes
       * approval any more, because on the installed SDK it is never called.
       * Verified live against a real agent on 2026-08-31: with `canUseTool`
       * wired exactly as it is below and `Bash` absent from AUTO_APPROVE, a
       * room's agent ran `Bash` to completion and emitted `tool_start` /
       * `tool_result` with NO `permission_requested` event. The gate was
       * silently dead, and nothing in the SDK says so — there is no warning, no
       * stderr line, no flag. Reading the SDK bundle explains it: `canUseTool`
       * is the LAST step of the permission pipeline and is skipped whenever an
       * earlier step allows.
       *
       * A PreToolUse hook runs BEFORE that pipeline, and its `deny` holds even
       * under `permissionMode: 'bypassPermissions'` — verified live in the same
       * session. Hook sources also merge additively, so nothing a user-supplied
       * agent config can carry removes this one.
       *
       * Both paths funnel into the SAME `gate` through `decide()`, so approval
       * semantics, the event log and the UI are unchanged whichever one the SDK
       * decides to call — and if a future SDK honours BOTH, `decide()` shares
       * one decision per tool-use id so the room is still asked exactly once.
       */
      hooks: {
        PreToolUse: [
          {
            hooks: [
              async (hookInput, toolUseId, hookOptions): Promise<HookJSONOutput> => {
                const toolName =
                  typeof (hookInput as { tool_name?: unknown }).tool_name === 'string'
                    ? ((hookInput as { tool_name: string }).tool_name)
                    : 'unknown';
                const toolInput = (hookInput as { tool_input?: unknown }).tool_input;

                /**
                 * THE SANDBOX RUNS BEFORE THE ROOM IS ASKED (phase 15), for
                 * the same reason it does in `dispatchToolCall`: a denied path
                 * must produce no card and no vote, because a boundary four
                 * people can agree to cross is not a boundary.
                 *
                 * The SDK's own tools spell their target `file_path`, not
                 * `path` — Read, Write and Edit all use it — so both spellings
                 * are checked. SynCode's provider-neutral tools use `path` and
                 * are covered at the other choke point; a tool reachable
                 * through both is checked twice, which is harmless and cheaper
                 * than reasoning about which one applies.
                 */
                // Outside a turn nothing runs, and the room is not asked:
                // no card, no log entry (see `turnActive`).
                if (!turnActive) {
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: OUTSIDE_TURN,
                    },
                  };
                }
                const sandboxed = sandboxDenial(toolInput, room.cwd);
                if (sandboxed !== null) {
                  return {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      permissionDecision: 'deny',
                      permissionDecisionReason: sandboxed,
                    },
                  };
                }

                const decision = await decide(toolUseId, toolName, toolInput, hookOptions.signal);
                return {
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse',
                    permissionDecision: decision.decision === 'allow' ? 'allow' : 'deny',
                    permissionDecisionReason:
                      decision.reason ??
                      (decision.decision === 'allow'
                        ? 'Approved in the room.'
                        : `The room denied ${toolName}. Explain what you were trying to do and propose an alternative.`),
                  },
                };
              },
            ],
          },
        ],
      },
      canUseTool: (async (toolName, input, options): Promise<PermissionResult> => {
        // options: { signal: AbortSignal; suggestions?: PermissionUpdate[];
        //            blockedPath?: string; decisionReason?: string; toolUseID?: string }
        // The sandbox runs here TOO, and this is not belt-and-braces.
        //
        // This repo's whole reason for keeping two gate seams is that the SDK
        // decides which one it honours, and it has changed its mind before —
        // `canUseTool` was silently dead in production for a whole phase. A
        // sandbox check on only the hook would therefore be a boundary that
        // holds exactly as long as the SDK keeps preferring the hook, which is
        // not a property anyone can rely on. Both seams enforce it, for the
        // same reason both route through `decide`.
        if (!turnActive) return { behavior: 'deny', message: OUTSIDE_TURN };
        const sandboxed = sandboxDenial(input, room.cwd);
        if (sandboxed !== null) {
          return { behavior: 'deny', message: sandboxed };
        }

        // Routed through `decide`, not `gate.request`, so that if a future SDK
        // honours BOTH seams the room is still asked exactly once per call.
        const decision = await decide(
          (options as { toolUseID?: string }).toolUseID,
          toolName,
          input,
          options.signal,
        );
        return decision.decision === 'allow'
          ? { behavior: 'allow', updatedInput: input }
          : {
              behavior: 'deny',
              message:
                decision.reason ??
                `The room denied ${toolName}. Explain what you were trying to do and propose an alternative.`,
              // Unset on purpose: a denial with guidance should let the model
              // adapt and continue. `interrupt: true` would halt the session.
            };
      }) satisfies CanUseTool,
    },
  });

  void (async () => {
    try {
      for await (const message of session) {
        // Any output is a sign of life: restart the silence clock mid-turn.
        if (watchdog !== null) {
          clearWatchdog();
          armWatchdog();
        }
        live?.onSdkMessage(message);
        const events = translate(message);
        for (const event of events) {
          if (event.type === 'tool_start') seenToolUses.set(event.toolUseId, event.toolName);
          emit(event);
          if (event.type !== 'tool_result') continue;
          // Deferred to the RESULT, not the start: the SDK emits the assistant
          // message carrying `tool_use` before it runs the hook, so checking at
          // tool_start would flag every ordinary call. A result whose tool_use
          // was never seen at all is malformed input, not a bypass — alarming on
          // that would cry wolf and train people to ignore the alarm that counts.
          const toolName = seenToolUses.get(event.toolUseId);
          // The call is over, so its shared decision can go. `gatedToolUses`
          // deliberately does NOT get the same treatment: it is the bypass
          // detector's evidence, and forgetting it would make a late or repeated
          // result look ungoverned.
          decisions.delete(event.toolUseId);
          if (toolName === undefined || gatedToolUses.has(event.toolUseId)) continue;
          emit({
            type: 'agent_error',
            message:
              `SECURITY: ${toolName} ran without passing the room's approval gate. ` +
              'The agent SDK executed a tool without consulting SynCode. Treat anything ' +
              'this room did since as ungoverned, and report this — it means the gate ' +
              'is not enforcing.',
          });
        }
        if (events.some((event) => event.type === 'agent_idle')) {
          // A turn's end: anything still being typed was never finished.
          live?.abandonAll();
          clearWatchdog();
          // Phase 22: a steered message that missed the running turn starts
          // another one by itself. The SDK says so (queued_turn_count > 0):
          // stay in-turn, so that turn's tools still reach the room's gate.
          const queued = (message as { queued_turn_count?: unknown }).queued_turn_count;
          if (typeof queued === 'number' && queued > 0) {
            armWatchdog();
            continue;
          }
          // The turn boundary. Anything typed while that turn ran goes now,
          // as one batch, and re-arms the watchdog via deliver().
          const next = turns.onIdle(deps.roster?.() ?? null);
          if (next !== null) deliver(next);
          else turnActive = false;
        }
      }
    } catch (error) {
      clearWatchdog();
      emit({ type: 'agent_error', message: scrub(toUserMessage(error), room.getApiKey()) });
    }
  })();

  return {
    submit(prompt: PendingPrompt): void {
      const batch = turns.submit(prompt, deps.roster?.() ?? null);
      if (batch !== null) {
        deliver(batch);
        return;
      }
      // Phase 22: the agent is mid-turn. Anyone may steer it (the user's
      // decision): the message is admitted, ordered and attributed as always
      // (I2'), logged as delivered, and reaches the agent NOW rather than
      // waiting for the turn to end.
      const steer = turns.steer();
      if (steer !== null) deliver(steer, 'next');
    },
    async interrupt(by: Interrupter): Promise<void> {
      clearWatchdog();
      // Stop means the edit being typed will not happen: take it off screens now
      // rather than waiting for the SDK's `result`.
      live?.abandonAll();
      // And nothing new may start until someone prompts again.
      turnActive = false;
      // Drain BEFORE awaiting: session.interrupt() makes the SDK emit `result`,
      // which yields agent_idle, which would otherwise flush the very buffer we
      // are trying to cancel. Confirmed from sdk.mjs:8341 — interrupt() is a
      // side-channel control request and does not clear anything queued.
      //
      // Discarding rather than preserving is deliberate: Stop should mean stop.
      // It is recoverable because the text is already in the log (I3), so the
      // client can offer one-click resend.
      const dropped = turns.discard();
      if (dropped.length > 0) {
        emit({
          type: 'prompt_batch_discarded',
          promptSeqs: dropped,
          byParticipantId: by.participantId,
          byDisplayName: by.displayName,
        });
      }
      await session.interrupt();
    },
    stop(): void {
      clearWatchdog();
      prompts.close();
    },
    async setModel(model: string | null): Promise<void> {
      // `session.setModel` is "Only available in streaming input mode"
      // (runtimeTypes.d.ts:111) — SynCode qualifies, since it feeds an
      // async-iterable prompt (the `prompts` queue above), never a bare string.
      await session.setModel(model ?? undefined);
    },
    listModels(): Promise<ModelChoice[]> {
      return session.supportedModels();
    },
    gate,
  };
}

/** A tool_result's `content` is a string or an array of content blocks. */
export function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  if (!Array.isArray(content)) return jsonFallback(content);
  return content
    .map((raw) => {
      const blk = raw as Record<string, unknown> | null;
      if (typeof blk !== 'object' || blk === null) return jsonFallback(raw);
      if (blk['type'] === 'text' && typeof blk['text'] === 'string') return blk['text'];
      if (blk['type'] === 'image') return '[image]';
      return jsonFallback(blk);
    })
    .join('\n');
}

function jsonFallback(v: unknown): string {
  try {
    return (JSON.stringify(v) ?? String(v)).slice(0, 200);
  } catch {
    return String(v);
  }
}

/**
 * Translate one SDK message into zero or more logged events. Streaming text
 * deltas produce NO event — they are broadcast as transient frames elsewhere.
 */
export function translate(message: unknown): UnsequencedEvent[] {
  if (typeof message !== 'object' || message === null) return [];
  const m = message as Record<string, unknown>;
  const events: UnsequencedEvent[] = [];

  // Phase 13, D4: a subagent is visible or it is a hole. `parent_tool_use_id`
  // sits beside `message`, not inside it — verified against the installed SDK
  // (coreTypes.d.ts: SDKAssistantMessage, SDKUserMessageContent) — and is
  // REQUIRED there, `null` at the top level. It is never written onto the
  // logged event as `null`: protocol v3's own doc comment makes absent MEAN
  // "top level", so materialising a `null` default for every ordinary message
  // would be a no-op that still touches the object — exactly the kind of
  // quiet rewrite I3 rules out. Spread it in only when there is a real id.
  if (m['type'] === 'assistant') {
    const inner = m['message'] as { id?: string; content?: unknown[] } | undefined;
    const messageId = typeof inner?.id === 'string' ? inner.id : 'msg_unknown';
    const parentToolUseId = m['parent_tool_use_id'];
    const parent: { parentToolUseId?: string } =
      typeof parentToolUseId === 'string' ? { parentToolUseId } : {};
    for (const block of inner?.content ?? []) {
      const b = block as Record<string, unknown>;
      if (b['type'] === 'text' && typeof b['text'] === 'string') {
        events.push({ type: 'assistant_message', messageId, text: b['text'], ...parent });
      }
      if (b['type'] === 'tool_use') {
        events.push({
          type: 'tool_start',
          toolUseId: String(b['id']),
          toolName: String(b['name']),
          input: b['input'],
          ...parent,
        });
      }
    }
  }

  if (m['type'] === 'user') {
    const inner = m['message'] as { content?: unknown[] } | undefined;
    const parentToolUseId = m['parent_tool_use_id'];
    const parent: { parentToolUseId?: string } =
      typeof parentToolUseId === 'string' ? { parentToolUseId } : {};
    for (const block of inner?.content ?? []) {
      const b = block as Record<string, unknown>;
      if (b['type'] !== 'tool_result') continue;
      events.push({
        type: 'tool_result',
        toolUseId: String(b['tool_use_id']),
        toolName: '',
        isError: b['is_error'] === true,
        output: toolResultText(b['content']).slice(0, 4000),
        ...parent,
      });
    }
  }

  if (m['type'] === 'result') {
    // `modelUsage` is present on both result subtypes (coreTypes.d.ts:451
    // success, :467 error), so this single check covers both — but it is read
    // through a runtime guard regardless, since `translate` takes `unknown`
    // and must never throw on a shape a future SDK version narrows away.
    const modelUsage = m['modelUsage'];
    if (typeof modelUsage === 'object' && modelUsage !== null) {
      for (const [model, usage] of Object.entries(modelUsage as Record<string, unknown>)) {
        if (typeof usage !== 'object' || usage === null) continue;
        const u = usage as Record<string, unknown>;
        events.push({
          type: 'context_usage',
          model,
          inputTokens: typeof u['inputTokens'] === 'number' ? u['inputTokens'] : 0,
          outputTokens: typeof u['outputTokens'] === 'number' ? u['outputTokens'] : 0,
          cacheReadInputTokens:
            typeof u['cacheReadInputTokens'] === 'number' ? u['cacheReadInputTokens'] : 0,
          cacheCreationInputTokens:
            typeof u['cacheCreationInputTokens'] === 'number' ? u['cacheCreationInputTokens'] : 0,
          contextWindow: typeof u['contextWindow'] === 'number' ? u['contextWindow'] : 0,
          compactedFromTokens: null,
        });
      }
    }
    // agent_idle is pushed AFTER the usage events, so a client that treats
    // agent_idle as "the turn is fully described" never observes a partial
    // picture of the turn it just ended.
    events.push({ type: 'agent_idle' });
  }

  if (m['type'] === 'system' && m['subtype'] === 'compact_boundary') {
    const meta = m['compact_metadata'];
    if (typeof meta === 'object' && meta !== null) {
      const cm = meta as Record<string, unknown>;
      events.push({
        type: 'context_usage',
        model: null,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadInputTokens: 0,
        cacheCreationInputTokens: 0,
        contextWindow: 0,
        compactedFromTokens: typeof cm['pre_tokens'] === 'number' ? cm['pre_tokens'] : 0,
      });
    }
  }

  return events;
}

/** Last line of defence for I4 — the key must not survive into an error event. */
function scrub(text: string, apiKey: string): string {
  return text
    .split(apiKey)
    .join('[REDACTED_API_KEY]')
    .replace(/sk-ant-[\w-]+/g, '[REDACTED_API_KEY]');
}
