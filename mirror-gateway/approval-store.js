// Local approval registry used for replay protection and L2 policy semantics.
// Approvals originate in the bridge; the gateway learns about them through
// `approval.required` events (pushed or ingested) and forwards decisions.
// Rules:
// - unknown approval (and no bridge) -> 404 APPROVAL_NOT_FOUND
// - L1 already decided -> 409 APPROVAL_ALREADY_DECIDED
// - L2 policy-denied -> 403 L2_POLICY_DENY for any decision
// - bridge unavailable while a decision is required -> 503 BRIDGE_UNAVAILABLE
export class ApprovalStore {
  constructor() {
    this.items = new Map();
    this.inflight = new Map();
  }

  register(meta = {}) {
    if (!meta || typeof meta.approvalId !== 'string' || !meta.approvalId) return null;
    let item = this.items.get(meta.approvalId);
    if (!item) {
      item = {
        approvalId: meta.approvalId,
        sessionId: null,
        taskId: null,
        risk: null,
        action: null,
        summary: null,
        url: null,
        expiresAt: null,
        approvable: true,
        status: 'pending',
        policyDenied: false,
        decided: false,
        decision: null,
        scope: null,
        decidedAt: null,
        decidedBy: null,
      };
      this.items.set(meta.approvalId, item);
    }
    if (meta.sessionId && !item.sessionId) item.sessionId = meta.sessionId;
    if (meta.taskId && !item.taskId) item.taskId = meta.taskId;
    if (meta.risk) item.risk = meta.risk;
    if (meta.action) item.action = meta.action;
    if (meta.summary) item.summary = meta.summary;
    if (meta.url) item.url = meta.url;
    if (meta.expiresAt) item.expiresAt = meta.expiresAt;
    if (meta.approvable === false) item.approvable = false;
    if (meta.status === 'denied' || meta.approvable === false) {
      item.policyDenied = true;
      item.approvable = false;
      item.status = 'denied';
    } else if (!item.decided && !item.policyDenied) {
      item.status = meta.status || 'pending';
    }
    return item;
  }

  markDecided(approvalId, { decision = null, scope = null, decidedAt = null, decidedBy = 'gateway' } = {}) {
    let item = this.items.get(approvalId);
    if (!item) {
      item = this.register({ approvalId });
    }
    item.decided = true;
    item.decision = decision;
    item.scope = scope;
    item.decidedAt = decidedAt || new Date().toISOString();
    item.decidedBy = decidedBy;
    item.status = 'decided';
    return item;
  }

  markPolicyDenied(approvalId, data = {}) {
    let item = this.items.get(approvalId);
    if (!item) item = this.register({ approvalId, status: 'denied', approvable: false });
    item.policyDenied = true;
    item.approvable = false;
    item.status = 'denied';
    item.decision = data.decision || 'deny';
    item.decidedAt = data.at || new Date().toISOString();
    item.decidedBy = data.decidedBy || 'policy';
    return item;
  }

  onApprovalRequired(data = {}) {
    return this.register({
      approvalId: data.approvalId,
      sessionId: data.sessionId,
      taskId: data.taskId,
      risk: data.risk,
      action: data.action,
      summary: data.summary,
      url: data.url,
      expiresAt: data.expiresAt,
      status: data.status,
      approvable: data.approvable,
    });
  }

  onApprovalDecided(data = {}) {
    if (!data.approvalId) return null;
    const item = this.items.get(data.approvalId);
    const policy = data.decidedBy === 'policy' || data.status === 'denied' || item?.policyDenied === true;
    if (policy) return this.markPolicyDenied(data.approvalId, data);
    return this.markDecided(data.approvalId, {
      decision: data.decision,
      scope: data.scope,
      decidedAt: data.at,
      decidedBy: data.decidedBy || 'bridge',
    });
  }

  get(approvalId) {
    return this.items.get(approvalId) || null;
  }

  async decide(approvalId, payload, forward) {
    // Serialize concurrent decisions for the same approval. A double click
    // waits for the first request and then receives 409.
    while (this.inflight.has(approvalId)) {
      try {
        await this.inflight.get(approvalId);
      } catch {
        // The first request failed; this caller may retry.
      }
    }
    const run = this.decideInner(approvalId, payload, forward);
    this.inflight.set(approvalId, run);
    try {
      return await run;
    } finally {
      if (this.inflight.get(approvalId) === run) this.inflight.delete(approvalId);
    }
  }

  async decideInner(approvalId, payload, forward) {
    const item = this.items.get(approvalId) || null;
    if (item?.policyDenied) {
      return {
        status: 403,
        body: {
          ok: false,
          error: 'L2_POLICY_DENY',
          message: 'L2 风险动作已被策略拒绝，不能通过审批放行',
        },
      };
    }
    if (item?.decided) {
      return {
        status: 409,
        body: {
          ok: false,
          error: 'APPROVAL_ALREADY_DECIDED',
          message: '审批已处理，不能重复提交',
        },
      };
    }

    const decision = payload.decision;
    const effectiveScope = decision === 'deny' ? 'once' : payload.scope || 'once';

    if (!forward) {
      if (!item) {
        return {
          status: 404,
          body: { ok: false, error: 'APPROVAL_NOT_FOUND', message: '未知审批' },
        };
      }
      return {
        status: 503,
        body: {
          ok: false,
          error: 'BRIDGE_UNAVAILABLE',
          message: '审批需要转发给 bridge，但当前 bridge 不可用，未记录任何决定',
        },
      };
    }

    const result = await forward();
    const data = result?.data || {};

    if (result?.unavailable) {
      // Unknown IDs are reported as 404 per contract even if the bridge is
      // down (we know of no such approval). A locally registered approval
      // cannot be decided without the bridge, so that case is 503.
      if (!item) {
        return {
          status: 404,
          body: { ok: false, error: 'APPROVAL_NOT_FOUND', message: '未知审批' },
        };
      }
      return {
        status: 503,
        body: {
          ok: false,
          error: 'BRIDGE_UNAVAILABLE',
          message: `bridge 不可用：${result.reason || 'unknown error'}`,
        },
      };
    }
    if (result?.status === 404) {
      return {
        status: 404,
        body: { ok: false, error: 'APPROVAL_NOT_FOUND', message: data.message || '未知审批' },
      };
    }
    if (result?.status === 409) {
      this.markDecided(approvalId, {
        decision: data.decision ?? null,
        scope: data.scope ?? null,
        decidedAt: data.decidedAt || null,
        decidedBy: 'bridge',
      });
      return {
        status: 409,
        body: {
          ok: false,
          error: 'APPROVAL_ALREADY_DECIDED',
          message: data.message || '审批已处理，不能重复提交',
        },
      };
    }
    if (result?.status === 403) {
      const code = data.error || 'L2_POLICY_DENY';
      if (code === 'L2_POLICY_DENY' || item?.policyDenied) {
        this.markPolicyDenied(approvalId, { ...data, decidedBy: 'policy' });
      }
      return {
        status: 403,
        body: {
          ok: false,
          error: code,
          message: data.message || '策略拒绝该审批',
        },
      };
    }
    if (result?.status === 410) {
      if (item) item.status = 'expired';
      return {
        status: 410,
        body: {
          ok: false,
          error: data.error || 'APPROVAL_EXPIRED',
          message: data.message || '审批已过期',
        },
      };
    }
    if (!result?.ok) {
      const status = result?.status && result.status >= 400 ? result.status : 502;
      return {
        status,
        body: {
          ok: false,
          error: data.error || 'BRIDGE_ERROR',
          message: data.message || `bridge 返回 HTTP ${result?.status ?? 0}`,
        },
      };
    }

    const finalDecision = data.decision || decision;
    const finalScope = finalDecision === 'deny' ? 'once' : data.scope || effectiveScope;
    this.markDecided(approvalId, {
      decision: finalDecision,
      scope: finalScope,
      decidedAt: data.decidedAt || null,
      decidedBy: 'gateway',
    });
    return {
      status: 200,
      body: {
        ok: true,
        approvalId,
        decision: finalDecision,
        scope: finalScope,
      },
    };
  }
}
