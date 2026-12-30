import crypto from 'node:crypto';
import type { RequestCtx } from './auth.ts';
import type { CapabilityClaims, CapabilityScope } from './capability-token.ts';
import type { SqliteKvStore } from './storage.ts';
import type { ControlWsHub } from './ws-hub.ts';
import type { ClusterEventBus } from './cluster-adapters.ts';
import { DEFAULT_MODELS } from './models.ts';
import {
  appendOrAggregateMilestone,
  cleanCustomerSummary,
  type TaskActivityMilestone,
  type TaskDeliverable,
  type TaskSourceItem,
  type TaskSubtaskSummary,
} from './activity-presenter.ts';

export interface SubagentArtifact {
  scope: string;
  path: string;
  name: string;
  size?: number;
  downloadUrl?: string;
}

export interface DelegateRunRequest {
  role: string;
  prompt: string;
  mode?: 'spawn' | 'fork';
  scope?: CapabilityScope | 'inherit';
  timeoutMs?: number;
  async?: boolean;
  subConvId?: string;
  model?: string;
  lang?: 'en' | 'zh-CN';
}

export interface DelegateRunResult {
  ok: boolean;
  error?: string;
  dispatched?: boolean;
  subConvId?: string;
  subTaskId?: string;
  role?: string;
  status?: string;
  summary?: string;
  artifacts?: SubagentArtifact[];
  message?: string;
}

export interface SubagentAsyncCompletion {
  ownerKey: string;
  parentConvId: string;
  parentTaskId: string;
  subConvId: string;
  subTaskId: string;
  role: string;
  status: 'done' | 'failed' | 'stalled';
  summary: string;
  artifacts: SubagentArtifact[];
  lang: 'en' | 'zh-CN';
}

export interface SubagentAskParentEvent {
  ownerKey: string;
  parentConvId: string;
  parentTaskId: string;
  subConvId: string;
  subTaskId: string;
  role: string;
  msgId: string;
  kind: 'scope_clarification' | 'blocker' | 'progress' | 'escalation';
  question: string;
  options: string[];
  needReply: boolean;
  lang: 'en' | 'zh-CN';
}

export interface SubagentExecutor {
  runSubagentTurn(
    ctx: RequestCtx,
    opts: {
      taskId: string;
      conversationId: string;
      prompt: string;
      depth: number;
      scope: CapabilityScope;
      parentTaskId: string;
      parentConvId: string;
      roleLabel: string;
      model?: string;
      lang?: 'en' | 'zh-CN';
    },
  ): Promise<{ ok: boolean; text: string; cancelled?: boolean; error?: string }>;
}

export interface SubtaskUpdateEvent {
  ownerKey: string;
  parentTaskId: string;
  parentConvId: string;
  subtask: TaskSubtaskSummary;
  deliverable?: TaskDeliverable;
  source?: TaskSourceItem;
}

interface RunningSubagentEntry {
  subConvId: string;
  subTaskId: string;
  ownerKey: string;
  parentTaskId: string;
  parentConvId: string;
  role: string;
  prompt: string;
  title: string;
  goal: string;
  lang: 'en' | 'zh-CN';
  startedAt: number;
  lastEventAt: number;
  cancelled: boolean;
  status: TaskSubtaskSummary['status'];
  progressLabel: string;
  sourceCount: number;
  retry?: number;
  maxRetries?: number;
  summary?: string;
  milestones: TaskActivityMilestone[];
  artifacts: SubagentArtifact[];
  steps: Array<Record<string, any>>;
  ctrl: AbortController;
}

const ALLOWED_MODEL_IDS = new Set(DEFAULT_MODELS.map((m) => m.id));

function cleanSubTitle(role: string, prompt: string): string {
  const goal = String(prompt || '').replace(/\s+/g, ' ').trim().slice(0, 18);
  return goal ? `${role}：${goal}` : role;
}

function stripMdSnippet(text: string, maxLen = 110, lang: 'en' | 'zh-CN' = 'zh-CN'): string {
  let s = String(text || '');
  if (lang === 'zh-CN') {
    const stripped = s.replace(/^\s*(?:(?:I'll|I will|Let me|I am going to|I'm going to)\s+[^.\n]{0,120}\.\s*)+/i, '').trim();
    if (stripped && /[\u4e00-\u9fff]/.test(stripped)) s = stripped;
  }
  s = s
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

/**
 * L2 Flat Delegation Orchestrator.
 * Every delegated subagent is a flat peer conversation inside DSH (`kind='subagent'` in DB),
 * hidden from the user sidebar list, linked to its parent task in L2, and strictly bounded
 * by depth < 1, fanout limit, permission attenuation, watchdog stall detection, and precise cancellation.
 */
export class DelegationOrchestrator {
  readonly maxFanout: number;
  readonly staleSubagentMs: number;
  readonly watchdogIntervalMs: number;
  private readonly storage: SqliteKvStore;
  private readonly wsHub: ControlWsHub;
  private readonly bus: ClusterEventBus;
  private readonly nodeId: string;
  private readonly activeByParent = new Map<string, Set<string>>();
  private readonly runningSubagents = new Map<string, RunningSubagentEntry>();
  private readonly taskToSubConv = new Map<string, string>();
  private readonly taskArtifacts = new Map<string, SubagentArtifact[]>();
  private readonly pendingParentReplies = new Map<string, {
    subConvId: string;
    ownerKey: string;
    parentConvId: string;
    role: string;
    question: string;
    resolve: (val: { ok: boolean; reply?: string; error?: string; instruction?: string }) => void;
    timer: ReturnType<typeof setTimeout>;
    keepAlive: ReturnType<typeof setInterval>;
  }>();
  private readonly askParentCounts = new Map<string, number>();
  private executor: SubagentExecutor | null = null;
  private parentStepRecorder: ((parentTaskId: string, step: Record<string, any>) => void) | null = null;
  private onAsyncComplete: ((ev: SubagentAsyncCompletion) => void) | null = null;
  private onSubagentAskParent: ((ev: SubagentAskParentEvent) => void) | null = null;
  private onSubtaskUpdate: ((ev: SubtaskUpdateEvent) => void) | null = null;
  private onParentMilestone: ((ev: { ownerKey: string; parentTaskId: string; parentConvId: string; milestone: TaskActivityMilestone; lang: 'en' | 'zh-CN' }) => void) | null = null;
  private watchdogTimer: NodeJS.Timeout | null = null;

  constructor(opts: {
    storage: SqliteKvStore;
    wsHub: ControlWsHub;
    bus: ClusterEventBus;
    nodeId: string;
    maxFanout?: number;
    staleSubagentMs?: number;
    watchdogIntervalMs?: number;
  }) {
    this.storage = opts.storage;
    this.wsHub = opts.wsHub;
    this.bus = opts.bus;
    this.nodeId = opts.nodeId;
    this.maxFanout = Math.max(1, Math.min(8, Number(opts.maxFanout ?? process.env.MIO_MAX_SUBAGENT_FANOUT ?? 4) || 4));
    this.staleSubagentMs = Math.max(100, Number(opts.staleSubagentMs ?? process.env.MIO_SUBAGENT_STALE_MS ?? 180_000) || 180_000);
    this.watchdogIntervalMs = Math.max(100, Number(opts.watchdogIntervalMs ?? process.env.MIO_SUBAGENT_WATCHDOG_MS ?? 30_000) || 30_000);
    this.watchdogTimer = setInterval(() => this.runWatchdogSweep(), this.watchdogIntervalMs);
    if (typeof this.watchdogTimer.unref === 'function') this.watchdogTimer.unref();
  }

  setExecutor(executor: SubagentExecutor): void {
    this.executor = executor;
  }

  setParentStepRecorder(fn: (parentTaskId: string, step: Record<string, any>) => void): void {
    this.parentStepRecorder = fn;
  }

  setOnAsyncComplete(fn: (ev: SubagentAsyncCompletion) => void): void {
    this.onAsyncComplete = fn;
  }

  setOnSubagentAskParent(fn: (ev: SubagentAskParentEvent) => void): void {
    this.onSubagentAskParent = fn;
  }

  setOnSubtaskUpdate(fn: (ev: SubtaskUpdateEvent) => void): void {
    this.onSubtaskUpdate = fn;
  }

  setOnParentMilestone(fn: (ev: { ownerKey: string; parentTaskId: string; parentConvId: string; milestone: TaskActivityMilestone; lang: 'en' | 'zh-CN' }) => void): void {
    this.onParentMilestone = fn;
  }

  private buildSubtaskSnapshot(entry: RunningSubagentEntry): TaskSubtaskSummary {
    return {
      subConvId: entry.subConvId,
      subTaskId: entry.subTaskId,
      role: entry.role,
      goal: entry.goal,
      status: entry.status,
      progressLabel: entry.progressLabel,
      sourceCount: entry.sourceCount,
      ...(entry.retry ? { retry: entry.retry, maxRetries: entry.maxRetries || 5 } : {}),
      ...(entry.summary ? { summary: entry.summary } : {}),
      milestones: entry.milestones.slice(),
      updatedAt: Date.now(),
    };
  }

  private emitSubtaskUpdate(
    entry: RunningSubagentEntry,
    extra?: { deliverable?: TaskDeliverable; source?: TaskSourceItem },
  ): void {
    this.onSubtaskUpdate?.({
      ownerKey: entry.ownerKey,
      parentTaskId: entry.parentTaskId,
      parentConvId: entry.parentConvId,
      subtask: this.buildSubtaskSnapshot(entry),
      ...(extra?.deliverable ? { deliverable: extra.deliverable } : {}),
      ...(extra?.source ? { source: extra.source } : {}),
    });
  }

  hasRunningSubagentsForParentTask(ownerKey: string, parentTaskId: string): boolean {
    if (!parentTaskId) return false;
    for (const entry of this.runningSubagents.values()) {
      if (entry.ownerKey === ownerKey && entry.parentTaskId === parentTaskId && !entry.cancelled) {
        return true;
      }
    }
    return false;
  }

  recordSubagentMilestone(
    subConvId: string,
    milestone: TaskActivityMilestone,
    extra?: { deliverable?: TaskDeliverable; source?: TaskSourceItem },
  ): void {
    const entry = this.runningSubagents.get(subConvId);
    if (!entry || entry.cancelled) return;
    entry.lastEventAt = Date.now();
    entry.milestones = appendOrAggregateMilestone(entry.milestones, { ...milestone, subRole: entry.role }, entry.lang);
    if (extra?.source) entry.sourceCount += 1;
    entry.progressLabel = milestone.label;
    if (entry.status === 'waiting_approval' || entry.status === 'consulting') {
      entry.status = 'running';
    }
    this.emitSubtaskUpdate(entry, extra);
  }

  private settlePendingRepliesForSubagent(subConvId: string, error: string): void {
    for (const [mid, p] of [...this.pendingParentReplies.entries()]) {
      if (p.subConvId !== subConvId) continue;
      clearTimeout(p.timer);
      clearInterval(p.keepAlive);
      this.pendingParentReplies.delete(mid);
      p.resolve({ ok: false, error });
    }
  }

  async askParent(
    ownerKey: string,
    subConvId: string,
    req: { kind?: string; question?: string; options?: unknown; needReply?: boolean; timeoutMs?: number },
  ): Promise<{ ok: boolean; msgId?: string; delivered?: boolean; reply?: string; error?: string; instruction?: string }> {
    const entry = this.runningSubagents.get(subConvId);
    if (!entry || entry.ownerKey !== ownerKey || entry.cancelled) {
      return { ok: false, error: 'SUBAGENT_NOT_RUNNING' };
    }
    const question = String(req.question || '').trim().slice(0, 1200);
    if (!question) return { ok: false, error: 'EMPTY_QUESTION' };
    const usedCount = this.askParentCounts.get(subConvId) || 0;
    if (usedCount >= 2) {
      return {
        ok: false,
        error: 'MAX_ASK_PARENT_REACHED',
        instruction: entry.lang === 'en'
          ? 'You have reached the mid-task consultation limit (2). Wrap up concisely with what you already have.'
          : '已达到本轮向主代理请示次数上限（2次），请基于现有信息收敛结论并结束本轮任务。',
      };
    }
    this.askParentCounts.set(subConvId, usedCount + 1);

    const rawKind = String(req.kind || 'scope_clarification');
    const kind: SubagentAskParentEvent['kind'] = (
      rawKind === 'blocker' || rawKind === 'progress' || rawKind === 'escalation'
    ) ? rawKind : 'scope_clarification';
    const options = Array.isArray(req.options)
      ? req.options.map((o) => String(o || '').trim()).filter(Boolean).slice(0, 4)
      : [];
    const needReply = req.needReply !== false;
    const msgId = `ask-${crypto.randomBytes(4).toString('hex')}`;
    const askTitle = entry.lang === 'en' ? 'Consulted Main Agent' : '向主代理请示';
    const stepBase = {
      stepId: msgId,
      name: 'ask_parent',
      title: 'ask_parent',
      humanTitle: askTitle,
      humanDetail: options.length ? `${question}\n选项：${options.join(' / ')}` : question,
      status: needReply ? 'running' : 'done',
      isSubagent: true,
      subConvId,
      subagentRole: entry.role,
      ts: Date.now(),
    };
    entry.lastEventAt = Date.now();
    entry.status = needReply ? 'consulting' : entry.status;
    entry.progressLabel = entry.lang === 'en' ? 'Confirming task scope…' : '正在确认执行口径…';
    const consultMilestone: TaskActivityMilestone = {
      id: msgId,
      phase: 'consult',
      label: entry.lang === 'en' ? 'Confirming scope' : '确认执行口径',
      detailText: options.length
        ? `${question}\n${entry.lang === 'en' ? 'Options' : '可选方向'}：${options.join(' / ')}`
        : question,
      status: needReply ? 'running' : 'done',
      subRole: entry.role,
      ts: Date.now(),
    };
    this.recordSubagentMilestone(subConvId, consultMilestone);
    this.recordSubagentStep(subConvId, stepBase);

    const ev: SubagentAskParentEvent = {
      ownerKey: entry.ownerKey,
      parentConvId: entry.parentConvId,
      parentTaskId: entry.parentTaskId,
      subConvId: entry.subConvId,
      subTaskId: entry.subTaskId,
      role: entry.role,
      msgId,
      kind,
      question,
      options,
      needReply,
      lang: entry.lang,
    };

    if (!needReply) {
      this.onSubagentAskParent?.(ev);
      return { ok: true, msgId, delivered: true, reply: 'NOTIFIED_PARENT' };
    }

    const timeoutMs = Math.max(5_000, Math.min(Number(req.timeoutMs || 75_000), 120_000));
    const waitResult = await new Promise<{ ok: boolean; reply?: string; error?: string; instruction?: string }>((resolve) => {
      let settled = false;
      const done = (val: { ok: boolean; reply?: string; error?: string; instruction?: string }) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearInterval(keepAlive);
        entry.ctrl.signal.removeEventListener('abort', onAbort);
        this.pendingParentReplies.delete(msgId);
        resolve(val);
      };
      const onAbort = () => done({ ok: false, error: 'SUBAGENT_CANCELLED' });
      const keepAlive = setInterval(() => {
        if (this.runningSubagents.has(subConvId)) entry.lastEventAt = Date.now();
      }, 15_000);
      if (typeof keepAlive.unref === 'function') keepAlive.unref();
      const timer = setTimeout(() => {
        done({
          ok: false,
          error: 'PARENT_REPLY_TIMEOUT',
          instruction: entry.lang === 'en'
            ? 'Main agent did not reply in time (may be waiting on user input). Summarize your current progress and open question, then end this turn so main agent can resume via your subConvId.'
            : '主代理未在时限内直接回复（可能正在等待用户确认）。请先总结当前已有进展和需要确认的范围问题并结束本轮，等待主代理后续用你的 subConvId 续跑。',
        });
      }, timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();

      this.pendingParentReplies.set(msgId, {
        subConvId,
        ownerKey: entry.ownerKey,
        parentConvId: entry.parentConvId,
        role: entry.role,
        question,
        resolve: done,
        timer,
        keepAlive,
      });
      entry.ctrl.signal.addEventListener('abort', onAbort, { once: true });
      this.onSubagentAskParent?.(ev);
    });

    const mergedDetail = waitResult.ok
      ? `${entry.lang === 'en' ? 'Question' : '确认事项'}：${question}\n\n${entry.lang === 'en' ? 'Decision' : '已确认口径'}：${waitResult.reply || ''}`
      : `${entry.lang === 'en' ? 'Question' : '确认事项'}：${question}\n\n${entry.lang === 'en' ? 'Note' : '说明'}：${entry.lang === 'en' ? 'No immediate reply; continuing with best judgment.' : '未在时限内收到回复，先基于现有进展收敛。'}`;
    if (this.runningSubagents.has(subConvId)) {
      entry.status = 'running';
      entry.progressLabel = waitResult.ok
        ? (entry.lang === 'en' ? 'Scope confirmed, continuing…' : '已确认口径，继续推进…')
        : (entry.lang === 'en' ? 'Continuing…' : '继续整理中…');
      this.recordSubagentMilestone(subConvId, {
        ...consultMilestone,
        label: entry.lang === 'en' ? 'Confirmed scope' : '确认执行口径',
        detailText: mergedDetail,
        status: 'done',
        ts: Date.now(),
      });
      this.recordSubagentStep(subConvId, { ...stepBase, status: 'done', humanDetail: mergedDetail, ts: Date.now() });
    }
    return { ok: waitResult.ok, msgId, reply: waitResult.reply, error: waitResult.error, instruction: waitResult.instruction };
  }

  replyToSubagent(
    ownerKey: string,
    req: { subConvId: string; msgId?: string; reply: string },
  ): { ok: boolean; delivered: boolean; mode: string; subConvId: string; msgId?: string; hint?: string; error?: string } {
    const subConvId = String(req.subConvId || '').trim();
    const reply = String(req.reply || '').trim().slice(0, 2000);
    if (!subConvId) return { ok: false, delivered: false, mode: 'invalid', subConvId: '', error: 'MISSING_SUB_CONV_ID' };
    if (!reply) return { ok: false, delivered: false, mode: 'invalid', subConvId, error: 'EMPTY_REPLY' };

    let targetId = req.msgId ? String(req.msgId).trim() : '';
    let pending = targetId ? this.pendingParentReplies.get(targetId) : undefined;
    if (pending && (pending.ownerKey !== ownerKey || pending.subConvId !== subConvId)) {
      pending = undefined;
      targetId = '';
    }
    if (!pending) {
      for (const [mid, p] of [...this.pendingParentReplies.entries()].reverse()) {
        if (p.ownerKey === ownerKey && p.subConvId === subConvId) {
          pending = p;
          targetId = mid;
          break;
        }
      }
    }
    if (!pending) {
      return {
        ok: true,
        delivered: false,
        mode: 'not_waiting',
        subConvId,
        hint: '该子代理当前未处于请示等待中（可能已在执行或已结束本轮）。如需继续交流或下发新范围，请调用 delegate_task 并传入此 subConvId 续跑。',
      };
    }
    pending.resolve({ ok: true, reply });
    const entry = this.runningSubagents.get(subConvId);
    if (entry) {
      const en = entry.lang === 'en';
      this.onParentMilestone?.({
        ownerKey: entry.ownerKey,
        parentTaskId: entry.parentTaskId,
        parentConvId: entry.parentConvId,
        lang: entry.lang,
        milestone: {
          id: `reply-${targetId}`,
          phase: 'consult',
          label: en ? `Replied to ${entry.role}` : `答复请示：${entry.role}`,
          detailText: en
            ? `Subagent asked: ${pending.question}\n\nMain agent replied: ${reply}`
            : `子代理请示：${pending.question}\n\n主代理答复：${reply}`,
          status: 'done',
          ts: Date.now(),
        },
      });
    }
    return { ok: true, delivered: true, mode: 'live_reply', subConvId, msgId: targetId };
  }

  stopWatchdog(): void {
    if (this.watchdogTimer) {
      clearInterval(this.watchdogTimer);
      this.watchdogTimer = null;
    }
  }

  touchSubagentActivity(subConvId: string): void {
    const entry = this.runningSubagents.get(subConvId);
    if (entry) {
      entry.lastEventAt = Date.now();
    }
  }

  updateSubagentMetadata(ownerKey: string, subTaskId: string, meta: { title?: string; summary?: string }): boolean {
    const subConvId = this.taskToSubConv.get(subTaskId);
    if (!subConvId) return false;
    const entry = this.runningSubagents.get(subConvId);
    if (!entry || entry.ownerKey !== ownerKey) return false;
    entry.lastEventAt = Date.now();
    if (meta.title) entry.title = String(meta.title).trim().slice(0, 36);
    const summaryText = meta.summary
      ? String(meta.summary).trim().slice(0, 140)
      : stripMdSnippet(entry.steps[entry.steps.length - 1]?.humanTitle || '', 100, entry.lang);
    this.upsertTrace(entry.ownerKey, {
      taskId: entry.subTaskId,
      conversationId: entry.parentConvId,
      subConvId: entry.subConvId,
      role: entry.role,
      isSubagentTrace: true,
      prompt: entry.prompt.slice(0, 200),
      title: entry.title,
      status: 'running',
      summary: summaryText,
      spans: entry.steps.slice(),
      artifacts: entry.artifacts.slice(),
      ts: entry.startedAt,
    });
    this.wsHub.broadcastOwner(entry.ownerKey, {
      type: 'trace.updated',
      taskId: entry.subTaskId,
      conversationId: entry.parentConvId,
      subConvId: entry.subConvId,
      status: 'running',
      title: entry.title,
    });
    return true;
  }

  recordSubagentStep(subConvId: string, step: Record<string, any>): void {
    const entry = this.runningSubagents.get(subConvId);
    if (!entry) return;
    entry.lastEventAt = Date.now();
    const idx = entry.steps.findIndex((s) => s.stepId === step.stepId);
    if (idx >= 0) entry.steps[idx] = { ...entry.steps[idx], ...step };
    else entry.steps.push(step);
    // Do NOT create peer isSubagentTrace cards; progress flows into parent TaskActivityRecord via onSubtaskUpdate.
  }

  recordSubagentRetry(subConvId: string, retry: number, maxRetries: number, _delayMs = 0, _reason = ''): void {
    const entry = this.runningSubagents.get(subConvId);
    if (!entry || entry.cancelled) return;
    entry.lastEventAt = Date.now();
    entry.retry = retry;
    entry.maxRetries = maxRetries;
    entry.progressLabel = entry.lang === 'en'
      ? `Reconnecting model (${retry}/${maxRetries})…`
      : `模型重连 (${retry}/${maxRetries})…`;
    this.emitSubtaskUpdate(entry);
  }

  getSubagentRole(subConvId: string): string {
    return this.runningSubagents.get(subConvId)?.role || '';
  }

  recordSubagentWaitingApproval(subConvId: string, label: string): void {
    const entry = this.runningSubagents.get(subConvId);
    if (!entry || entry.cancelled) return;
    entry.lastEventAt = Date.now();
    const cleanLabel = String(label || '').trim();
    entry.status = 'waiting_approval';
    entry.progressLabel = entry.lang === 'en'
      ? `Waiting for approval: ${cleanLabel}`
      : `等待你批准：${cleanLabel}`;
    this.emitSubtaskUpdate(entry);
  }

  recordSubagentArtifact(subTaskId: string, artifact: SubagentArtifact): void {
    if (!subTaskId || !artifact?.path) return;
    const list = this.taskArtifacts.get(subTaskId) || [];
    if (!list.some((a) => a.scope === artifact.scope && a.path === artifact.path)) {
      list.push(artifact);
      this.taskArtifacts.set(subTaskId, list);
    }
    const subConvId = this.taskToSubConv.get(subTaskId);
    if (subConvId) {
      const entry = this.runningSubagents.get(subConvId);
      if (entry) {
        entry.lastEventAt = Date.now();
        if (!entry.artifacts.some((a) => a.scope === artifact.scope && a.path === artifact.path)) {
          entry.artifacts.push(artifact);
        }
      }
    }
  }

  private upsertTrace(ownerKey: string, trace: Record<string, any>): void {
    const raw = this.storage.get<any[]>('task_traces', ownerKey, []);
    const list = Array.isArray(raw) ? raw.filter((x) => String(x?.taskId) !== String(trace.taskId)) : [];
    list.unshift(trace);
    this.storage.set('task_traces', ownerKey, list.slice(0, 60));
  }

  private runWatchdogSweep(): void {
    const now = Date.now();
    for (const [subConvId, entry] of [...this.runningSubagents.entries()]) {
      if (entry.cancelled) continue;
      if (now - entry.lastEventAt > this.staleSubagentMs) {
        entry.cancelled = true;
        entry.ctrl.abort(new Error('WATCHDOG_STALLED'));
        this.settlePendingRepliesForSubagent(subConvId, 'WATCHDOG_STALLED');
        this.bus.publish(`cancel:${entry.subTaskId}`, 'task.cancel', { ownerKey: entry.ownerKey, taskId: entry.subTaskId }, this.nodeId);
        this.storage.updateConversationMeta(entry.ownerKey, subConvId, {
          status: 'failed',
          resultSummary: 'STALLED_WATCHDOG',
        });
        this.runningSubagents.delete(subConvId);
        this.taskToSubConv.delete(entry.subTaskId);
        const stallMsg = entry.lang === 'en'
          ? 'Subagent stopped responding and was aborted automatically by watchdog.'
          : '子代理长时间无响应，后台巡检已自动中止该任务。';
        entry.status = 'error';
        entry.progressLabel = stallMsg;
        entry.summary = stallMsg;
        this.emitSubtaskUpdate(entry);
        this.onAsyncComplete?.({
          ownerKey: entry.ownerKey,
          parentConvId: entry.parentConvId,
          parentTaskId: entry.parentTaskId,
          subConvId: entry.subConvId,
          subTaskId: entry.subTaskId,
          role: entry.role,
          status: 'stalled',
          summary: stallMsg,
          artifacts: entry.artifacts.slice(),
          lang: entry.lang,
        });
      }
    }
  }

  cancelSubagent(ownerKey: string, subConvId: string): { ok: boolean; cancelled: boolean; subConvId: string } {
    if (!subConvId) return { ok: false, cancelled: false, subConvId: '' };
    const entry = this.runningSubagents.get(subConvId);
    if (entry && entry.ownerKey === ownerKey) {
      entry.cancelled = true;
      entry.ctrl.abort(new Error('USER_CANCELLED'));
      this.settlePendingRepliesForSubagent(subConvId, 'USER_CANCELLED');
      this.askParentCounts.delete(subConvId);
      this.bus.publish(`cancel:${entry.subTaskId}`, 'task.cancel', { ownerKey, taskId: entry.subTaskId }, this.nodeId);
      this.storage.updateConversationMeta(ownerKey, subConvId, { status: 'cancelled' });
      this.runningSubagents.delete(subConvId);
      this.taskToSubConv.delete(entry.subTaskId);
      const cancelMsg = entry.lang === 'en' ? 'Stopped by user' : '已由用户停止';
      entry.status = 'cancelled';
      entry.progressLabel = cancelMsg;
      entry.summary = cancelMsg;
      this.emitSubtaskUpdate(entry);
      this.onParentMilestone?.({
        ownerKey,
        parentTaskId: entry.parentTaskId,
        parentConvId: entry.parentConvId,
        lang: entry.lang,
        milestone: {
          id: `delegate-${subConvId}`,
          phase: 'collab',
          label: entry.lang === 'en' ? `Delegated: ${entry.role}` : `委派协作：${entry.role}`,
          detailText: cancelMsg,
          status: 'cancelled',
          ts: Date.now(),
        },
      });
      this.wsHub.broadcastOwner(ownerKey, {
        type: 'subagent.cancelled',
        conversationId: entry.parentConvId,
        subConvId,
      });
      return { ok: true, cancelled: true, subConvId };
    }
    const conv = this.storage.getConversation(ownerKey, subConvId);
    if (conv && conv.kind === 'subagent') {
      this.storage.updateConversationMeta(ownerKey, subConvId, { status: 'cancelled' });
      const childTaskId = String((conv.activeSandbox as any)?.childTaskId || '');
      if (childTaskId) {
        this.bus.publish(`cancel:${childTaskId}`, 'task.cancel', { ownerKey, taskId: childTaskId }, this.nodeId);
      }
      return { ok: true, cancelled: true, subConvId };
    }
    return { ok: false, cancelled: false, subConvId };
  }

  async delegateTask(
    ctx: RequestCtx,
    parentAuth: CapabilityClaims,
    req: DelegateRunRequest,
  ): Promise<DelegateRunResult> {
    if (!this.executor) {
      return { ok: false, error: 'DELEGATION_EXECUTOR_UNAVAILABLE' };
    }
    if (Number(parentAuth.depth || 0) >= 1) {
      return { ok: false, error: 'MAX_DELEGATION_DEPTH' };
    }
    const parentTaskId = String(parentAuth.taskId || '');
    const parentConvId = String(parentAuth.conversationId || ctx.conversationId || 'conv-default');
    const lang: 'en' | 'zh-CN' = req.lang || parentAuth.lang || (ctx.lang === 'zh-CN' ? 'zh-CN' : 'en');
    const role = String(req.role || (lang === 'en' ? 'Subagent' : '子代理')).trim().slice(0, 48) || (lang === 'en' ? 'Subagent' : '子代理');
    const prompt = String(req.prompt || '').trim();
    if (!prompt) {
      return { ok: false, error: 'EMPTY_DELEGATE_PROMPT' };
    }

    const activeSet = this.activeByParent.get(parentTaskId) || new Set<string>();
    const nowMs = Date.now();
    let dbRunning = 0;
    if (parentTaskId) {
      for (const child of this.storage.listChildSubagents(parentAuth.ownerKey, parentTaskId)) {
        if (child.status !== 'running') continue;
        if (nowMs - Number(child.updatedAt || 0) > this.staleSubagentMs) {
          this.storage.updateConversationMeta(parentAuth.ownerKey, child.conversationId, {
            status: 'interrupted',
            resultSummary: child.resultSummary || 'INTERRUPTED_STALE_HEARTBEAT',
          });
          continue;
        }
        dbRunning += 1;
      }
    }
    let ownerRunning = 0;
    for (const r of this.runningSubagents.values()) {
      if (r.ownerKey === parentAuth.ownerKey && !r.cancelled) ownerRunning += 1;
    }
    if (Math.max(activeSet.size, dbRunning, ownerRunning) >= this.maxFanout) {
      return { ok: false, error: 'MAX_SUBAGENT_FANOUT' };
    }

    // Permission attenuation: child scope can NEVER exceed parent scope
    const childScope: CapabilityScope =
      req.scope === 'inherit' && parentAuth.scope === 'full' ? 'full' : 'readonly';
    const mode: 'spawn' | 'fork' = req.mode === 'fork' ? 'fork' : 'spawn';
    const chosenModel = (req.model && ALLOWED_MODEL_IDS.has(req.model)) ? req.model : undefined;

    // Reuse existing subagent conversation when subConvId belongs to same owner
    let subConv = null;
    if (req.subConvId) {
      const cand = this.storage.getConversation(parentAuth.ownerKey, req.subConvId);
      if (cand && cand.kind === 'subagent' && cand.parentConvId === parentConvId) subConv = cand;
    }
    if (!subConv) {
      const parentConv = this.storage.getConversation(parentAuth.ownerKey, parentConvId);
      subConv = this.storage.createSubagentConversation(parentAuth.ownerKey, {
        parentConvId,
        parentTaskId,
        depth: 1,
        roleLabel: role,
        mode,
        headMessageId: mode === 'fork' ? (parentConv?.headMessageId || null) : null,
      });
    }
    const subTaskId = `subtask-${crypto.randomBytes(5).toString('hex')}`;
    this.storage.updateConversationMeta(parentAuth.ownerKey, subConv.conversationId, {
      status: 'running',
      activeSandbox: { childTaskId: subTaskId },
    });

    activeSet.add(subTaskId);
    this.activeByParent.set(parentTaskId, activeSet);
    this.taskToSubConv.set(subTaskId, subConv.conversationId);
    this.taskArtifacts.set(subTaskId, []);

    const goalSnippet = prompt.replace(/\s+/g, ' ').trim().slice(0, 36);
    const stepId = `delegate-${subConv.conversationId}-${subTaskId}`;
    const friendlyStartTitle = lang === 'en'
      ? `Delegated to ${role}: ${goalSnippet}`
      : `委派给「${role}」：${goalSnippet}`;
    const startStep = {
      stepId,
      title: `delegate:${role}`,
      humanTitle: friendlyStartTitle,
      humanDetail: prompt.slice(0, 8000),
      stepCategory: 'subagent',
      isSubagent: false,
      subagentRole: role,
      subConvId: subConv.conversationId,
      status: 'running',
      ts: Date.now(),
    };
    this.parentStepRecorder?.(parentTaskId, startStep);
    this.wsHub.broadcastOwner(parentAuth.ownerKey, {
      type: 'task.step',
      conversationId: parentConvId,
      taskId: parentTaskId,
      ...startStep,
    });

    const entry: RunningSubagentEntry = {
      subConvId: subConv.conversationId,
      subTaskId,
      ownerKey: parentAuth.ownerKey,
      parentTaskId,
      parentConvId,
      role,
      prompt,
      title: cleanSubTitle(role, prompt),
      goal: goalSnippet,
      lang,
      startedAt: Date.now(),
      lastEventAt: Date.now(),
      cancelled: false,
      status: 'running',
      progressLabel: lang === 'en' ? 'Starting…' : '正在启动…',
      sourceCount: 0,
      milestones: [],
      artifacts: [],
      steps: [],
      ctrl: new AbortController(),
    };
    this.runningSubagents.set(subConv.conversationId, entry);
    this.onParentMilestone?.({
      ownerKey: parentAuth.ownerKey,
      parentTaskId,
      parentConvId,
      lang,
      milestone: {
        id: `delegate-${subConv.conversationId}`,
        phase: 'collab',
        label: lang === 'en' ? `Delegated: ${role}` : `委派协作：${role}`,
        detailText: prompt.slice(0, 1200),
        status: 'running',
        ts: Date.now(),
      },
    });

    const runExecution = async (): Promise<DelegateRunResult> => {
      const heartbeatIntervalMs = Math.max(50, Math.min(10_000, Math.floor(this.staleSubagentMs / 3)));
      const heartbeatTimer = setInterval(() => {
        try {
          if (!entry.cancelled) {
            this.storage.updateConversationMeta(parentAuth.ownerKey, subConv!.conversationId, { status: 'running' });
          }
        } catch {}
      }, heartbeatIntervalMs);
      if (typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

      try {
        const subCtx: RequestCtx = {
          ...ctx,
          tenantId: parentAuth.tenantId,
          userId: parentAuth.userId,
          ownerKey: parentAuth.ownerKey,
          conversationId: subConv!.conversationId,
          lang,
        };
        const subPrompt = prompt;
        const res = await this.executor!.runSubagentTurn(subCtx, {
          taskId: subTaskId,
          conversationId: subConv!.conversationId,
          prompt: subPrompt,
          depth: 1,
          scope: childScope,
          parentTaskId,
          parentConvId,
          roleLabel: role,
          model: chosenModel,
          lang,
        });
        const collectedArtifacts = this.taskArtifacts.get(subTaskId) || entry.artifacts || [];
        const summary = String(res.text || res.error || '').trim().slice(0, 2000);
        const finalStatus = (res.cancelled || entry.cancelled) ? 'cancelled' : (res.ok ? 'done' : 'failed');
        this.storage.updateConversationMeta(parentAuth.ownerKey, subConv!.conversationId, {
          status: finalStatus,
          resultSummary: summary,
        });

        const doneStep = {
          stepId,
          title: `delegate:${role}`,
          humanTitle: friendlyStartTitle,
          humanDetail: summary.slice(0, 8000),
          stepCategory: 'subagent',
          isSubagent: false,
          subagentRole: role,
          subConvId: subConv!.conversationId,
          status: finalStatus === 'done' ? 'done' : (finalStatus === 'cancelled' ? 'cancelled' : 'error'),
          ts: Date.now(),
        };
        this.parentStepRecorder?.(parentTaskId, doneStep);
        this.wsHub.broadcastOwner(parentAuth.ownerKey, {
          type: 'task.step',
          conversationId: parentConvId,
          taskId: parentTaskId,
          ...doneStep,
        });
        const subSummaryStep = {
          stepId: `sub-${subConv!.conversationId}-${subTaskId}-summary`,
          title: 'subagent.summary',
          humanTitle: lang === 'en' ? 'Subagent Summary' : '子代理执行总结',
          humanDetail: summary.slice(0, 4000),
          stepCategory: 'subagent',
          isSubagent: true,
          subagentRole: role,
          subConvId: subConv!.conversationId,
          status: finalStatus === 'done' ? 'done' : 'error',
          ts: Date.now(),
        };
        this.parentStepRecorder?.(parentTaskId, subSummaryStep);
        this.wsHub.broadcastOwner(parentAuth.ownerKey, {
          type: 'task.step',
          conversationId: parentConvId,
          taskId: parentTaskId,
          ...subSummaryStep,
        });

        if (req.async && !entry.cancelled) {
          entry.status = finalStatus === 'done' ? 'done' : (finalStatus === 'cancelled' ? 'cancelled' : 'error');
          entry.summary = cleanCustomerSummary(summary, lang, 160);
          entry.progressLabel = entry.status === 'done'
            ? (lang === 'en' ? 'Completed' : '已完成')
            : (entry.status === 'cancelled' ? (lang === 'en' ? 'Stopped' : '已停止') : (lang === 'en' ? 'Failed' : '未完成'));
          entry.retry = undefined;
          entry.maxRetries = undefined;
          this.runningSubagents.delete(subConv!.conversationId);
          this.emitSubtaskUpdate(entry);
          this.onParentMilestone?.({
            ownerKey: parentAuth.ownerKey,
            parentTaskId,
            parentConvId,
            lang,
            milestone: {
              id: `delegate-${subConv!.conversationId}`,
              phase: 'collab',
              label: lang === 'en' ? `Delegated: ${role}` : `委派协作：${role}`,
              detailText: `${lang === 'en' ? 'Assigned goal' : '委派目标'}：${prompt.slice(0, 400)}\n\n${lang === 'en' ? 'Summary' : '回报小结'}：${cleanCustomerSummary(summary, lang, 400)}`,
              status: entry.status === 'done' ? 'done' : (entry.status === 'cancelled' ? 'cancelled' : 'error'),
              ts: Date.now(),
            },
          });
          this.onAsyncComplete?.({
            ownerKey: parentAuth.ownerKey,
            parentConvId,
            parentTaskId,
            subConvId: subConv!.conversationId,
            subTaskId,
            role,
            status: finalStatus === 'done' ? 'done' : 'failed',
            summary,
            artifacts: collectedArtifacts,
            lang,
          });
        }

        this.bus.publish(`delegate.done:${parentTaskId}`, 'delegate.done', {
          ownerKey: parentAuth.ownerKey,
          subConvId: subConv!.conversationId,
          status: finalStatus,
        }, this.nodeId);

        return {
          ok: res.ok && !res.cancelled,
          subConvId: subConv!.conversationId,
          subTaskId,
          role,
          status: finalStatus,
          summary,
          artifacts: collectedArtifacts,
          ...(res.error ? { error: res.error } : {}),
        };
      } catch (err: any) {
        const msg = String(err?.message || err).slice(0, 300);
        try {
          this.storage.updateConversationMeta(parentAuth.ownerKey, subConv!.conversationId, {
            status: 'failed',
            resultSummary: msg,
          });
        } catch {}
        if (req.async && !entry.cancelled) {
          entry.status = 'error';
          entry.summary = msg.slice(0, 160);
          entry.progressLabel = lang === 'en' ? 'Failed' : '未完成';
          entry.retry = undefined;
          entry.maxRetries = undefined;
          this.runningSubagents.delete(subConv!.conversationId);
          this.emitSubtaskUpdate(entry);
          this.onParentMilestone?.({
            ownerKey: parentAuth.ownerKey,
            parentTaskId,
            parentConvId,
            lang,
            milestone: {
              id: `delegate-${subConv!.conversationId}`,
              phase: 'collab',
              label: lang === 'en' ? `Delegated: ${role}` : `委派协作：${role}`,
              detailText: `${lang === 'en' ? 'Assigned goal' : '委派目标'}：${prompt.slice(0, 400)}\n\n${lang === 'en' ? 'Summary' : '回报小结'}：${cleanCustomerSummary(summary, lang, 400)}`,
              status: entry.status === 'done' ? 'done' : (entry.status === 'cancelled' ? 'cancelled' : 'error'),
              ts: Date.now(),
            },
          });
          this.onAsyncComplete?.({
            ownerKey: parentAuth.ownerKey,
            parentConvId,
            parentTaskId,
            subConvId: subConv!.conversationId,
            subTaskId,
            role,
            status: 'failed',
            summary: msg,
            artifacts: this.taskArtifacts.get(subTaskId) || [],
            lang,
          });
        }
        return { ok: false, subConvId: subConv!.conversationId, subTaskId, role, status: 'failed', error: msg };
      } finally {
        clearInterval(heartbeatTimer);
        this.settlePendingRepliesForSubagent(subConv!.conversationId, 'SUBAGENT_ENDED');
        this.askParentCounts.delete(subConv!.conversationId);
        this.runningSubagents.delete(subConv!.conversationId);
        this.taskToSubConv.delete(subTaskId);
        this.taskArtifacts.delete(subTaskId);
        activeSet.delete(subTaskId);
        if (activeSet.size === 0) this.activeByParent.delete(parentTaskId);
      }
    };

    if (req.async) {
      this.emitSubtaskUpdate(entry);
      void runExecution();
      return {
        ok: true,
        dispatched: true,
        subConvId: subConv.conversationId,
        subTaskId,
        role,
        status: 'running',
        message: lang === 'en'
          ? 'Subagent dispatched in background. If the user asked for more parallel subagents, call `delegate_task` for them NOW in the same turn; otherwise reply concisely and wait for automatic wakeup.'
          : '子代理已在后台启动执行（并行运行中）。如果用户还要求并发派出其他子代理，请立即在同一轮继续调用 delegate_task；若已全部派出，现在即可简洁告知用户并进入等待状态，结果会自动回报。',
      };
    }

    return runExecution();
  }

  cancelChildrenOfTask(ownerKey: string, parentTaskId: string): number {
    if (!parentTaskId) return 0;
    const children = this.storage.listChildSubagents(ownerKey, parentTaskId);
    let count = 0;
    for (const c of children) {
      if (c.status !== 'running') continue;
      this.cancelSubagent(ownerKey, c.conversationId);
      count += 1;
    }
    const localSet = this.activeByParent.get(parentTaskId);
    if (localSet) {
      for (const tid of [...localSet]) {
        this.bus.publish(`cancel:${tid}`, 'task.cancel', { ownerKey, taskId: tid }, this.nodeId);
        count += 1;
      }
    }
    return count;
  }
}
