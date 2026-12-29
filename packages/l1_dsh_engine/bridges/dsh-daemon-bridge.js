/**
 * dsh-daemon-bridge.js — Persistent L1 DSH Cordis Worker Plugin (O(1) Dispatch + Capability Auth).
 *
 * Keeps a long-running warm DSH process with optional per-conversation Agent handles.
 * Backward-compatible with Python v3 daemon.py AND upgraded for Node v4 high-concurrency:
 *   - 3 single global `ctx.on(...)` listeners dispatching in O(1) via Map<agent|session, entry>
 *   - Configurable idle TTL (`MIO_DAEMON_IDLE_TTL_MS`, default 600s)
 *   - Optional `disposeAfterTurn` to drop V8 heap immediately after turn end (no live jobs)
 *   - Out-of-band `capabilityToken`, `depth`, `scope` stored in `globalThis.__mioAgentAuth`
 *   - `op: "stats"` returning RSS, active tasks, cached sessions, and total handled tasks
 */

import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

export const name = 'muse-dsh-daemon'
export const inject = ['agentDefaultModel', 'agents', 'sessions']

const MAX_PART_CHARS = 4000
const MAX_RESULT_CHARS = 8192
const SESSION_IDLE_TTL_MS = Math.max(5_000, Number(process.env.MIO_DAEMON_IDLE_TTL_MS || 600_000) || 600_000)
const REAP_INTERVAL_MS = Math.min(60_000, Math.max(5_000, Math.floor(SESSION_IDLE_TTL_MS / 2)))

if (!(globalThis.__mioAgentAuth instanceof Map)) {
  globalThis.__mioAgentAuth = new Map()
}

function writeLine(obj) {
  try {
    process.stdout.write(`${JSON.stringify(obj)}\n`)
  } catch {
    // Broken pipe on parent shutdown
  }
}

function deepFreeze(obj) {
  if (obj && typeof obj === 'object' && !Object.isFrozen(obj)) {
    Object.freeze(obj)
    for (const val of Object.values(obj)) {
      deepFreeze(val)
    }
  }
  return obj
}

function makeUserMessage(text) {
  return deepFreeze({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: String(text || '') }],
    source: { kind: 'user' },
  })
}

function extractTextContent(content) {
  if (!Array.isArray(content)) return ''
  return content
    .filter((b) => b && b.type === 'text' && typeof b.text === 'string')
    .map((b) => b.text)
    .join('')
}

function parseArguments(raw) {
  if (!raw || raw === '') return {}
  if (typeof raw === 'object') return raw
  try {
    return JSON.parse(raw)
  } catch {
    return String(raw)
  }
}

function extractStreamUsage(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let i = stream.length - 1; i >= 0; i -= 1) {
    const chunk = stream[i]
    if (chunk && chunk.type === 'usage' && chunk.usage) return chunk.usage
  }
  return undefined
}

function mergeUsage(prev, next) {
  if (!next || typeof next !== 'object') return prev
  if (!prev) return { ...next }
  const out = {
    inputTokens: (prev.inputTokens || 0) + (next.inputTokens || 0),
    outputTokens: (prev.outputTokens || 0) + (next.outputTokens || 0),
  }
  if (prev.totalTokens !== undefined || next.totalTokens !== undefined) {
    out.totalTokens = (prev.totalTokens || 0) + (next.totalTokens || 0)
  }
  return out
}

function emitDeltaChunks(base, type, text, block) {
  if (typeof text !== 'string' || text === '') return
  if (text.length <= MAX_PART_CHARS) {
    writeLine({ ...base, type, text, delta: true, ...(block > 0 ? { block } : {}) })
    return
  }
  const chars = Array.from(text)
  for (let i = 0; i < chars.length; i += MAX_PART_CHARS) {
    writeLine({
      ...base,
      type,
      text: chars.slice(i, i + MAX_PART_CHARS).join(''),
      delta: true,
      ...(block > 0 ? { block } : {}),
    })
  }
}

function emitBaseForEntry(entry) {
  if (entry.activeTaskId) {
    return { taskId: entry.activeTaskId }
  }
  if (entry.wakeupTurn) {
    return {
      wakeup: true,
      wakeupId: entry.wakeupTurn.id,
      conversationId: entry.auth?.conversationId || '',
      ownerKey: entry.auth?.ownerKey || '',
      tenantId: entry.auth?.tenantId || 'default',
      userId: entry.auth?.userId || 'anon',
      sessionId: entry.agent.id,
    }
  }
  return null
}

function isLikelySessionEventSeed(arr) {
  return Array.isArray(arr) && arr.length > 0 && arr.every((e) => e && typeof e === 'object' && typeof e.type === 'string' && typeof e.seq === 'number')
}

export function apply(ctx) {
  const activeTasks = new Map() // taskId -> { agent, cancelled, convEntry }
  const convSessions = new Map() // convKey -> entry
  const entryByAgent = new Map() // Agent -> entry (O(1) dispatch)
  const entryBySession = new Map() // Session -> entry (O(1) dispatch)
  let handledTasks = 0
  let shuttingDown = false
  let reapTimer = null
  let globalStops = []

  // ---- O(1) Single Global Event Listeners (registered once, never per-session) ----
  const stopStream = ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
    try {
      const entry = entryByAgent.get(subject)
      if (!entry) return
      if (!frame || frame.type !== 'chunk') return
      const chunk = frame.chunk
      if (!chunk || typeof chunk !== 'object') return
      const base = emitBaseForEntry(entry)
      if (!base) return
      entry.lastActive = Date.now()
      if (chunk.type === 'block-start') {
        if (chunk.blockType === 'reasoning') entry.reasoningBlock += 1
        else if (chunk.blockType === 'text') entry.textBlock += 1
        return
      }
      if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text) {
        emitDeltaChunks(base, 'thinking', chunk.text, entry.reasoningBlock || 1)
        return
      }
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
        emitDeltaChunks(base, 'text', chunk.text, entry.textBlock || 1)
      }
    } catch {}
  })

  const stopErrors = ctx.on('agent/error', ({ agent: subject, error }) => {
    const entry = entryByAgent.get(subject)
    if (!entry) return
    if (entry.activeTaskId) {
      entry.activeFailure = { error, atOffset: entry.agent.session.seq }
    } else if (entry.wakeupTurn) {
      entry.wakeupTurn.error = error instanceof Error ? error.message : String(error)
    }
  })

  const stopSession = ctx.on('session/event', (session, event) => {
    const entry = entryBySession.get(session)
    if (!entry) return
    try {
      entry.lastActive = Date.now()

      if (!entry.activeTaskId && event.type === 'turn/start') {
        entry.wakeupTurn = { id: `wake-${randomUUID().slice(0, 8)}`, text: '', error: null }
        entry.reasoningBlock = 0
        entry.textBlock = 0
        entry.stepUsage = undefined
      }

      const base = emitBaseForEntry(entry)

      if (entry.activeTaskId && entry.activeOutcome) {
        if (event.type === 'turn/end' && entry.activeFailure !== undefined && event.seq >= entry.activeFailure.atOffset) {
          entry.activeFailure = undefined
        }
        if (event.seq >= entry.activeFirstSeq) {
          if (event.type === 'turn/start') {
            entry.activeOutcome.started = true
            entry.activeOutcome.reason = undefined
          } else if (entry.activeOutcome.started) {
            if (event.type === 'assistant/message') {
              const joined = extractTextContent(event.data?.message?.content)
              if (joined !== '') {
                entry.activeOutcome.text = entry.activeOutcome.text
                  ? `${entry.activeOutcome.text}\n\n${joined}`
                  : joined
              }
            } else if (event.type === 'turn/end') {
              entry.activeOutcome.reason = event.data?.reason
              if (typeof entry.resolveTurnEnd === 'function') {
                const fn = entry.resolveTurnEnd
                entry.resolveTurnEnd = null
                fn()
              }
            }
          }
        }
      } else if (entry.wakeupTurn) {
        if (event.type === 'assistant/message') {
          const joined = extractTextContent(event.data?.message?.content)
          if (joined !== '') entry.wakeupTurn.text = joined
        } else if (event.type === 'turn/end') {
          const wt = entry.wakeupTurn
          const b = emitBaseForEntry(entry)
          entry.wakeupTurn = null
          if (b) {
            writeLine({
              ...b,
              type: 'final',
              text: wt.text || '',
              reason: wt.error
                ? { kind: 'error', error: { message: wt.error } }
                : (event.data?.reason ?? { kind: 'completed' }),
            })
          }
          return
        }
      }

      if (!base) return

      switch (event.type) {
        case 'assistant/attempt':
          entry.stepUsage = mergeUsage(entry.stepUsage, extractStreamUsage(event.data?.stream))
          return
        case 'assistant/message': {
          entry.stepUsage = mergeUsage(
            entry.stepUsage,
            event.data?.usage ?? extractStreamUsage(event.data?.stream),
          )
          const blocks = event.data?.message?.content
          if (Array.isArray(blocks)) {
            for (const b of blocks) {
              if (b && b.type === 'text' && typeof b.text === 'string') {
                writeLine({ ...base, type: 'text', text: b.text })
              }
            }
          }
          return
        }
        case 'step/end': {
          const u = entry.stepUsage
          entry.stepUsage = undefined
          writeLine({
            ...base,
            type: 'status',
            phase: 'step_end',
            ...(u ? { usage: u } : {}),
          })
          return
        }
        case 'tool/call':
          writeLine({
            ...base,
            type: 'tool_call',
            callId: event.data?.callId || `call-${Date.now()}`,
            tool: event.data?.name || 'tool',
            input: parseArguments(event.data?.arguments),
          })
          return
        case 'tool/result': {
          if (event.surfaceOp !== 'append') return
          const msg = event.data?.message || {}
          const resText = extractTextContent(msg.content).slice(0, MAX_RESULT_CHARS)
          writeLine({
            ...base,
            type: 'tool_result',
            callId: msg.toolCallId || `call-${Date.now()}`,
            status: msg.isError === true ? 'error' : 'completed',
            result: resText,
            ...(event.data?.error !== undefined ? { error: event.data.error } : {}),
          })
          return
        }
        case 'llm/retry':
          writeLine({
            ...base,
            type: 'llm_retry',
            phase: 'scheduled',
            retry: Number(event.data?.retry || 1),
            maxRetries: Number(event.data?.maxRetries || 5),
            delayMs: Number(event.data?.delayMs || 0),
            code: String(event.data?.failure?.code || ''),
            message: String(event.data?.failure?.message || ''),
          })
          return
        case 'llm/retry-started':
          writeLine({
            ...base,
            type: 'llm_retry',
            phase: 'started',
            retry: Number(event.data?.retry || 1),
            maxRetries: Number(event.data?.maxRetries || 5),
          })
          return
        default:
          return
      }
    } catch {}
  })

  globalStops = [stopStream, stopErrors, stopSession]

  function clearGlobalStops() {
    for (const s of globalStops) {
      try { if (typeof s === 'function') s() } catch {}
    }
    globalStops = []
  }

  function hasLiveJobs(agentId) {
    try {
      const jobs = ctx.get('jobs')
      if (!jobs || typeof jobs.list !== 'function') return false
      const list = jobs.list(agentId)
      return Array.isArray(list) && list.some((j) => j && (j.status === 'running' || j.status === 'stopping'))
    } catch {
      return false
    }
  }

  async function disposeConvEntry(convKey) {
    const entry = convSessions.get(convKey)
    if (!entry) return
    convSessions.delete(convKey)
    try { entryByAgent.delete(entry.agent) } catch {}
    try { entryBySession.delete(entry.agent?.session) } catch {}
    try { globalThis.__mioAgentAuth.delete(entry.agent?.id) } catch {}
    if (entry.handle && typeof entry.handle.dispose === 'function') {
      try {
        await entry.handle.dispose()
      } catch {}
    }
  }

  async function getOrCreateConvEntry(convKey, cwd, auth, opts = {}) {
    const existing = convSessions.get(convKey)
    if (existing && existing.agent) {
      existing.lastActive = Date.now()
      existing.auth = auth
      globalThis.__mioAgentAuth.set(existing.agent.id, auth)
      return { entry: existing, created: false }
    }

    const agents = ctx.get('agents')
    const defaultModel = ctx.get('agentDefaultModel')
    const selection = defaultModel.currentSelection()
    const agentOptions = {
      ...selection,
      ...(opts.model ? { model: String(opts.model) } : {}),
    }
    const sessionId = `daemon-${randomUUID()}`

    const createOpts = {
      sessionId,
      meta: { cwd },
      agentOptions,
    }
    if (isLikelySessionEventSeed(opts.seedEvents)) {
      createOpts.seed = opts.seedEvents
    }

    const handle = await agents.create(createOpts)
    const agent = handle.agent
    await agent.whenIdle()
    globalThis.__mioAgentAuth.set(agent.id, auth)

    const entry = {
      convKey,
      handle,
      agent,
      cwd,
      auth,
      lastActive: Date.now(),
      activeTaskId: null,
      activeOutcome: null,
      activeFailure: undefined,
      activeFirstSeq: 0,
      resolveTurnEnd: null,
      wakeupTurn: null,
      reasoningBlock: 0,
      textBlock: 0,
      stepUsage: undefined,
    }

    entryByAgent.set(agent, entry)
    entryBySession.set(agent.session, entry)
    convSessions.set(convKey, entry)
    return { entry, created: true }
  }

  function formatSeedReplayPrefix(seedMessages) {
    if (!Array.isArray(seedMessages) || !seedMessages.length) return ''
    const lines = []
    for (const m of seedMessages) {
      if (!m || typeof m !== 'object') continue
      const role = String(m.role || '').toLowerCase()
      const content = String(m.content || '').trim()
      if (!content) continue
      const tag = role === 'assistant' ? 'Assistant' : (role === 'summary' ? 'Summary' : (role === 'tool_summary' ? 'ToolResult' : 'User'))
      lines.push(`${tag}: ${content}`)
    }
    return lines.length ? `[Restored Conversation Context]\n${lines.join('\n')}\n\n` : ''
  }

  async function runTask(cmd) {
    const taskId = String(cmd.taskId || randomUUID())
    const rawPrompt = String(cmd.prompt || '')
    const cwd = typeof cmd.cwd === 'string' && cmd.cwd.trim() ? cmd.cwd.trim() : process.cwd()
    const convKey = typeof cmd.conversationKey === 'string' && cmd.conversationKey.trim()
      ? cmd.conversationKey.trim()
      : `ephemeral:${taskId}`
    const persistent = convKey !== `ephemeral:${taskId}`
    const disposeAfterTurn = Boolean(cmd.disposeAfterTurn) || !persistent
    const auth = {
      tenantId: String(cmd.tenantId || 'default'),
      userId: String(cmd.userId || 'anon'),
      conversationId: String(cmd.conversationId || ''),
      ownerKey: String(cmd.ownerKey || `${String(cmd.tenantId || 'default')}:${String(cmd.userId || 'anon')}`),
      taskId,
      capabilityToken: String(cmd.capabilityToken || ''),
      depth: Number(cmd.depth || 0) || 0,
      scope: String(cmd.scope || 'full'),
    }

    const agents = ctx.get('agents')
    const defaultModel = ctx.get('agentDefaultModel')
    const sessions = ctx.get('sessions')
    if (!agents || !defaultModel || !sessions) {
      writeLine({
        taskId,
        type: 'final',
        text: '',
        reason: { kind: 'error', error: { message: 'DSH core services unavailable' } },
      })
      return
    }

    let entry = null
    try {
      const { entry: resolvedEntry, created } = await getOrCreateConvEntry(convKey, cwd, auth, {
        model: cmd.model,
        seedEvents: cmd.seedEvents,
      })
      entry = resolvedEntry
      const agent = entry.agent
      await agent.whenIdle()

      const seedPrefix = created && !isLikelySessionEventSeed(cmd.seedEvents)
        ? formatSeedReplayPrefix(cmd.seedMessages)
        : ''
      const prompt = seedPrefix ? `${seedPrefix}${rawPrompt}` : rawPrompt

      const taskState = { agent, cancelled: false, convEntry: entry }
      activeTasks.set(taskId, taskState)

      entry.activeTaskId = taskId
      entry.activeFirstSeq = agent.session.seq
      entry.activeOutcome = { started: false, text: '', reason: undefined }
      entry.activeFailure = undefined
      entry.reasoningBlock = 0
      entry.textBlock = 0
      entry.stepUsage = undefined
      entry.lastActive = Date.now()

      const turnEnded = new Promise((resolve) => {
        entry.resolveTurnEnd = resolve
      })
      agent.followup(makeUserMessage(prompt))
      await Promise.race([turnEnded, agent.whenIdle()])
      entry.resolveTurnEnd = null
      const subagents = ctx.get('subagents')
      if (subagents && agent.status === 'idle') {
        const hasSub = await subagents.waitForTreeWork(agent)
        if (hasSub) {
          await agent.whenIdle()
        }
      }

      try {
        await sessions.flush(agent.session)
      } catch {}

      handledTasks += 1
      const outcome = entry.activeOutcome || { text: '', reason: undefined }
      const failure = entry.activeFailure

      if (taskState.cancelled) {
        writeLine({
          taskId,
          type: 'final',
          sessionId: agent.id,
          text: outcome.text || '',
          reason: { kind: 'cancelled' },
        })
      } else if (failure !== undefined) {
        const msg = failure.error instanceof Error ? failure.error.message : String(failure.error)
        writeLine({
          taskId,
          type: 'final',
          sessionId: agent.id,
          text: outcome.text || '',
          reason: { kind: 'error', error: { message: msg } },
        })
      } else {
        writeLine({
          taskId,
          type: 'final',
          sessionId: agent.id,
          text: outcome.text || '',
          reason: outcome.reason ?? { kind: 'completed' },
        })
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      writeLine({
        taskId,
        type: 'final',
        text: '',
        reason: { kind: 'error', error: { message: msg } },
      })
    } finally {
      activeTasks.delete(taskId)
      if (entry) {
        entry.activeTaskId = null
        entry.activeOutcome = null
        entry.activeFailure = undefined
        entry.lastActive = Date.now()
        if (disposeAfterTurn && !hasLiveJobs(entry.agent?.id)) {
          await disposeConvEntry(convKey)
        }
      }
    }
  }

  async function boot() {
    await ctx.get('loader')?.await()
    reapTimer = setInterval(() => {
      const now = Date.now()
      for (const [k, entry] of Array.from(convSessions.entries())) {
        if (entry.activeTaskId || entry.wakeupTurn) continue
        if (entry.agent?.status && entry.agent.status !== 'idle') continue
        if (hasLiveJobs(entry.agent?.id)) continue
        if (now - entry.lastActive > SESSION_IDLE_TTL_MS) {
          disposeConvEntry(k).catch(() => {})
        }
      }
    }, REAP_INTERVAL_MS)
    if (typeof reapTimer.unref === 'function') reapTimer.unref()

    writeLine({ type: 'ready', pid: process.pid })

    const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
    rl.on('line', (raw) => {
      const line = raw.trim()
      if (!line) return
      let cmd
      try {
        cmd = JSON.parse(line)
      } catch {
        return
      }
      if (!cmd || typeof cmd !== 'object') return

      if (cmd.op === 'ping') {
        writeLine({ type: 'pong', id: cmd.id || '' })
        return
      }
      if (cmd.op === 'stats') {
        writeLine({
          type: 'stats',
          id: cmd.id || '',
          pid: process.pid,
          rssBytes: process.memoryUsage().rss,
          activeTasks: activeTasks.size,
          cachedSessions: convSessions.size,
          handledTasks,
        })
        return
      }
      if (cmd.op === 'run') {
        if (!shuttingDown) {
          runTask(cmd).catch(() => {})
        }
        return
      }
      if (cmd.op === 'cancel') {
        const entry = activeTasks.get(String(cmd.taskId || ''))
        if (entry) {
          entry.cancelled = true
          try {
            entry.agent.cancel({ kind: 'user' })
          } catch {}
        }
        return
      }
      if (cmd.op === 'dispose_session') {
        const ck = String(cmd.conversationKey || '')
        if (ck) disposeConvEntry(ck).catch(() => {})
        return
      }
      if (cmd.op === 'shutdown') {
        shuttingDown = true
        if (reapTimer) clearInterval(reapTimer)
        for (const entry of activeTasks.values()) {
          entry.cancelled = true
          try {
            entry.agent.cancel({ kind: 'user' })
          } catch {}
        }
        Promise.allSettled(Array.from(convSessions.keys()).map((k) => disposeConvEntry(k))).finally(() => {
          clearGlobalStops()
          rl.close()
          const exit = ctx.get('appExit')
          if (typeof exit === 'function') exit(0)
          else process.exit(0)
        })
      }
    })

    rl.on('close', () => {
      if (shuttingDown) return
      shuttingDown = true
      if (reapTimer) clearInterval(reapTimer)
      clearGlobalStops()
      const exit = ctx.get('appExit')
      if (typeof exit === 'function') exit(0)
      else process.exit(0)
    })
  }

  boot().catch((err) => {
    clearGlobalStops()
    const msg = err instanceof Error ? err.message : String(err)
    writeLine({ type: 'fatal', message: msg })
    const exit = ctx.get('appExit')
    if (typeof exit === 'function') exit(1)
    else process.exit(1)
  })
}
