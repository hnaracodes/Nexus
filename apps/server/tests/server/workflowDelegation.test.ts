/**
 * Phase 22 unit 6: "delegates to" edges. Pipeline semantics stay as they were;
 * a lead with helpers runs as ONE agent whose SDK `agents` option is built
 * through `parseAgentConfig`.
 */
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parseAgentConfig } from '../../src/server/agentConfig.js';
import type { AgentConfig } from '../../src/server/agentConfig.js';
import { parseCrew } from '../../src/server/configStore.js';
import { createRoom } from '../../src/server/rooms.js';
import { MemorySink, __resetRuntimes, attachRoom } from '../../src/server/ws.js';
import { buildSubagents, subagentKey, withSubagents } from '../../src/server/workflowAgents.js';
import { delegationProblems } from '../../src/server/workflowGraph.js';
import { hasCycle, startWorkflowRun } from '../../src/server/workflowRunner.js';
import type { WorkflowNode } from '../../src/server/workflowRunner.js';

const BY = { participantId: 'p_ada', displayName: 'Ada' };
const settle = (): Promise<void> => new Promise((r) => setTimeout(r, 30));
const n = (id: string): WorkflowNode => ({ id, configName: id, displayName: id, provider: 'anthropic', model: null });
const cfg = (name: string, extra: Record<string, unknown> = {}): AgentConfig => {
  const r = parseAgentConfig({ name, description: `${name} desc`, prompt: `${name} prompt`, tools: ['Read'], ...extra });
  if (!r.ok) throw new Error(r.problems.join(','));
  return r.config;
};

describe('delegationProblems', () => {
  const nodes = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  it('accepts a lead with two helpers', () => {
    expect(
      delegationProblems(nodes, [
        { from: 'a', to: 'b', kind: 'delegates' },
        { from: 'a', to: 'c', kind: 'delegates' },
      ]),
    ).toEqual([]);
  });
  it('refuses a helper that delegates (one level deep)', () => {
    const p = delegationProblems(nodes, [
      { from: 'a', to: 'b', kind: 'delegates' },
      { from: 'b', to: 'c', kind: 'delegates' },
    ]);
    expect(p.join(' ')).toContain('one level deep');
  });
  it('refuses a helper that is also in the pipeline, in either direction', () => {
    expect(delegationProblems(nodes, [{ from: 'a', to: 'b', kind: 'delegates' }, { from: 'b', to: 'c' }]).length).toBeGreaterThan(0);
    expect(delegationProblems(nodes, [{ from: 'a', to: 'b', kind: 'delegates' }, { from: 'c', to: 'b' }]).length).toBeGreaterThan(0);
  });
  it('refuses self-delegation and a delegation loop', () => {
    expect(delegationProblems(nodes, [{ from: 'a', to: 'a', kind: 'delegates' }]).length).toBeGreaterThan(0);
    expect(
      delegationProblems(nodes, [
        { from: 'a', to: 'b', kind: 'delegates' },
        { from: 'b', to: 'a', kind: 'delegates' },
      ]).length,
    ).toBeGreaterThan(0);
  });
  it('a pipeline-only graph has no delegation problems (positive case)', () => {
    expect(delegationProblems(nodes, [{ from: 'a', to: 'b' }, { from: 'b', to: 'c' }])).toEqual([]);
  });
});

describe('serialization back-compat', () => {
  const base = {
    name: 'w',
    members: [{ configName: 'x', displayName: 'A', provider: 'anthropic' }],
    graph: {
      nodes: [
        { id: 'a', configName: 'x', displayName: 'A', provider: 'anthropic', model: null, x: 0, y: 0 },
        { id: 'b', configName: 'x', displayName: 'B', provider: 'anthropic', model: null, x: 0, y: 0 },
      ],
      edges: [{ from: 'a', to: 'b' }] as unknown[],
    },
  };
  it('an edge with no kind stays exactly as saved (no kind key invented)', () => {
    const r = parseCrew(base);
    expect(r.ok && r.crew.graph?.edges).toEqual([{ from: 'a', to: 'b' }]);
  });
  it('keeps kind: delegates, and refuses an unknown kind', () => {
    const ok = parseCrew({ ...base, graph: { ...base.graph, edges: [{ from: 'a', to: 'b', kind: 'delegates' }] } });
    expect(ok.ok && ok.crew.graph?.edges).toEqual([{ from: 'a', to: 'b', kind: 'delegates' }]);
    const bad = parseCrew({ ...base, graph: { ...base.graph, edges: [{ from: 'a', to: 'b', kind: 'bypass' }] } });
    expect(bad.ok).toBe(false);
  });
  it('refuses an illegal delegation graph at save time', () => {
    const bad = parseCrew({
      ...base,
      graph: { ...base.graph, edges: [{ from: 'a', to: 'b', kind: 'delegates' }, { from: 'b', to: 'a' }] },
    });
    expect(bad.ok).toBe(false);
  });
  it('hasCycle ignores delegation edges', () => {
    const g = {
      nodes: [n('a'), n('b')],
      edges: [
        { from: 'a', to: 'b', kind: 'delegates' as const },
        { from: 'b', to: 'a', kind: 'delegates' as const },
      ],
    };
    expect(hasCycle(g)).toBe(false);
  });
});

describe('buildSubagents never emits a gate-weakening option', () => {
  it('rebuilds exactly description/prompt/tools/model per helper', () => {
    const built = buildSubagents(cfg('lead'), [
      { displayName: 'Code Reviewer', config: cfg('rev', { model: 'sonnet' }) },
      { displayName: 'Code Reviewer', config: cfg('rev2') },
    ]);
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(Object.keys(built.agents)).toEqual(['code-reviewer', 'code-reviewer-2']);
    for (const def of Object.values(built.agents)) {
      expect(Object.keys(def).every((k) => ['description', 'prompt', 'tools', 'model'].includes(k))).toBe(true);
      expect(def).not.toHaveProperty('permissionMode');
    }
    expect(built.agents['code-reviewer']?.model).toBe('sonnet');
  });
  it('a smuggled permissionMode never reaches the config (parseAgentConfig refuses it)', () => {
    const r = parseAgentConfig({ name: 'h', description: 'd', prompt: 'p', tools: [], permissionMode: 'bypassPermissions' });
    expect(r.ok).toBe(false);
    const nested = parseAgentConfig({
      name: 'l',
      description: 'd',
      prompt: 'p',
      tools: [],
      agents: { h: { description: 'd', prompt: 'p', tools: [], permissionMode: 'bypassPermissions' } },
    });
    expect(nested.ok).toBe(false);
  });
  it('withSubagents adds ONLY agents to the query options', () => {
    let seen: Record<string, unknown> = {};
    const wrapped = withSubagents(
      ((p: { options: Record<string, unknown> }) => {
        seen = p.options;
        return 1;
      }) as never,
      { h: { description: 'd', prompt: 'p', tools: [] } },
    );
    (wrapped as unknown as (p: unknown) => unknown)({ prompt: 'x', options: { cwd: '/r', settingSources: [] } });
    expect(Object.keys(seen).sort()).toEqual(['agents', 'cwd', 'settingSources']);
  });
  it('key slug is safe and unique', () => {
    expect(subagentKey('  !! ', new Set())).toBe('helper');
    expect(subagentKey('A b', new Set(['a-b']))).toBe('a-b-2');
  });
});

describe('running', () => {
  const attached: ReturnType<typeof attachRoom>[] = [];
  afterEach(() => {
    for (const rt of attached) {
      for (const h of rt.agents.values()) h.stop();
      rt.workspaceWatcher.close();
    }
    attached.length = 0;
    __resetRuntimes();
  });

  /** A fake SDK session: for each prompt it answers `reply(promptText)`. */
  function fakeQuery(reply: (prompt: string) => unknown[], seenOptions: Record<string, unknown>[]) {
    return ((args: { prompt: AsyncIterable<{ message: { content: unknown } }>; options: Record<string, unknown> }) => {
      seenOptions.push(args.options);
      return {
        async *[Symbol.asyncIterator]() {
          for await (const p of args.prompt) {
            const c = p.message.content;
            for (const m of reply(typeof c === 'string' ? c : JSON.stringify(c))) yield m;
          }
        },
        interrupt: async () => undefined,
        setModel: async () => undefined,
        supportedModels: async () => [],
      };
    }) as never;
  }
  const assistant = (text: string, parent: string | null = null, extra: unknown[] = []) => ({
    type: 'assistant',
    message: { id: `m_${Math.random()}`, content: [{ type: 'text', text }, ...extra] },
    parent_tool_use_id: parent,
    session_id: 's',
    uuid: 'u',
  });
  const result = () => ({ type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 's', uuid: 'r', modelUsage: {} });

  function boot() {
    const room = createRoom({
      apiKey: 'sk-ant-api03-TESTONLY-not-a-real-key',
      cwd: mkdtempSync(join(tmpdir(), 'wf-deleg-')),
      repoUrl: null,
    });
    const rt = attachRoom(room, new MemorySink(), { runQuery: fakeQuery(() => [], []) });
    attached.push(rt);
    return rt;
  }

  it('pipeline A->B passes the final message; lead + helper are ONE agent with the agents option; helper text is nested', async () => {
    const rt = boot();
    const seen: Record<string, Record<string, unknown>[]> = { A: [], B: [], L: [] };
    const bPrompts: string[] = [];
    const queries: Record<string, unknown> = {
      A: fakeQuery(() => [assistant('A-final'), result()], seen['A'] as never),
      B: fakeQuery(
        (p) => {
          bPrompts.push(p);
          return [assistant('B-final'), result()];
        },
        seen['B'] as never,
      ),
      L: fakeQuery(
        () => [
          assistant('delegating', null, [
            { type: 'tool_use', id: 'toolu_task', name: 'Task', input: { subagent_type: 'helper-one', prompt: 'go' } },
          ]),
          assistant('helper says hi', 'toolu_task'),
          assistant('L-final'),
          result(),
        ],
        seen['L'] as never,
      ),
    };
    const nodes = [n('A'), n('B'), n('L'), { ...n('H'), displayName: 'Helper One' }];
    const started = startWorkflowRun({
      runtime: rt,
      graph: { nodes, edges: [{ from: 'A', to: 'B' }, { from: 'L', to: 'H', kind: 'delegates' }] },
      prompt: 'task',
      by: BY,
      deps: (node) => ({ runQuery: queries[node.id] as never }),
      subagentsFor: (lead, helpers) =>
        buildSubagents(
          cfg(lead.configName),
          helpers.map((h) => ({ displayName: h.displayName, config: cfg(h.configName) })),
        ),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    for (let i = 0; i < 30 && !started.run.settled; i += 1) {
      await settle();
      started.run.poll();
    }
    expect(started.run.settled).toBe(true);
    expect([...started.run.nodeAgentIds.keys()].sort()).toEqual(['A', 'B', 'L']);
    expect(started.run.status('H')).toBe('done');
    expect(bPrompts[0]).toContain('A-final');
    const spawned = rt.sink
      .read()
      .filter((e) => e.type === 'agent_spawned')
      .map((e) => (e as unknown as { displayName: string }).displayName);
    expect(spawned.indexOf('A')).toBeLessThan(spawned.indexOf('B'));
    expect(spawned).not.toContain('Helper One');
    const opts = seen['L']?.[0] as { agents?: Record<string, unknown>; permissionMode?: unknown; allowedTools?: unknown };
    expect(Object.keys(opts.agents ?? {})).toEqual(['helper-one']);
    // Phase 22 (SDK 0.3.x): pinned to manual approval, never a gate-skipping mode.
    expect(opts.permissionMode).toBe('default');
    expect(opts.allowedTools).toBeUndefined();
    expect(seen['A']?.[0]).not.toHaveProperty('agents');
    const nested = rt.sink.read().filter((e) => (e as { parentToolUseId?: string }).parentToolUseId === 'toolu_task');
    expect(nested.length).toBeGreaterThan(0);
  });

  it('a helper message that lands after the lead final is not what the next pipeline node receives', async () => {
    const rt = boot();
    const nPrompts: string[] = [];
    const queries: Record<string, unknown> = {
      L: fakeQuery(
        () => [
          assistant('L-final'),
          assistant('late helper chatter', 'toolu_late'),
          result(),
        ],
        [],
      ),
      N: fakeQuery(
        (p) => {
          nPrompts.push(p);
          return [assistant('N-final'), result()];
        },
        [],
      ),
    };
    const started = startWorkflowRun({
      runtime: rt,
      graph: { nodes: [n('L'), n('H'), n('N')], edges: [{ from: 'L', to: 'H', kind: 'delegates' }, { from: 'L', to: 'N' }] },
      prompt: 'task',
      by: BY,
      deps: (node) => ({ runQuery: queries[node.id] as never }),
      subagentsFor: (lead, helpers) =>
        buildSubagents(
          cfg(lead.configName),
          helpers.map((h) => ({ displayName: h.displayName, config: cfg(h.configName) })),
        ),
    });
    expect(started.ok).toBe(true);
    if (!started.ok) return;
    for (let i = 0; i < 30 && !started.run.settled; i += 1) {
      await settle();
      started.run.poll();
    }
    expect(started.run.settled).toBe(true);
    expect(nPrompts[0]).toContain('L-final');
    expect(nPrompts[0]).not.toContain('late helper chatter');
  });

  it('refuses an illegal graph and a lead whose helpers cannot build, before spawning anything', () => {
    const rt = boot();
    const before = rt.sink.read().length;
    const bad = startWorkflowRun({
      runtime: rt,
      prompt: 'x',
      by: BY,
      graph: {
        nodes: [n('a'), n('b'), n('c')],
        edges: [
          { from: 'a', to: 'b', kind: 'delegates' },
          { from: 'b', to: 'c', kind: 'delegates' },
        ],
      },
      subagentsFor: () => ({ ok: true, agents: {} }),
    });
    expect(bad.ok).toBe(false);
    const noBuilder = startWorkflowRun({
      runtime: rt,
      prompt: 'x',
      by: BY,
      graph: { nodes: [n('a'), n('b')], edges: [{ from: 'a', to: 'b', kind: 'delegates' }] },
    });
    expect(noBuilder.ok).toBe(false);
    const failing = startWorkflowRun({
      runtime: rt,
      prompt: 'x',
      by: BY,
      graph: { nodes: [n('a'), n('b')], edges: [{ from: 'a', to: 'b', kind: 'delegates' }] },
      subagentsFor: () => ({ ok: false, problems: ['nope'] }),
    });
    expect(failing.ok).toBe(false);
    expect(rt.sink.read().length).toBe(before);
  });
});
