export interface LlmEndpoint {
  id: string;
  model: string;
  apiKey: string;
  baseUrl: string;
  cooldownUntil?: number;
}

export interface LlmCallResult {
  endpointId: string;
  model: string;
  content: string;
  attempts: number;
}

/**
 * Enterprise LLM Router: Multi-key round-robin pool + automatic 429 cooldown & fallback model failover.
 */
export class LlmRouter {
  private endpoints: LlmEndpoint[];
  private cursor = 0;
  private cooldownMs: number;

  constructor(endpoints: LlmEndpoint[], cooldownMs = 15_000) {
    this.endpoints = endpoints.map((e) => ({ ...e }));
    this.cooldownMs = cooldownMs;
  }

  pickCandidates(): LlmEndpoint[] {
    const now = Date.now();
    const n = this.endpoints.length;
    if (n === 0) return [];
    const ordered: LlmEndpoint[] = [];
    for (let i = 0; i < n; i++) {
      ordered.push(this.endpoints[(this.cursor + i) % n]);
    }
    this.cursor = (this.cursor + 1) % n;
    const healthy = ordered.filter((e) => !e.cooldownUntil || e.cooldownUntil <= now);
    return healthy.length > 0 ? healthy : ordered;
  }

  async invokeWithFailover(
    executor: (ep: LlmEndpoint) => Promise<{ status: number; content: string }>
  ): Promise<LlmCallResult> {
    const candidates = this.pickCandidates();
    if (candidates.length === 0) throw new Error('LLM_ROUTER_NO_ENDPOINTS');
    let attempts = 0;
    let lastStatus = 500;
    for (const ep of candidates) {
      attempts++;
      const res = await executor(ep);
      if (res.status >= 200 && res.status < 300) {
        return { endpointId: ep.id, model: ep.model, content: res.content, attempts };
      }
      lastStatus = res.status;
      if (res.status === 429 || res.status >= 500) {
        ep.cooldownUntil = Date.now() + this.cooldownMs;
        continue;
      }
      throw new Error(`LLM_UPSTREAM_ERROR (${res.status})`);
    }
    throw new Error(`LLM_ALL_ENDPOINTS_EXHAUSTED (lastStatus=${lastStatus}, attempts=${attempts})`);
  }
}