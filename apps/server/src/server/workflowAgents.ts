/**
 * Turning "a lead that delegates to helpers" into the SDK's `agents` option
 * (phase 22, unit 6), through the ONE validated path: `parseAgentConfig`.
 *
 * A graph must never be able to produce a configuration that weakens the
 * gate. So nothing here assembles SDK options by hand: the lead's saved
 * config plus the helpers' saved configs are combined into one candidate
 * config object, that object goes through `parseAgentConfig` (allow-list,
 * rebuild-never-spread, explicit `tools`), and the SDK `agents` map is then
 * rebuilt field by field from the PARSED result. The only option the wrapper
 * below ever adds to a query is `agents`, and each entry carries exactly
 * description / prompt / tools / model, never `permissionMode`.
 */
import type { AgentConfig, SubagentConfig } from './agentConfig.js';
import { parseAgentConfig } from './agentConfig.js';

/** What the SDK's `agents` option holds, per entry. Rebuilt, never spread. */
export interface SdkAgentDefinition {
  description: string;
  prompt: string;
  tools: string[];
  model?: string;
}

/** SDK agent keys: lowercase, digits and hyphens, unique. */
export function subagentKey(displayName: string, taken: ReadonlySet<string>): string {
  const base =
    displayName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'helper';
  let key = base;
  for (let n = 2; taken.has(key); n += 1) key = `${base}-${n}`;
  return key;
}

export type SubagentBuild = { ok: true; agents: Record<string, SdkAgentDefinition> } | { ok: false; problems: string[] };

/**
 * `lead`: the lead's saved config. `helpers`: each helper node's display name
 * and saved config. Any config the lead already carries in its own `agents`
 * (the Config Library's advanced JSON) is kept; a graph helper may not reuse
 * one of those keys silently, it gets a suffix.
 */
export function buildSubagents(
  lead: AgentConfig,
  helpers: ReadonlyArray<{ displayName: string; config: AgentConfig }>,
): SubagentBuild {
  const merged: Record<string, SubagentConfig> = { ...(lead.agents ?? {}) };
  const taken = new Set(Object.keys(merged));
  for (const helper of helpers) {
    const key = subagentKey(helper.displayName, taken);
    taken.add(key);
    merged[key] = {
      description: helper.config.description,
      prompt: helper.config.prompt,
      tools: [...helper.config.tools],
      ...(helper.config.model === undefined ? {} : { model: helper.config.model }),
    };
  }
  const candidate: Record<string, unknown> = {
    name: lead.name,
    description: lead.description,
    prompt: lead.prompt,
    tools: lead.tools,
    agents: merged,
    ...(lead.model === undefined ? {} : { model: lead.model }),
    ...(lead.mcpServers === undefined ? {} : { mcpServers: lead.mcpServers }),
  };
  const parsed = parseAgentConfig(candidate);
  if (!parsed.ok) return { ok: false, problems: parsed.problems };
  const agents: Record<string, SdkAgentDefinition> = {};
  for (const [key, sub] of Object.entries(parsed.config.agents ?? {})) {
    agents[key] = {
      description: sub.description,
      prompt: sub.prompt,
      tools: [...sub.tools],
      ...(sub.model === undefined ? {} : { model: sub.model }),
    };
  }
  return { ok: true, agents };
}

/**
 * Wraps a `query` so every call carries `agents` and NOTHING else is changed.
 * Generic over the function so the caller's real `query` (or a test double)
 * keeps its own type.
 */
export function withSubagents<F extends (params: never) => unknown>(
  base: F,
  agents: Record<string, SdkAgentDefinition>,
): F {
  const wrapped = (params: { options?: Record<string, unknown> }): unknown =>
    (base as unknown as (p: unknown) => unknown)({
      ...params,
      options: { ...(params.options ?? {}), agents },
    });
  return wrapped as unknown as F;
}
