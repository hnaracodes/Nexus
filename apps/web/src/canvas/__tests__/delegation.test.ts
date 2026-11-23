import { describe, expect, it } from 'vitest';
import { delegationProblems, readyNodes, validate } from '../graph.js';
import type { Graph, Node } from '../graph.js';
import { addEdge, fromCrew, helpersOf, leadsOf, setEdgeKind, toCrewBody, upstreamOf } from '../graphOps.js';
import { computeRunStates } from '../RunOverlay.js';

const node = (id: string): Node => ({
  id,
  configName: id,
  displayName: id.toUpperCase(),
  provider: 'anthropic',
  model: null,
  x: 0,
  y: 0,
});
const g = (ids: string[], edges: Graph['edges'] = []): Graph => ({ nodes: ids.map(node), edges });

describe('delegation edges: validation', () => {
  it('a lead with two helpers is valid (positive case)', () => {
    const graph = g(['a', 'b', 'c'], [
      { from: 'a', to: 'b', kind: 'delegates' },
      { from: 'a', to: 'c', kind: 'delegates' },
    ]);
    expect(validate(graph)).toEqual({ ok: true });
  });
  it('refuses a helper that delegates, with a readable message', () => {
    const r = addEdge(g(['a', 'b', 'c'], [{ from: 'a', to: 'b', kind: 'delegates' }]), 'b', 'c', 'delegates');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reason).toContain('one level deep');
  });
  it('refuses making a helper part of the pipeline, and a helper that is already in one', () => {
    const delegating = g(['a', 'b', 'c'], [{ from: 'a', to: 'b', kind: 'delegates' }]);
    expect(addEdge(delegating, 'b', 'c').ok).toBe(false);
    expect(addEdge(delegating, 'c', 'b').ok).toBe(false);
    const piped = g(['a', 'b', 'c'], [{ from: 'b', to: 'c' }]);
    expect(addEdge(piped, 'a', 'b', 'delegates').ok).toBe(false);
  });
  it('refuses self-delegation and delegation back to the lead', () => {
    const graph = g(['a', 'b'], [{ from: 'a', to: 'b', kind: 'delegates' }]);
    expect(addEdge(graph, 'a', 'a', 'delegates').ok).toBe(false);
    expect(addEdge(graph, 'b', 'a', 'delegates').ok).toBe(false);
  });
  it('a pipeline cycle is still refused; a delegation edge never counts as a pipeline cycle', () => {
    const piped = g(['a', 'b'], [{ from: 'a', to: 'b' }]);
    expect(addEdge(piped, 'b', 'a').ok).toBe(false);
    expect(validate(g(['a', 'b'], [{ from: 'a', to: 'b', kind: 'delegates' }])).ok).toBe(true);
  });
  it('the lead may still sit in the pipeline on either side', () => {
    const graph = g(['p', 'a', 'b', 'n'], [
      { from: 'a', to: 'b', kind: 'delegates' },
      { from: 'p', to: 'a' },
      { from: 'a', to: 'n' },
    ]);
    expect(delegationProblems(graph.nodes, graph.edges)).toEqual([]);
    expect(upstreamOf(graph, 'a')).toEqual(['p']);
    expect(helpersOf(graph, 'a')).toEqual(['b']);
    expect(leadsOf(graph, 'b')).toEqual(['a']);
  });
  it('switching a connection re-checks every rule', () => {
    const graph = g(['a', 'b', 'c'], [{ from: 'a', to: 'b', kind: 'delegates' }, { from: 'b', to: 'c' }]);
    expect(validate(graph).ok).toBe(false); // helper b also in pipeline
    const ok = setEdgeKind(g(['a', 'b'], [{ from: 'a', to: 'b' }]), 'a', 'b', 'delegates');
    expect(ok.ok && ok.graph.edges).toEqual([{ from: 'a', to: 'b', kind: 'delegates' }]);
    const back = setEdgeKind(g(['a', 'b'], [{ from: 'a', to: 'b', kind: 'delegates' }]), 'a', 'b', 'pipeline');
    expect(back.ok && back.graph.edges).toEqual([{ from: 'a', to: 'b' }]);
  });
  it('a helper is never "ready to start" on its own', () => {
    const graph = g(['a', 'b'], [{ from: 'a', to: 'b', kind: 'delegates' }]);
    expect(readyNodes(graph, new Set())).toEqual(['a']);
  });
});

describe('delegation edges: serialization back-compat', () => {
  it('pipeline edges serialise with no kind, delegates with kind', () => {
    const body = toCrewBody('w', g(['a', 'b', 'c'], [{ from: 'a', to: 'b' }, { from: 'a', to: 'c', kind: 'delegates' }]));
    expect(body.graph.edges).toEqual([{ from: 'a', to: 'b' }, { from: 'a', to: 'c', kind: 'delegates' }]);
  });
  it('a workflow saved before delegation loads as pipeline-only and round-trips unchanged', () => {
    const saved = g(['a', 'b'], [{ from: 'a', to: 'b' }]);
    const loaded = fromCrew({ graph: JSON.parse(JSON.stringify(saved)) as Graph });
    expect(loaded.edges).toEqual([{ from: 'a', to: 'b' }]);
    expect(toCrewBody('w', loaded).graph.edges).toEqual([{ from: 'a', to: 'b' }]);
  });
  it('delegation survives load', () => {
    const loaded = fromCrew({ graph: g(['a', 'b'], [{ from: 'a', to: 'b', kind: 'delegates' }]) });
    expect(loaded.edges[0]?.kind).toBe('delegates');
  });
});

describe('delegation edges: run overlay', () => {
  it('a helper mirrors its lead instead of reading "waiting"', () => {
    const graph = g(['a', 'b'], [{ from: 'a', to: 'b', kind: 'delegates' }]);
    const fleet = [{ agentId: 'ag1', displayName: 'A', status: 'working', pendingApprovals: 0 }] as never;
    const states = computeRunStates(graph, fleet, new Map([['a', 'ag1' as never]]));
    expect(states.get('b')?.status).toBe('working');
    expect(states.get('a')?.status).toBe('working');
  });
});
