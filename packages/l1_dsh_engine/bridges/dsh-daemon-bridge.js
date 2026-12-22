/**
 * dsh-daemon-bridge.js — Persistent L1 DSH Cordis Worker Plugin.
 *
 * Replaces per-request `dsh --profile headless` cold starts (~12s Node + Cordis + MCP boot)
 * with a long-running warm DSH process that accepts concurrent NDJSON task commands on stdin
 * and multiplexes live streaming + committed session events on stdout keyed by `taskId`.
 *
 * Protocol (stdin -> stdout, 1 JSON object per line):
 *   Startup ready:  stdout <- {"type":"ready","pid":12345}
 *   Run task:       stdin  -> {"op":"run","taskId":"t1","cwd":"/abs/ws","prompt":"..."}
 *   Cancel task:    stdin  -> {"op":"cancel","taskId":"t1"}
 *   Ping:           stdin  -> {"op":"ping","id":"p1"}
 *                   stdout <- {"type":"pong","id":"p1"}
 *   Shutdown:       stdin  -> {"op":"shutdown"}
 *
 * Per-task stdout events (all tagged with `taskId`):
 *   {"taskId":"t1","type":"thinking","delta":true,"text":"...","block":1}
 *   {"taskId":"t1","type":"text","delta":true,"text":"...","block":1}
 *   {"taskId":"t1","type":"text","text":"..."}
 *   {"taskId":"t1","type":"tool_call","callId":"...","tool":"...","input":{...}}
 *   {"taskId":"t1","type":"tool_result","callId":"...","status":"completed"|"error","result":"..."}
 *   {"taskId":"t1","type":"status","phase":"step_end","usage":{...}}
 *   {"taskId":"t1","type":"final","sessionId":"...","text":"...","reason":{...}|null}
 */

import { randomUUID } from 'node:crypto'
import { createInterface } from 'node:readline'

export const name = 'muse-dsh-daemon'
export const inject = ['agentDefaultModel', 'agents', 'sessions']

const MAX_PART_CHARS = 4000
const MAX_RESULT_CHARS = 8192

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

function emitDeltaChunks(taskId, type, text, block) {
  if (typeof text !== 'string' || text === '') return
  if (text.length <= MAX_PART_CHARS) {
    writeLine({ taskId, type, text, delta: true, ...(block > 0 ? { block } : {}) })
    return
  }
  const chars = Array.from(text)
  for (let i = 0; i < chars.length; i += MAX_PART_CHARS) {
    writeLine({
      taskId,
      type,
      text: chars.slice(i, i + MAX_PART_CHARS).join(''),
      delta: true,
      ...(block > 0 ? { block } : {}),
    })
  }
}

export function apply(ctx) {
  const activeTasks = new Map() // taskId -> { agent, cancelled }
  let shuttingDown = false

  async function runTask(cmd) {
    const taskId = String(cmd.taskId || randomUUID())
    const prompt = String(cmd.prompt || '')
    const cwd = typeof cmd.cwd === 'string' && cmd.cwd.trim() ? cmd.cwd.trim() : process.cwd()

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

    let handle = null
    let stopStream = null
    let stopSession = null
    let stopErrors = null

    try {
      const selection = defaultModel.currentSelection()
      const agentOptions = { ...selection }
      const sessionId = `daemon-${randomUUID()}`

      handle = await agents.create({
        sessionId,
        meta: { cwd },
        agentOptions,
      })
      const agent = handle.agent
      const taskState = { agent, cancelled: false }
      activeTasks.set(taskId, taskState)

      await agent.whenIdle()

      const firstSeq = agent.session.seq
      const outcome = { started: false, text: '', reason: undefined }
      let failure = undefined
      let reasoningBlock = 0
      let textBlock = 0
      let stepUsage = undefined

      stopStream = ctx.on('agent/assistant-stream', ({ agent: subject, frame }) => {
        try {
          if (subject !== agent) return
          if (!frame || frame.type !== 'chunk') return
          const chunk = frame.chunk
          if (!chunk || typeof chunk !== 'object') return
          if (chunk.type === 'block-start') {
            if (chunk.blockType === 'reasoning') reasoningBlock += 1
            else if (chunk.blockType === 'text') textBlock += 1
            return
          }
          if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string' && chunk.text) {
            emitDeltaChunks(taskId, 'thinking', chunk.text, reasoningBlock || 1)
            return
          }
          if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text) {
            emitDeltaChunks(taskId, 'text', chunk.text, textBlock || 1)
          }
        } catch {
          // Never break run on stream observation error
        }
      })

      stopErrors = ctx.on('agent/error', ({ agent: subject, error }) => {
        if (subject === agent) {
          failure = { error, atOffset: agent.session.seq }
        }
      })

      stopSession = ctx.on('session/event', (session, event) => {
        if (session !== agent.session) return
        try {
          if (event.type === 'turn/end' && failure !== undefined && event.seq >= failure.atOffset) {
            failure = undefined
          }
          if (event.seq >= firstSeq) {
            if (event.type === 'turn/start') {
              outcome.started = true
              outcome.reason = undefined
            } else if (outcome.started) {
              if (event.type === 'assistant/message') {
                const joined = extractTextContent(event.data?.message?.content)
                if (joined !== '') outcome.text = joined
              } else if (event.type === 'turn/end') {
                outcome.reason = event.data?.reason
              }
            }
          }

          switch (event.type) {
            case 'assistant/attempt':
              stepUsage = mergeUsage(stepUsage, extractStreamUsage(event.data?.stream))
              return
            case 'assistant/message': {
              stepUsage = mergeUsage(
                stepUsage,
                event.data?.usage ?? extractStreamUsage(event.data?.stream)
              )
              const blocks = event.data?.message?.content
              if (Array.isArray(blocks)) {
                for (const b of blocks) {
                  if (b && b.type === 'text' && typeof b.text === 'string') {
                    writeLine({ taskId, type: 'text', text: b.text })
                  }
                }
              }
              return
            }
            case 'step/end': {
              const u = stepUsage
              stepUsage = undefined
              writeLine({
                taskId,
                type: 'status',
                phase: 'step_end',
                ...(u ? { usage: u } : {}),
              })
              return
            }
            case 'tool/call':
              writeLine({
                taskId,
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
                taskId,
                type: 'tool_result',
                callId: msg.toolCallId || `call-${Date.now()}`,
                status: msg.isError === true ? 'error' : 'completed',
                result: resText,
                ...(event.data?.error !== undefined ? { error: event.data.error } : {}),
              })
              return
            }
            default:
              return
          }
        } catch {
          // Keep event loop healthy
        }
      })

      agent.followup(makeUserMessage(prompt))
      const subagents = ctx.get('subagents')
      while (true) {
        await agent.whenIdle()
        const idleSeq = agent.session.seq
        const hasSub = subagents ? await subagents.waitForTreeWork(agent) : false
        if (!hasSub && agent.status === 'idle' && agent.session.seq === idleSeq) break
      }

      try {
        await sessions.flush(agent.session)
      } catch {
        // Non-fatal flush error
      }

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
      try { stopStream?.() } catch {}
      try { stopSession?.() } catch {}
      try { stopErrors?.() } catch {}
      if (handle && typeof handle.dispose === 'function') {
        try {
          await handle.dispose()
        } catch {
          // Best-effort cleanup
        }
      }
    }
  }

  async function boot() {
    await ctx.get('loader')?.await()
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
      if (cmd.op === 'shutdown') {
        shuttingDown = true
        for (const entry of activeTasks.values()) {
          entry.cancelled = true
          try {
            entry.agent.cancel({ kind: 'user' })
          } catch {}
        }
        rl.close()
        const exit = ctx.get('appExit')
        if (typeof exit === 'function') exit(0)
        else process.exit(0)
      }
    })

    rl.on('close', () => {
      if (shuttingDown) return
      shuttingDown = true
      const exit = ctx.get('appExit')
      if (typeof exit === 'function') exit(0)
      else process.exit(0)
    })
  }

  boot().catch((err) => {
    const msg = err instanceof Error ? err.message : String(err)
    writeLine({ type: 'fatal', message: msg })
    const exit = ctx.get('appExit')
    if (typeof exit === 'function') exit(1)
    else process.exit(1)
  })
}
