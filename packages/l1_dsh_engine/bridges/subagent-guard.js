/**
 * subagent-guard.js — DSH Host plugin for the "one delegation layer" rule.
 *
 * The gateway loads this file through a generated `subagent-policy.patch.yml`
 * passed to `dsh --profile headless --patch ...`. It is deployment glue, not a
 * fork of DSH: no file under node_modules is modified.
 *
 * Enforcement (not prompt text):
 *  - Agents at delegation depth >= 1 (or sessions whose origin is 'subagent')
 *    get every delegation entry point removed from their inherited tool set
 *    with `agent.ctx.tools.restrict({ deny })`. The model no longer sees the
 *    tool schemas or their guidance.
 *  - A global `tools.guard` rejects stale/model-visible calls to the same
 *    names. This closes the `workflow` path: dsh-workflow-ptc calls
 *    `ctx.subagents.startActivation()` directly without passing `maxDepth`, so
 *    the subagent tool's depth cap alone cannot stop a depth-1 workflow child.
 *
 * The root agent (depth 0, origin != 'subagent') is untouched and can still
 * spawn one layer of subagents. MCP tools (for example mcp-browser) are not in
 * the deny list and remain available to subagents.
 */

export const name = 'muse-subagent-depth-guard'
export const inject = ['agents', 'tools']

const DEFAULT_DENY = ['subagent', 'subagent_fork', 'workflow', 'ralph']

function numericDepth(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : 0
}

function delegationDepth(agent) {
  const header = agent?.session?.header
  // Same monotone rule as DSH's delegationDepthOf(): persisted header depth
  // and the runtime option both count; neither can lower the other.
  return Math.max(
    numericDepth(header?.delegationDepth),
    numericDepth(agent?.options?.subagentDepth),
  )
}

function isDelegated(agent) {
  return agent?.session?.header?.origin === 'subagent' || delegationDepth(agent) >= 1
}

export function apply(ctx, config = {}) {
  const requested = Array.isArray(config?.deny)
    ? config.deny.filter((entry) => typeof entry === 'string' && entry.trim())
    : []
  const deny = requested.length > 0 ? [...new Set(requested)] : [...DEFAULT_DENY]
  const denied = new Set(deny)
  const masks = new Map()

  const attach = (agent) => {
    if (!agent || !isDelegated(agent) || masks.has(agent)) return
    try {
      const dispose = agent.ctx.tools.restrict({ deny })
      masks.set(agent, dispose)
    } catch (error) {
      // A not-yet-scoped Agent can fail to mask. The call-time guard below
      // still rejects every denied name, so fail closed at execution time.
      ctx.logger?.warn?.(
        `muse-subagent-depth-guard: could not mask tools for ${agent?.id || 'agent'}: ${error?.message || error}`,
      )
    }
  }

  ctx.on('agent/created', ({ agent }) => {
    attach(agent)
  }, { global: true })

  ctx.on('agent/disposed', ({ agent }) => {
    const dispose = masks.get(agent)
    masks.delete(agent)
    try { dispose?.() } catch { /* the scope is already being disposed */ }
  }, { global: true })

  ctx.effect(() => () => {
    for (const dispose of masks.values()) {
      try { dispose() } catch { /* best effort */ }
    }
    masks.clear()
  }, 'muse: subagent delegation masks')

  ctx.tools.guard((exec) => {
    if (!exec?.agent || !denied.has(exec.name) || !isDelegated(exec.agent)) return undefined
    return {
      reason: `Delegation tool "${exec.name}" is not available to subagents: this agent is already one delegation layer below the root. Finish the assigned task directly and report to your parent instead of delegating further.`,
      info: { name: 'MuseSubagentDepthError', code: 'SUBAGENT_DEPTH_EXCEEDED' },
    }
  })

  // A late-loaded plugin must also cover agents that already exist.
  for (const agent of ctx.agents.list()) attach(agent)
}
