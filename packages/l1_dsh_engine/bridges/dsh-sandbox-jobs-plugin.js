/**
 * dsh-sandbox-jobs-plugin.js — Native DSH `ctx.jobs` Producer for Isolated Sandboxes.
 *
 * Exposes `sandbox_bg_script` and `sandbox_bg_browser_flow` directly to the model
 * backed by DSH's native `ctx.jobs.start(...)` registry + `dsh-tool-jobs` (`job_output`,
 * `job_list`, `job_kill`, and automatic `owner.followup()` wakeup on completion).
 *
 * Security:
 *   - Tenant/user/conversation identity is read ONLY from `globalThis.__mioAgentAuth`
 *     (populated by `dsh-daemon-bridge.js` from trusted L2 commands), never from LLM args.
 *   - Calls L2 loopback endpoints with `X-Internal-Secret` so every execution still runs
 *     inside the owner's isolated Docker sandbox container.
 */

export const name = 'muse-sandbox-jobs'
export const inject = ['tools', 'jobs']

function getAgentAuth(agentId) {
  const store = globalThis.__mioAgentAuth
  if (store instanceof Map && agentId && store.has(agentId)) {
    return store.get(agentId)
  }
  return null
}

function loopbackUrl() {
  return String(process.env.MIO_L2_LOOPBACK_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '')
}

function buildHeaders(auth) {
  const secret = String(process.env.MIO_INTERNAL_SECRET || '')
  return {
    'Content-Type': 'application/json',
    Origin: loopbackUrl(),
    'X-Tenant-Id': String(auth?.tenantId || 'default'),
    'X-User-Id': String(auth?.userId || 'anon'),
    'X-Conversation-Id': String(auth?.conversationId || 'conv-default'),
    'X-Internal-Secret': secret,
  }
}

function startHttpJob(ctx, exec, { kind, label, path, payload, timeoutMs }) {
  const agentId = exec?.agent?.id
  const auth = getAgentAuth(agentId)
  if (!auth) {
    throw new Error('SANDBOX_AUTH_UNAVAILABLE: background sandbox job requires an authenticated conversation session')
  }

  return ctx.jobs.start({
    kind,
    label,
    owner: agentId,
    run(handle) {
      const ac = new AbortController()
      const timer = setTimeout(() => ac.abort(new Error('SANDBOX_BG_TIMEOUT')), timeoutMs)
      const done = (async () => {
        try {
          const resp = await fetch(`${loopbackUrl()}${path}`, {
            method: 'POST',
            headers: buildHeaders(auth),
            body: JSON.stringify(payload),
            signal: ac.signal,
          })
          const text = await resp.text()
          let parsed = null
          try {
            parsed = JSON.parse(text)
          } catch {
            parsed = { ok: resp.ok, status: resp.status, raw: text.slice(0, 4000) }
          }
          const rendered = JSON.stringify(parsed, null, 2)
          if (handle && typeof handle.append === 'function') {
            handle.append(rendered + '\n')
          }
          if (!resp.ok || (parsed && parsed.ok === false)) {
            return {
              status: 'failed',
              detail: String(parsed?.error || parsed?.message || `HTTP ${resp.status}`),
              result: rendered.slice(0, 8192),
            }
          }
          return {
            status: 'completed',
            detail: 'ok',
            result: rendered.slice(0, 8192),
          }
        } catch (err) {
          const cancelled = ac.signal.aborted
          const msg = err instanceof Error ? err.message : String(err)
          if (handle && typeof handle.append === 'function') {
            handle.append(`[error] ${msg}\n`)
          }
          return {
            status: cancelled ? 'cancelled' : 'failed',
            detail: cancelled ? 'cancelled' : msg.slice(0, 200),
          }
        } finally {
          clearTimeout(timer)
        }
      })()

      return {
        cancel() {
          clearTimeout(timer)
          ac.abort(new Error('cancelled by job_kill'))
        },
        done,
      }
    },
  })
}

const JOB_START_OUTPUT = {
  schema: {
    type: 'object',
    properties: {
      ok: { type: 'boolean' },
      jobId: { type: 'string' },
      status: { type: 'string' },
      message: { type: 'string' },
    },
    required: ['ok', 'jobId', 'status', 'message'],
    additionalProperties: false,
  },
  render(_args, value) {
    return [{ type: 'text', text: JSON.stringify(value) }]
  },
}

export function apply(ctx) {
  ctx.tools.register({
    name: 'sandbox_bg_script',
    host: 'independent',
    description:
      'Submit a long-running bash or Node.js script into the user isolated Docker script sandbox as a native DSH background job. Returns jobId immediately; DSH automatically wakes you up when it finishes (or use job_output / job_kill).',
    parameters: {
      type: 'object',
      properties: {
        code: {
          type: 'string',
          description: 'Script source code to run inside the isolated Docker sandbox.',
        },
        language: {
          type: 'string',
          description: 'bash or node (default: bash).',
        },
        timeout_sec: {
          type: 'number',
          description: 'Max execution time in seconds (5..300, default 120).',
        },
        label: {
          type: 'string',
          description: 'Short human-readable label for this background job.',
        },
      },
      required: ['code'],
      additionalProperties: false,
    },
    output: JOB_START_OUTPUT,
    async execute(args, exec) {
      const tSec = Math.max(5, Math.min(Number(args.timeout_sec || 120), 300))
      const lang = String(args.language || 'bash')
      const label = String(args.label || `sandbox ${lang} script`).slice(0, 120)
      const jobId = startHttpJob(ctx, exec, {
        kind: 'sandbox-script',
        label,
        path: '/api/mirror/script-sandbox/exec',
        payload: {
          code: String(args.code || ''),
          language: lang,
          timeoutSec: tSec,
        },
        timeoutMs: (tSec + 15) * 1000,
      })
      return {
        ok: true,
        jobId: String(jobId),
        status: 'running',
        message: `Background script job ${jobId} started in isolated Docker sandbox. You will be woken automatically when it completes.`,
      }
    },
  })

  ctx.tools.register({
    name: 'sandbox_bg_browser_flow',
    host: 'independent',
    description:
      'Submit a long-running multi-round browser automation flow (steps + rounds) into the active conversation browser sandbox as a native DSH background job. Returns jobId immediately; DSH automatically wakes you up when all rounds finish.',
    parameters: {
      type: 'object',
      properties: {
        steps: {
          type: 'array',
          description: 'Ordered flow steps: navigate, fill, click, press, wait, extract.',
          items: { type: 'object' },
        },
        rounds: {
          type: 'array',
          description: 'Optional array of variable dicts for batch N-round execution.',
          items: { type: 'object' },
        },
        max_rounds: {
          type: 'number',
          description: 'Max rounds cap (1..50, default 20).',
        },
        timeout_sec: {
          type: 'number',
          description: 'Total timeout in seconds (10..300, default 180).',
        },
        label: {
          type: 'string',
          description: 'Short human-readable label for this background browser flow.',
        },
      },
      required: ['steps'],
      additionalProperties: false,
    },
    output: JOB_START_OUTPUT,
    async execute(args, exec) {
      const tSec = Math.max(10, Math.min(Number(args.timeout_sec || 180), 300))
      const maxRounds = Math.max(1, Math.min(Number(args.max_rounds || 20), 50))
      const label = String(
        args.label || `browser flow (${Array.isArray(args.rounds) ? args.rounds.length : 1} rounds)`
      ).slice(0, 120)
      const jobId = startHttpJob(ctx, exec, {
        kind: 'sandbox-browser',
        label,
        path: '/api/mirror/sandbox/active/run-flow',
        payload: {
          steps: Array.isArray(args.steps) ? args.steps : [],
          rounds: Array.isArray(args.rounds) ? args.rounds : undefined,
          maxRounds,
          timeoutSec: tSec,
        },
        timeoutMs: (tSec + 20) * 1000,
      })
      return {
        ok: true,
        jobId: String(jobId),
        status: 'running',
        message: `Background browser flow job ${jobId} started. You will be woken automatically when it completes.`,
      }
    },
  })
}
