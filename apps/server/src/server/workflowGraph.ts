/**
 * Edge kinds and the delegation rules (phase 22, unit 6). Pure data, no I/O,
 * and no imports from crews/configStore/workflowRunner, so every one of them
 * can use it without closing a module cycle.
 *
 * Two kinds of edge:
 *
 * - `pipeline` (the default, and the only kind that existed before this file):
 *   `to` runs after `from` and receives its final message as its prompt.
 * - `delegates`: `from` is a LEAD that may hand work to `to`, a HELPER. The
 *   helper is not a separately running agent: the lead runs as ONE agent
 *   whose SDK `agents` option names the helper (see `workflowAgents.ts`).
 *
 * A saved edge with no `kind` is a pipeline edge, so every workflow saved
 * before this field existed keeps its meaning byte for byte.
 */

export type EdgeKind = 'pipeline' | 'delegates';

export const EDGE_KINDS: readonly EdgeKind[] = ['pipeline', 'delegates'];

export interface KindedEdge {
  from: string;
  to: string;
  kind?: EdgeKind;
}

export function edgeKind(edge: { kind?: EdgeKind }): EdgeKind {
  return edge.kind === 'delegates' ? 'delegates' : 'pipeline';
}

export interface DelegationNode {
  id: string;
  displayName?: string;
}

/**
 * Every reason this graph's delegation edges are illegal, in words. Empty
 * means fine. Checks only delegation structure; pipeline cycles and dangling
 * edges are the caller's other checks.
 *
 * - one level deep: a helper may not itself delegate (the SDK allows only one
 *   level, and `parseAgentConfig` refuses a nested `agents`);
 * - a helper is not also in the pipeline as a separate running agent;
 * - no self-delegation, no delegation loop, no duplicate pair.
 */
export function delegationProblems(nodes: readonly DelegationNode[], edges: readonly KindedEdge[]): string[] {
  const name = (id: string): string => nodes.find((n) => n.id === id)?.displayName ?? id;
  const problems: string[] = [];
  const delegating = edges.filter((e) => edgeKind(e) === 'delegates');
  if (delegating.length === 0) return problems;

  const helpers = new Set(delegating.map((e) => e.to));
  const leads = new Set(delegating.map((e) => e.from));

  const seen = new Set<string>();
  for (const e of edges) {
    const key = `${e.from}->${e.to}`;
    if (seen.has(key)) problems.push(`"${name(e.from)}" and "${name(e.to)}" are connected twice.`);
    seen.add(key);
  }
  for (const e of delegating) {
    if (e.from === e.to) problems.push(`"${name(e.from)}" cannot delegate to itself.`);
  }
  for (const id of leads) {
    if (helpers.has(id)) {
      const lead = delegating.find((e) => e.to === id);
      problems.push(
        `"${name(id)}" is a helper of "${name(lead?.from ?? id)}", so it cannot also delegate: helpers are one level deep.`,
      );
    }
  }
  for (const e of edges) {
    if (edgeKind(e) !== 'pipeline') continue;
    for (const id of [e.from, e.to]) {
      if (helpers.has(id)) {
        problems.push(
          `"${name(id)}" is a helper, so it cannot also run in the pipeline ("${name(e.from)}" -> "${name(e.to)}"). ` +
            'A helper only runs when its lead delegates to it.',
        );
      }
    }
  }
  return [...new Set(problems)];
}

/** Leads and their helpers, in edge order. */
export function helpersByLead(edges: readonly KindedEdge[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const e of edges) {
    if (edgeKind(e) !== 'delegates') continue;
    const list = out.get(e.from);
    if (list) list.push(e.to);
    else out.set(e.from, [e.to]);
  }
  return out;
}
