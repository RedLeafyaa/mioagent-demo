/**
 * assistant-stream-bridge.js — DSH Host plugin for live assistant streaming.
 *
 * Why this exists
 * ---------------
 * DSH headless `--json` projects only committed Session events
 * (`dsh-headless/src/json-stream.ts`): a `text` / `thinking` line appears when
 * the whole assistant message commits. Its `streamReasoning()` helper — the
 * one that writes `reasoning-delta` chunks to stderr — is only installed when
 * `projection === undefined`, i.e. when `--json` is NOT passed
 * (`dsh-headless/src/index.ts`). The gateway always runs `--json`, so stderr
 * has no reasoning deltas and stdout has no text deltas at all.
 *
 * This plugin closes that gap without touching DSH: it subscribes to the live
 * process-local `agent/assistant-stream` publication and writes one NDJSON
 * line per provider chunk to stdout. The gateway's agent-runner already parses
 * every stdout line as JSON and ignores malformed lines, so these lines ride
 * the same channel as the headless projection without disturbing it:
 *
 *   {"type":"text","text":"...","delta":true,"block":1,...}
 *   {"type":"thinking","text":"...","delta":true,"block":1,...}
 *
 * The committed `assistant/message` snapshot still arrives later on stdout;
 * the gateway uses its shared messageId/thoughtId rule to append deltas and
 * then replace them with the authoritative snapshot.
 *
 * Scope / safety
 * --------------
 * - Only the root Agent is projected; subagent/day-child sessions are skipped
 *   (their activity is handled separately by subagent-trace.js).
 * - Only model stream text is written. No prompts, tool payloads, environment
 *   values, logs or errors ever reach this writer.
 * - The plugin is pure observation: it never changes tools, policy, prompts,
 *   or Session events, and a broken stdout write can never fail the run.
 */

export const name = 'muse-assistant-stream'

// Keep one line bounded even if a provider emits an unusually large chunk.
const MAX_PART_CHARS = 4000

function writeLine(line) {
  try {
    process.stdout.write(`${JSON.stringify(line)}\n`)
  } catch {
    // stdout closed (parent gone): streaming must never break the run.
  }
}

function isSubagentAgent(agent) {
  const header = agent && agent.session && agent.session.header
  if (!header || typeof header !== 'object') return false
  if (header.origin === 'subagent') return true
  if (Number.isSafeInteger(header.delegationDepth) && header.delegationDepth > 0) return true
  if (typeof header.parentSession === 'string' && header.parentSession) return true
  return header.origin === 'side' || header.origin === 'rewind'
}

export function apply(ctx) {
  // Per-Agent block counters. A new block-start begins a new bubble; deltas do
  // not carry an id of their own, so the counter is what lets the gateway give
  // each reasoning block a stable thoughtId that the snapshot can replace.
  const reasoningBlocks = new WeakMap()
  const textBlocks = new WeakMap()

  const emitChunks = (type, text, block) => {
    if (typeof text !== 'string' || text === '') return
    const withBlock = (part) => ({
      type,
      text: part,
      delta: true,
      ...(block > 0 ? { block } : {}),
    })
    if (text.length <= MAX_PART_CHARS) {
      writeLine(withBlock(text))
      return
    }
    const chars = Array.from(text)
    for (let i = 0; i < chars.length; i += MAX_PART_CHARS) {
      writeLine(withBlock(chars.slice(i, i + MAX_PART_CHARS).join('')))
    }
  }

  ctx.on('agent/assistant-stream', ({ agent, frame }) => {
    try {
      if (!agent || isSubagentAgent(agent)) return
      if (!frame || typeof frame !== 'object') return
      if (frame.type !== 'chunk') return // start / end carry no content
      const chunk = frame.chunk
      if (!chunk || typeof chunk !== 'object') return
      if (chunk.type === 'block-start') {
        if (chunk.blockType === 'reasoning') {
          reasoningBlocks.set(agent, (reasoningBlocks.get(agent) || 0) + 1)
        } else if (chunk.blockType === 'text') {
          textBlocks.set(agent, (textBlocks.get(agent) || 0) + 1)
        }
        return
      }
      if (chunk.type === 'reasoning-delta') {
        const text = typeof chunk.text === 'string' ? chunk.text : ''
        if (!text) return
        emitChunks('thinking', text, reasoningBlocks.get(agent) || 1)
        return
      }
      if (chunk.type === 'text-delta') {
        const text = typeof chunk.text === 'string' ? chunk.text : ''
        if (!text) return
        emitChunks('text', text, textBlocks.get(agent) || 1)
      }
    } catch {
      // Observation must never break the run.
    }
  })
}
