/**
 * agent-core/index.js
 *
 * Public entry point for the mirror gateway. Zero third-party deps, Node ESM.
 *
 *   import { runAgentTask, normalizeEvent, buildDshEnv } from './agent-core/index.js';
 */

export { runAgentTask, buildDshEnv, default } from './agent-runner.js';
export { normalizeEvent, normalizeEvents, cleanString, preview, LIMITS } from './event-stream.js';
