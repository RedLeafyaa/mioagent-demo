/**
 * subagent-trace.js — DSH Host plugin that makes subagent activity visible.
 *
 * DSH headless `--json` only projects the root Agent's own session
 * (`dsh-headless/src/json-stream.ts` ignores every other Session). The gateway
 * nevertheless receives the *raw* NDJSON stdout of the DSH child, so this
 * plugin (loaded through the always-on `subagent-policy.patch.yml`) observes
 * every session through the global `session/event`, `session/created`,
 * `subagent/start` and `subagent/end` events and writes one self-contained
 * JSON object per line to stdout:
 *
 *   {"type":"subagent","phase":"started",   "parentSessionId":...,"childSessionId":...}
 *   {"type":"subagent","phase":"event",     "parentSessionId":...,"childSessionId":...,"event":{"type":"tool_call",...}}
 *   {"type":"subagent","phase":"finished",  "parentSessionId":...,"childSessionId":...,"status":"ok","stopReason":"completed"}
 *
 * The gateway's agent-runner parses every stdout line as NDJSON and ignores
 * malformed lines, so these lines never disturb the headless projection. The
 * plugin is deployment glue like subagent-guard.js: it does not touch
 * node_modules and it never alters the session's tools, policy, or events.
 *
 * Privacy: reasoning blocks are clipped hard (never full chain-of-thought),
 * tool inputs are key-redacted + clipped, tool results / prompts / final text
 * are redacted + clipped, and every line is bounded. The gateway sanitizes
 * again before anything reaches WS/traces/UI.
 */

export const name = 'muse-subagent-trace'

const LIMITS = Object.freeze({
  text: 2000,
  thinking: 240,
  result: 1500,
  prompt: 300,
  final: 300,
  inputString: 300,
  inputJson: 4000,
  inputKeys: 20,
  inputItems: 10,
  inputDepth: 3,
  name: 120,
  description: 200,
  id: 200,
  code: 80,
  reason: 60,
})

// Same categories as the observability store redaction rules. Kept local so
// the plugin has no runtime dependency outside node builtins.
const SECRET_KEY_RE = /(?:secret|token|password|passwd|api[_-]?key|authorization|cookie|credential|private[_-]?key|access[_-]?key)/i
const SECRET_TEXT_RULES = [
  [/\bsk-[A-Za-z0-9_-]{6,}\b/g, 'sk-***'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g, 'gh*_***'],
  [/\bAKIA[0-9A-Z]{16}\b/g, 'AKIA***'],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, 'eyJ***'],
  [/(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, '$1***'],
  [/(\b[A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|API_KEY|APIKEY|PRIVATE_KEY|ACCESS_KEY|CREDENTIAL)[A-Za-z0-9_]*)(\s*[=:]\s*)([^\s,;]+)/gi, '$1$2***'],
  [/(https?:\/\/[^\s?#]+)\?[^\s]*/gi, '$1?***'],
]

function clip(value, max) {
  if (value === undefined || value === null) return ''
  let s = typeof value === 'string' ? value : String(value)
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
  s = s.replace(/\r\n?/g, '\n')
  if (s.length > max) return `${s.slice(0, max)}…[truncated]`
  return s
}

function redactText(value, max) {
  let s = value === undefined || value === null ? '' : String(value)
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/g, '')
  s = s.replace(/\r\n?/g, '\n')
  for (const [pattern, replacement] of SECRET_TEXT_RULES) s = s.replace(pattern, replacement)
  return clip(s, max)
}

function safeId(value) {
  return clip(value, LIMITS.id).trim()
}

/** Bound a parsed tool input: redact secret-looking keys, clip strings, cap size. */
function sanitizeInput(value, depth = 0) {
  if (value === undefined || value === null) return null
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (typeof value === 'string') return redactText(value, LIMITS.inputString)
  if (depth >= LIMITS.inputDepth) return '[truncated]'
  if (Array.isArray(value)) {
    return value.slice(0, LIMITS.inputItems).map((item) => sanitizeInput(item, depth + 1))
  }
  if (typeof value === 'object') {
    const out = {}
    let count = 0
    for (const [rawKey, rawValue] of Object.entries(value)) {
      if (count >= LIMITS.inputKeys) break
      const key = clip(rawKey, 60)
      if (!key || key === '__proto__' || key === 'constructor' || key === 'prototype') continue
      out[key] = SECRET_KEY_RE.test(key) ? '***' : sanitizeInput(rawValue, depth + 1)
      count += 1
    }
    return out
  }
  return null
}

function boundedInput(value) {
  const sanitized = sanitizeInput(value)
  let json = ''
  try { json = JSON.stringify(sanitized) } catch { json = String(sanitized) }
  if (json === undefined || json === null) json = ''
  if (json.length > LIMITS.inputJson) {
    return { input: `${json.slice(0, LIMITS.inputJson)}…[truncated]` }
  }
  return { input: sanitized }
}

/** Parse raw tool-call arguments the same tolerant way DSH's json-stream does. */
function parseArguments(raw) {
  if (typeof raw !== 'string') return raw ?? {}
  if (raw === '') return {}
  try {
    return JSON.parse(raw)
  } catch {
    return { raw: clip(raw, 500) }
  }
}

function joinTextBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  const parts = []
  for (const block of blocks) {
    if (block && block.type === 'text' && typeof block.text === 'string') parts.push(block.text)
  }
  return parts.join('')
}

function reasonKind(reason) {
  if (reason && typeof reason === 'object' && typeof reason.kind === 'string') return reason.kind
  if (typeof reason === 'string') return reason
  return ''
}

/**
 * A Session belongs to a subagent when its immutable header says so.
 * `parentSession` alone is not sufficient (side/rewind conversations also
 * carry it), so require origin === 'subagent' or a parent with an ordinary
 * origin. The root session has neither field.
 */
export function isSubagentHeader(header) {
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (typeof header.parentSession !== 'string' || !header.parentSession) return false
  return header.origin !== 'side' && header.origin !== 'rewind'
}

function writeLine(line) {
  try {
    process.stdout.write(`${JSON.stringify(line)}\n`)
  } catch {
    // stdout closed (parent gone): tracing must never break the run.
  }
}

export function apply(ctx, config = {}) {
  // childSessionId -> { parentSessionId, subagentName, description, promptPreview, provider, mode }
  const metaByChild = new Map()
  const started = new Set()
  const finished = new Set()
  const lastMetaKey = new Map()

  const metaFor = (childId) => {
    let meta = metaByChild.get(childId)
    if (!meta) {
      meta = {
        parentSessionId: '',
        subagentName: '',
        description: '',
        promptPreview: '',
        provider: '',
        mode: '',
      }
      metaByChild.set(childId, meta)
    }
    return meta
  }

  const mergeMeta = (childId, patch) => {
    if (!childId) return
    const meta = metaFor(childId)
    if (patch.parentSessionId && !meta.parentSessionId) meta.parentSessionId = safeId(patch.parentSessionId)
    if (patch.subagentName) meta.subagentName = clip(patch.subagentName, LIMITS.name)
    if (patch.description) meta.description = clip(patch.description, LIMITS.description)
    if (patch.promptPreview) meta.promptPreview = redactText(patch.promptPreview, LIMITS.prompt)
    if (patch.provider) meta.provider = clip(patch.provider, LIMITS.code)
    if (patch.mode) meta.mode = clip(patch.mode, 32)
  }

  const metaKey = (childId) => {
    const meta = metaFor(childId)
    return [meta.subagentName, meta.description, meta.promptPreview, meta.provider, meta.mode].join('\u0000')
  }

  const baseLine = (childId, phase, extra = {}) => {
    const meta = metaFor(childId)
    return {
      type: 'subagent',
      phase,
      parentSessionId: meta.parentSessionId || '',
      childSessionId: childId,
      ...(meta.subagentName ? { subagentName: meta.subagentName } : {}),
      ...(meta.description ? { description: meta.description } : {}),
      ...(phase === 'started' || phase === 'finished' || extra.event?.type === 'meta'
        ? (meta.promptPreview ? { promptPreview: meta.promptPreview } : {})
        : {}),
      ...extra,
      ts: new Date().toISOString(),
    }
  }

  const emit = (childId, phase, extra = {}) => {
    if (!childId) return
    writeLine(baseLine(childId, phase, extra))
  }

  const emitMetaIfChanged = (childId) => {
    if (!childId) return
    const key = metaKey(childId)
    if (lastMetaKey.get(childId) === key) return
    lastMetaKey.set(childId, key)
    const meta = metaFor(childId)
    emit(childId, 'event', {
      event: { type: 'meta' },
      ...(meta.provider ? { provider: meta.provider } : {}),
      ...(meta.mode ? { mode: meta.mode } : {}),
    })
  }

  const emitStarted = (childId, header = null) => {
    if (!childId || started.has(childId)) return
    started.add(childId)
    const meta = metaFor(childId)
    if (header?.parentSession && !meta.parentSessionId) meta.parentSessionId = safeId(header.parentSession)
    emit(childId, 'started', {
      ...(header?.origin ? { origin: clip(header.origin, 20) } : {}),
      ...(Number.isSafeInteger(header?.delegationDepth) ? { delegationDepth: header.delegationDepth } : {}),
    })
    lastMetaKey.set(childId, metaKey(childId))
    emitMetaIfChanged(childId)
  }

  const ensureStartedForSession = (session) => {
    const header = session?.header || {}
    const childId = header.id || session?.id || ''
    if (!childId) return null
    if (!isSubagentHeader(header)) return null
    if (header.parentSession) mergeMeta(childId, { parentSessionId: header.parentSession })
    if (!started.has(childId)) emitStarted(childId, header)
    return childId
  }

  ctx.on('session/created', (session) => {
    try {
      if (!session) return
      const header = session.header || {}
      const childId = header.id || session.id || ''
      if (!childId || !isSubagentHeader(header)) return
      if (header.parentSession) mergeMeta(childId, { parentSessionId: header.parentSession })
      emitStarted(childId, header)
    } catch (error) {
      try { ctx.logger?.warn?.(`muse-subagent-trace: session/created failed: ${error?.message || error}`) } catch { /* ignore */ }
    }
  }, { global: true })

  ctx.on('session/event', (session, event) => {
    try {
      if (!session || !event || typeof event !== 'object') return
      const header = session.header || {}
      const sessionId = header.id || session.id || ''

      // The parent's catalog records the child's reserved name + task label.
      if (event.type === 'subagent/catalog') {
        const data = event.data || {}
        const childId = typeof data.childId === 'string' ? data.childId : ''
        if (!childId) return
        mergeMeta(childId, {
          parentSessionId: sessionId,
          subagentName: typeof data.name === 'string' ? data.name : '',
          description: typeof data.label === 'string' ? data.label : '',
        })
        if (started.has(childId)) emitMetaIfChanged(childId)
        return
      }

      if (!isSubagentHeader(header)) return
      const childId = sessionId
      if (!childId) return
      ensureStartedForSession(session)

      switch (event.type) {
        case 'user/message': {
          const data = event.data || {}
          const text = joinTextBlocks(data.content ?? data.message?.content)
          if (!text.trim()) return
          const meta = metaFor(childId)
          if (!meta.promptPreview) {
            meta.promptPreview = redactText(text.trim(), LIMITS.prompt)
            emitMetaIfChanged(childId)
          }
          return
        }
        case 'subagent/descriptor': {
          const data = event.data || {}
          mergeMeta(childId, {
            description: typeof data.label === 'string' ? data.label : '',
            provider: typeof data.provider === 'string' ? data.provider : '',
            mode: typeof data.mode === 'string' ? data.mode : '',
          })
          emitMetaIfChanged(childId)
          return
        }
        case 'assistant/message': {
          const blocks = event.data?.message?.content
          if (!Array.isArray(blocks)) return
          for (const block of blocks) {
            if (!block || typeof block !== 'object') continue
            if (block.type === 'text' && typeof block.text === 'string' && block.text.trim()) {
              emit(childId, 'event', {
                event: { type: 'text', text: redactText(block.text, LIMITS.text) },
              })
            } else if (block.type === 'reasoning' && typeof block.text === 'string' && block.text.trim()) {
              // Never expose full chain-of-thought: clip hard and flag it.
              emit(childId, 'event', {
                event: {
                  type: 'thinking',
                  text: redactText(block.text, LIMITS.thinking),
                  thinking: true,
                  ...(block.text.length > LIMITS.thinking ? { truncated: true } : {}),
                },
              })
            }
          }
          return
        }
        case 'tool/call': {
          const data = event.data || {}
          const parsed = parseArguments(data.arguments)
          const bounded = boundedInput(parsed)
          emit(childId, 'event', {
            event: {
              type: 'tool_call',
              callId: clip(data.callId, LIMITS.id),
              tool: clip(data.name, LIMITS.name) || 'tool',
              ...bounded,
            },
          })
          return
        }
        case 'tool/result': {
          const data = event.data || {}
          const message = data.message || {}
          const err = data.error
          const failed = message.isError === true || Boolean(err)
          emit(childId, 'event', {
            event: {
              type: 'tool_result',
              callId: clip(message.toolCallId, LIMITS.id),
              status: failed ? 'error' : 'done',
              result: redactText(joinTextBlocks(message.content), LIMITS.result),
              ...(err
                ? {
                    error: {
                      ...(typeof err.name === 'string' ? { name: clip(err.name, LIMITS.code) } : {}),
                      ...(typeof err.code === 'string' ? { code: clip(err.code, LIMITS.code) } : {}),
                      ...(typeof err.reason === 'string' ? { reason: redactText(err.reason, 300) } : {}),
                    },
                  }
                : {}),
            },
          })
          return
        }
        case 'turn/start': {
          emit(childId, 'event', {
            event: { type: 'status', phase: 'turn_start', turn: event.data?.turn },
          })
          return
        }
        case 'turn/end': {
          const kind = reasonKind(event.data?.reason)
          emit(childId, 'event', {
            event: {
              type: 'status',
              phase: 'turn_end',
              turn: event.data?.turn,
              reason: kind ? clip(kind, LIMITS.reason) : null,
            },
          })
          return
        }
        case 'step/start': {
          emit(childId, 'event', {
            event: { type: 'status', phase: 'step_start', turn: event.data?.turn, step: event.data?.step },
          })
          return
        }
        case 'step/end': {
          emit(childId, 'event', {
            event: { type: 'status', phase: 'step_end', turn: event.data?.turn, step: event.data?.step },
          })
          return
        }
        default:
          return
      }
    } catch (error) {
      try { ctx.logger?.warn?.(`muse-subagent-trace: session/event failed: ${error?.message || error}`) } catch { /* ignore */ }
    }
  }, { global: true })

  ctx.on('subagent/start', (info) => {
    try {
      if (!info || typeof info !== 'object') return
      const childId = typeof info.id === 'string' ? info.id : ''
      if (!childId) return
      if (info.parentSessionId) mergeMeta(childId, { parentSessionId: info.parentSessionId })
      if (info.provider) mergeMeta(childId, { provider: info.provider })
      emitStarted(childId, null)
    } catch (error) {
      try { ctx.logger?.warn?.(`muse-subagent-trace: subagent/start failed: ${error?.message || error}`) } catch { /* ignore */ }
    }
  }, { global: true })

  ctx.on('subagent/end', (info) => {
    try {
      if (!info || typeof info !== 'object') return
      const childId = typeof info.id === 'string' ? info.id : ''
      if (!childId) return
      if (info.parentSessionId) mergeMeta(childId, { parentSessionId: info.parentSessionId })
      if (info.provider) mergeMeta(childId, { provider: info.provider })
      if (!started.has(childId)) emitStarted(childId, null)
      if (finished.has(childId)) return
      finished.add(childId)
      const stopReason = typeof info.stopReason === 'string' ? info.stopReason : ''
      const status = stopReason === 'completed' ? 'ok' : stopReason === 'aborted' ? 'cancelled' : 'error'
      const finalText = joinTextBlocks(info.lastAssistantMessage)
      emit(childId, 'finished', {
        status,
        ...(stopReason ? { stopReason: clip(stopReason, 40) } : {}),
        ...(finalText.trim() ? { finalTextPreview: redactText(finalText.trim(), LIMITS.final) } : {}),
      })
      emitMetaIfChanged(childId)
    } catch (error) {
      try { ctx.logger?.warn?.(`muse-subagent-trace: subagent/end failed: ${error?.message || error}`) } catch { /* ignore */ }
    }
  }, { global: true })

  ctx.effect(() => () => {
    metaByChild.clear()
    started.clear()
    finished.clear()
    lastMetaKey.clear()
  }, 'muse: subagent trace state')

  // Config is accepted for forward compatibility; tracing is on by default.
  void config
}
