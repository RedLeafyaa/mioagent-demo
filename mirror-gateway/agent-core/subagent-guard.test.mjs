// Standalone verification for the v79 one-layer subagent policy.
// Run: node mirror-gateway/agent-core/subagent-guard.test.mjs
// It is intentionally NOT under tests/ so tests/run-all.mjs keeps its 21-file count.
import assert from 'node:assert/strict'
import { apply } from './subagent-guard.js'
import { renderSubagentPolicyPatch } from './agent-runner.js'

let checks = 0
function check(name, condition, detail = '') {
  checks += 1
  assert.ok(condition, `${name}${detail ? ` :: ${detail}` : ''}`)
  console.log(`PASS ${name}`)
}

function makeAgent(id, depth, origin = 'subagent') {
  const masks = []
  return {
    id,
    masks,
    session: { header: { delegationDepth: depth, ...(origin === undefined ? {} : { origin }) } },
    options: { subagentDepth: depth },
    ctx: {
      tools: {
        restrict(filter) {
          const entry = { filter, disposed: false }
          masks.push(entry)
          return () => { entry.disposed = true }
        },
      },
    },
  }
}

function makeCtx(initialAgents = []) {
  const listeners = new Map()
  const effects = []
  let guard
  const ctx = {
    logger: { warn() {} },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
      return () => {
        const list = listeners.get(event) || []
        const index = list.indexOf(fn)
        if (index >= 0) list.splice(index, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      effects.push(cleanup)
      return () => { if (typeof cleanup === 'function') cleanup() }
    },
    tools: {
      guard(fn) { guard = fn; return () => { guard = undefined } },
    },
    agents: { list: () => initialAgents },
  }
  return {
    ctx,
    emit(event, payload) { for (const fn of [...(listeners.get(event) || [])]) fn(payload) },
    check(exec) { return guard(exec) },
    cleanup() { for (const fn of effects.splice(0)) if (typeof fn === 'function') fn() },
  }
}

// 1. Policy template renders tool-level depth caps and the guard plugin path.
{
  const rendered = renderSubagentPolicyPatch()
  check('render policy ok', rendered.ok === true, JSON.stringify(rendered))
  const text = rendered.ok ? rendered.text : ''
  check('policy has explicit tool maxDepth', (text.match(/maxDepth: 1/g) || []).length === 2, text)
  check('policy targets both subagent tools', text.includes('id: tool-subagent') && text.includes('id: tool-subagent-fork'))
  check('policy inserts guard by absolute path', text.includes("name: \"/") && text.includes('subagent-guard.js'))
  check('policy has no unrendered token', !text.includes('@@MIRROR_SUBAGENT_GUARD@@'))
  check('missing guard fails closed', renderSubagentPolicyPatch({ guardPath: '/definitely/not/here.js' }).ok === false)
}

// 2. Root keeps delegation; depth >= 1 and subagent-origin agents lose it.
{
  const root = makeAgent('root', 0, 'user')
  const child = makeAgent('child', 1)
  const grandchild = makeAgent('grandchild', 2)
  const env = makeCtx([root, child, grandchild])
  apply(env.ctx)
  check('root is not restricted', root.masks.length === 0)
  check('depth-1 child is restricted', child.masks.length === 1)
  check('depth-1 child denies delegation tools',
    JSON.stringify(child.masks[0].filter.deny) === JSON.stringify(['subagent', 'subagent_fork', 'workflow', 'ralph']),
    JSON.stringify(child.masks[0].filter))
  check('depth-2 grandchild is restricted', grandchild.masks.length === 1)
  check('root may call subagent', env.check({ agent: root, name: 'subagent' }) === undefined)
  const denied = env.check({ agent: child, name: 'workflow' })
  check('worker workflow call is denied', denied?.info?.code === 'SUBAGENT_DEPTH_EXCEEDED', JSON.stringify(denied))
  check('worker subagent call is denied', env.check({ agent: child, name: 'subagent' }) !== undefined)
  check('worker fork call is denied', env.check({ agent: child, name: 'subagent_fork' }) !== undefined)
  check('worker ralph call is denied', env.check({ agent: child, name: 'ralph' }) !== undefined)
  check('worker MCP/browser tool is allowed', env.check({ agent: child, name: 'browser_search' }) === undefined)
  check('worker shell tool is allowed', env.check({ agent: child, name: 'bash' }) === undefined)
}

// 3. Late-created agents are masked; disposal releases the mask.
{
  const child = makeAgent('late-child', 1)
  const env = makeCtx([])
  apply(env.ctx)
  env.emit('agent/created', { agent: child })
  check('late child gets mask on agent/created', child.masks.length === 1)
  env.emit('agent/disposed', { agent: child })
  check('mask is disposed on agent/disposed', child.masks[0].disposed === true)
  env.cleanup()
}

// 4. A subagent-origin session without a persisted depth still counts as a worker.
{
  const originOnly = makeAgent('origin-worker', 0, 'subagent')
  const env = makeCtx([originOnly])
  apply(env.ctx)
  check('origin=subagent is treated as delegated', originOnly.masks.length === 1)
}

console.log(`\n${checks}/${checks} checks passed`)
