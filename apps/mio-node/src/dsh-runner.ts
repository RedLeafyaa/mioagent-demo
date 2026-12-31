import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { LlmConfig } from './models.ts';
import type { RequestCtx } from './auth.ts';
import type { ControlWsHub } from './ws-hub.ts';
import type { SqliteKvStore } from './storage.ts';
import type { WorkspacePlugin } from './plugins/workspace.ts';
import type { UserFilesPlugin } from './plugins/user-files.ts';
import type { ConnectorsPlugin } from './plugins/connectors.ts';
import type { PersonaMemoryPlugin } from './plugins/persona-memory.ts';
import type { ApprovalsPlugin } from './plugins/approvals.ts';
import type { BrowserV4Proxy } from './browser-proxy.ts';
import type { ClusterEventBus, TenantConcurrencyLimiter } from './cluster-adapters.ts';
import type { McpGateway } from './mcp-gateway.ts';
import type { DelegationOrchestrator, SubagentExecutor } from './delegation.ts';
import { DshWarmPool, resolveDshRuntime, type DshPoolEvent } from './dsh-pool.ts';
import { signCapabilityToken, type CapabilityScope } from './capability-token.ts';
import { sanitizeUserPromptTags } from './mcp-gateway.ts';
import { FIXED_SHARED_SYSTEM_PROMPT } from '../../../packages/l1_dsh_engine/bridges/mio-shared-prompt.js';
import {
  appendOrAggregateMilestone,
  buildCustomerMilestone,
  buildLiveProgressSummary,
  cleanCustomerSummary,
  deriveActivityCategory,
  refineTaskTitle,
  stripProcessNarration,
  type TaskActivityMilestone,
  type TaskActivityRecord,
  type TaskDeliverable,
  type TaskSourceItem,
} from './activity-presenter.ts';

export { resolveDshRuntime };

export interface AgentTaskExecutor {
  run(
    req: {
      taskId: string;
      conversationKey: string;
      conversationId: string;
      tenantId: string;
      userId: string;
      ownerKey: string;
      capabilityToken: string;
      depth: number;
      scope: CapabilityScope;
      model: string;
      lang: 'en' | 'zh-CN';
      systemPrompt: string;
      prompt: string;
      seedMessages: Array<{ role: string; content: string }>;
      isSubagent: boolean;
    },
    onEvent: (ev: DshPoolEvent) => void,
    signal: AbortSignal,
  ): Promise<{ text: string; reason?: { kind?: string; error?: { message?: string } }; usage?: Record<string, unknown> }>;
}

export interface AgentTaskDeps {
  repoRoot: string;
  dataDir: string;
  loopbackUrl: string;
  internalSecret: string;
  nodeId: string;
  llm: LlmConfig;
  storage: SqliteKvStore;
  wsHub: ControlWsHub;
  clusterBus: ClusterEventBus;
  limiter: TenantConcurrencyLimiter;
  mcpGateway: McpGateway;
  delegation: DelegationOrchestrator;
  workspace: WorkspacePlugin;
  userFiles?: UserFilesPlugin;
  connectors: ConnectorsPlugin;
  personaMemory: PersonaMemoryPlugin;
  approvals: ApprovalsPlugin;
  browser: BrowserV4Proxy;
  dshPool?: DshWarmPool;
  taskExecutor?: AgentTaskExecutor;
  lockLeaseMs?: number;
}

function safeSlug(raw: string, fallback = 'item'): string {
  const s = String(raw || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 48);
  return s || fallback;
}

function friendlyToolTitle(toolName: string, input: any, lang: 'en' | 'zh-CN'): string {
  const t = String(toolName || '');
  const action = String(input?.action || '');
  if (t.includes('platform_settings')) {
    if (action.startsWith('preferences')) return lang === 'zh-CN' ? '更新界面偏好设置' : 'Update UI Preferences';
    if (action === 'skills.preview_url') return lang === 'zh-CN' ? '联网解析远程 Skill 仓库' : 'Inspect Remote Skill URL';
    if (action === 'skills.install') return lang === 'zh-CN' ? '创建 Skill 安装审批单' : 'Create Skill Install Approval';
    if (action.startsWith('skills.')) return lang === 'zh-CN' ? '管理工作区技能 (Skills)' : 'Manage Workspace Skills';
    if (action.startsWith('connectors.')) return lang === 'zh-CN' ? '管理 MCP 连接器' : 'Manage MCP Connectors';
    return lang === 'zh-CN' ? `平台设置 (${action || 'help'})` : `Platform Settings (${action || 'help'})`;
  }
  if (t === 'tenant_mcp_describe') return lang === 'zh-CN' ? '查询私有 MCP 工具参数' : 'Inspect Tenant MCP Schema';
  if (t === 'tenant_mcp_call') return lang === 'zh-CN' ? `调用私有 MCP (${String(input?.toolName || '')})` : `Call Tenant MCP (${String(input?.toolName || '')})`;
  if (t === 'delegate_task') return lang === 'zh-CN' ? `委派给「${String(input?.role || '子代理')}」` : `Delegated to ${String(input?.role || 'Subagent')}`;
  if (t === 'cancel_subagent') return lang === 'zh-CN' ? '停止后台子代理' : 'Stop Background Subagent';
  if (t === 'ask_parent') return lang === 'zh-CN' ? '向主代理请示' : 'Consult Main Agent';
  if (t === 'reply_subagent') return lang === 'zh-CN' ? '回复子代理' : 'Reply to Subagent';
  if (t === 'ask_user_question') return lang === 'zh-CN' ? '向用户发起选择' : 'Ask User Question';
  if (t === 'run_script') return lang === 'zh-CN' ? `运行隔离脚本 (${String(input?.language || 'bash')})` : `Run Isolated Script (${String(input?.language || 'bash')})`;
  if (t.includes('browser_')) return lang === 'zh-CN' ? '使用云端浏览器' : 'Use Cloud Browser';
  if (t.includes('workspace_')) return lang === 'zh-CN' ? '操作工作区与记忆' : 'Workspace & Memory Action';
  if (t.includes('curl_fetch')) return lang === 'zh-CN' ? '安全抓取公开网页' : 'Fetch Public Web Page';
  return t;
}

/**
 * High-Concurrency NodeAgentRunner:
 *  - Uses `DshWarmPool` (zero per-turn 5-process cold spawns, zero `stdio-mcp.ts` subprocesses)
 *  - Fixed shared system prefix + per-turn incremental `<tenant_mcp_catalog>` & memory deltas (KV Cache safe)
 *  - Real-time `reasoning.delta` & `chat.message` (`stream: 'delta'`) streaming
 *  - Immutable message-tree persistence (supports stateless container drift, 0-copy branching, hidden subagents)
 *  - Cross-container cancel & conversation re-entry lock via `ClusterEventBus`
 */
interface ActiveRunState {
  taskId: string;
  ownerKey: string;
  conversationId: string;
  status: 'running';
  phase: string;
  startedAt: number;
  updatedAt: number;
  prompt: string;
  title: string;
  customTitle?: string;
  customSummary?: string;
  partialText: string;
  thinkingText: string;
  steps: Array<Record<string, any>>;
  tracePersisted: boolean;
}

function stripMarkdownPreview(md: string, maxLen = 120): string {
  const s = String(md || '')
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return s.length > maxLen ? `${s.slice(0, maxLen)}…` : s;
}

export const INTERNAL_WAKEUP_PROMPT_RE = /^\s*\[(?:后台子代理完成回报|后台子代理中途请示|Background Subagent Update|Subagent Mid-Task Consultation)\]/i;

const FOLLOWUP_COMMENT_PREFIX = '<!--mio_followups:';

export function stripFollowupsForStream(raw: string): string {
  let out = String(raw || '').replace(/<!--\s*mio_followups\s*:[\s\S]*?-->/gi, '');
  const lastLt = out.lastIndexOf('<');
  if (lastLt >= 0) {
    const tail = out.slice(lastLt);
    if (!tail.includes('-->')) {
      const tailLower = tail.toLowerCase();
      if (FOLLOWUP_COMMENT_PREFIX.startsWith(tailLower) || /^<!--\s*mio_followups\b/i.test(tail)) {
        out = out.slice(0, lastLt);
      }
    }
  }
  return out;
}

export function extractFollowupsFromReply(raw: string): { cleanText: string; followups: string[] } {
  const input = String(raw || '');
  const followups: string[] = [];
  const seen = new Set<string>();
  const m = input.match(/<!--\s*mio_followups\s*:\s*(\[[\s\S]*?\])\s*-->/i);
  if (m && m[1]) {
    try {
      const parsed = JSON.parse(m[1]);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (typeof item !== 'string') continue;
          const clean = item.replace(/\s+/g, ' ').trim().slice(0, 40);
          if (!clean || seen.has(clean)) continue;
          seen.add(clean);
          followups.push(clean);
          if (followups.length >= 3) break;
        }
      }
    } catch { /* ignore malformed follow-up comment */ }
  }
  const cleanText = input
    .replace(/<!--\s*mio_followups\s*:[\s\S]*?-->/gi, '')
    .replace(/<!--\s*mio_followups[\s\S]*$/i, '')
    .trimEnd();
  return { cleanText, followups };
}

export function isInternalWakeupMessage(
  m: { role?: string; content?: string; text?: string; meta?: Record<string, any> | null } | null | undefined,
): boolean {
  if (!m || m.role !== 'user') return false;
  if (m.meta?.internalWakeup || m.meta?.hidden) return true;
  const body = String(m.content ?? m.text ?? '');
  return INTERNAL_WAKEUP_PROMPT_RE.test(body);
}

function stripInternalPromptBlocks(raw: string): string {
  let s = String(raw || '');
  s = s.replace(/^\s*\[User Explicitly Referenced Tools\/Docs[^\]]*\]\s*\n(?:\s*-\s+[^\n]*\n)+\s*/i, '');
  s = s.replace(/^\s*\[User Explicitly Referen[^\n]*\n?/i, '');
  s = s.replace(/\n*\s*\[User Attached Files \(temp space\)\][\s\S]*$/i, '');
  s = s.replace(/^\s*\[(?:后台子代理完成回报|后台子代理中途请示|Background Subagent Update|Subagent Mid-Task Consultation)\]\s*\n?/i, '');
  return s.trim();
}

function stripLeadingEnglishPreamble(text: string, lang: 'en' | 'zh-CN'): string {
  const s = String(text || '').trim();
  if (lang !== 'zh-CN') return s;
  const stripped = s.replace(/^(?:(?:I'll|I will|Let me|I am going to|I'm going to)\s+[^.\n]{0,120}\.\s*)+/i, '').trim();
  return stripped && /[\u4e00-\u9fff]/.test(stripped) ? stripped : s;
}

function isPureDelegationSteps(steps: Array<Record<string, any>>): boolean {
  if (!Array.isArray(steps) || steps.length === 0) return false;
  return steps.every((st) => (
    Boolean(st?.isSubagent)
    || st?.stepCategory === 'subagent'
    || String(st?.title || '').startsWith('delegate:')
    || String(st?.name || '') === 'delegate_task'
  ));
}

function cleanFallbackTitle(rawPrompt: string, lang: 'en' | 'zh-CN'): string {
  let s = stripInternalPromptBlocks(rawPrompt).replace(/\s+/g, ' ').trim();
  if (lang === 'zh-CN') {
    s = s
      .replace(/^(?:请帮我|麻烦帮我|帮我|麻烦|请问|我想让你|能不能)\s*/i, '')
      .replace(/^(?:(?:再|在|新)?(?:叫|派|让|开|建)一?个?(?:子代理|子智能体|助手|agent)[,，、\s]*(?:然后|再去|去|帮我|并)?\s*)+/i, '')
      .replace(/^(?:帮我|让(?:他|她|它|子代理|子智能体)|然后|去)\s*/i, '')
      .replace(/[。？?！!.,，;；:："'“”]+$/g, '')
      .trim();
    return s ? (s.length > 24 ? s.slice(0, 24) : s) : '对话任务';
  }
  s = s
    .replace(/^(?:please\s+)?(?:spawn|ask|have)\s+a?\s*sub-?agent\s+(?:to\s+)?/i, '')
    .replace(/[.?!]+$/g, '')
    .trim();
  return s ? (s.length > 44 ? s.slice(0, 44) : s) : 'Chat Task';
}

export class NodeAgentRunner implements SubagentExecutor {
  private readonly deps: AgentTaskDeps;
  private readonly ownsPool: boolean;
  readonly dshPool: DshWarmPool;
  readonly lockLeaseMs: number;
  private readonly activeControllers = new Map<string, { ownerKey: string; ctrl: AbortController; unsubCancel: () => void }>();
  private readonly activeModels = new Map<string, string>();
  private readonly activeRuns = new Map<string, ActiveRunState>();
  private readonly activeRunsByTaskId = new Map<string, ActiveRunState>();
  private readonly convQueues = new Map<string, Array<{ kind: 'user' | 'wakeup'; ctx: RequestCtx; body: Record<string, any>; taskId: string; text: string; createdAt: number }>>();
  private readonly manualCompacting = new Set<string>();
  private readonly disposeSubs = new Map<string, () => void>();

  constructor(deps: AgentTaskDeps) {
    this.deps = deps;
    this.lockLeaseMs = Math.max(200, Number(deps.lockLeaseMs ?? process.env.MIO_CONV_LOCK_LEASE_MS ?? 15_000) || 15_000);
    if (deps.dshPool) {
      this.dshPool = deps.dshPool;
      this.ownsPool = false;
    } else {
      this.dshPool = new DshWarmPool({
        repoRoot: deps.repoRoot,
        loopbackUrl: deps.loopbackUrl,
        internalSecret: deps.internalSecret,
        llmBaseUrl: deps.llm.baseUrl,
        llmApiKey: deps.llm.apiKey,
        defaultModel: deps.llm.defaultModel,
        dshHome: path.join(deps.dataDir, 'dsh-home'),
      });
      this.ownsPool = true;
    }
    this.deps.delegation.setExecutor(this);
    this.dshPool.setOnCompactionCommitted((ev) => {
      const convKey = ev.conversationKey || `${ev.ownerKey}:${ev.conversationId}`;
      if (!ev.ownerKey || !ev.conversationId || !ev.summary) return;
      if (this.manualCompacting.has(convKey)) return;
      try {
        const node = this.deps.storage.compactConversation(ev.ownerKey, ev.conversationId, ev.summary, { keepRecentCount: 6 });
        this.deps.wsHub.broadcastOwner(ev.ownerKey, {
          type: 'conversation.compacted',
          conversationId: ev.conversationId,
          auto: true,
          summaryNode: node,
          ts: Date.now(),
        });
      } catch { /* ignore persistence errors on transient events */ }
    });
    this.deps.delegation.setParentStepRecorder((parentTaskId, step) => {
      this.appendParentTaskStep(parentTaskId, step);
    });
    this.deps.delegation.setOnSubtaskUpdate((ev) => {
      this.mergeSubtaskIntoParentTrace(ev);
    });
    this.deps.delegation.setOnParentMilestone((ev) => {
      this.mergeParentMilestoneIntoTrace(ev);
    });
    this.deps.delegation.setOnAsyncComplete((ev) => {
      const hasArtifacts = Array.isArray(ev.artifacts) && ev.artifacts.length > 0;
      const artText = hasArtifacts
        ? `\n产出文件：\n${ev.artifacts.map((a) => `- ${a.name} (${a.scope}: ${a.path})`).join('\n')}`
        : '';
      const statusLabel = ev.status === 'done' ? '已完成' : (ev.status === 'stalled' ? '无响应已由巡检中止' : '执行失败');
      const wakeupPrompt = ev.lang === 'en'
        ? (hasArtifacts
            ? `[Background Subagent Update]\nSubagent "${ev.role}" (${ev.subConvId}) status: ${ev.status}.\nResult:\n${ev.summary}${artText}\nDeliver a concise response matching the user's message language based strictly on the report above (no need to call job_list or extra tools; if the user requested a document/report and none was saved yet, call workspace_tool doc_create now) and mention the attached files below.`
            : `[Background Subagent Update]\nSubagent "${ev.role}" (${ev.subConvId}) status: ${ev.status}.\nResult:\n${ev.summary}\nDeliver a concise, helpful response matching the user's message language directly from the report above (no need to call job_list or extra tools; if the user requested a document/report and none was saved yet, call workspace_tool doc_create now) without mentioning files.`)
        : (hasArtifacts
            ? `[后台子代理完成回报]\n子代理「${ev.role}」（${ev.subConvId}）状态：${statusLabel}。\n结果摘要：\n${ev.summary}${artText}\n请直接根据以上回报，使用与用户原消息一致的语言简洁汇报结果（无需调用 job_list 等工具；若用户要求整理为文档/报告且尚未保存，请调用 workspace_tool doc_create 生成工作区文档），并说明产出文件已附在回复下方供预览/下载/转存长期库。`
            : `[后台子代理完成回报]\n子代理「${ev.role}」（${ev.subConvId}）状态：${statusLabel}。\n结果摘要：\n${ev.summary}\n请直接根据以上回报，使用与用户原消息一致的语言向用户汇报结果摘要（无需调用 job_list 等工具；若用户要求整理为文档/报告且尚未保存，请调用 workspace_tool doc_create 生成工作区文档），语言自然简洁，不要提及“无产出文件”或任何文件字样。`);
      const wakeupCtx: RequestCtx = {
        tenantId: ev.ownerKey.split(':')[0] || 'default',
        userId: ev.ownerKey.split(':').slice(1).join(':') || 'anon',
        ownerKey: ev.ownerKey,
        conversationId: ev.parentConvId,
        sessionToken: '',
        lang: ev.lang,
        authenticated: true,
        isGuest: (ev.ownerKey.split(':')[1] || '').startsWith('guest-'),
      };
      void this.runTask(wakeupCtx, {
        conversationId: ev.parentConvId,
        prompt: wakeupPrompt,
        lang: ev.lang,
        _wakeup: true,
        _parentActivityTaskId: ev.parentTaskId,
        _wakeupArtifacts: ev.artifacts,
      });
    });
    this.deps.delegation.setOnSubagentAskParent((ev) => {
      const optText = ev.options.length ? `\n可选方向：${ev.options.join(' / ')}` : '';
      const askPrompt = ev.lang === 'en'
        ? `[Subagent Mid-Task Consultation]\nSubagent "${ev.role}" (subConvId: ${ev.subConvId}, msgId: ${ev.msgId}, kind: ${ev.kind}) is asking:\n${ev.question}${optText}\n` +
          (ev.needReply
            ? `Instructions: If you can decide directly (e.g., narrow scope, skip non-essential anti-bot site instead of opening Chrome, pick a sensible default), call \`reply_subagent({ subConvId: "${ev.subConvId}", msgId: "${ev.msgId}", reply: "..." })\` NOW so the subagent immediately continues, then give at most 1 brief sentence to the user. Only ask the user if it genuinely depends on user preference or authorization.`
            : 'Progress update only — briefly note it if helpful.')
        : `[后台子代理中途请示]\n子代理「${ev.role}」（subConvId: ${ev.subConvId}，msgId: ${ev.msgId}，类型: ${ev.kind}）向你请示：\n${ev.question}${optText}\n` +
          (ev.needReply
            ? `处理要求：如果你能直接做判断（例如收敛调研范围、跳过非必须的反爬网站避免启动 200M 云端浏览器、选择合理默认口径），请立即调用 \`reply_subagent({ subConvId: "${ev.subConvId}", msgId: "${ev.msgId}", reply: "..." })\` 回复子代理让它立刻继续，然后只用一句与用户原消息语言一致的简短提示告知已处理；只有确实依赖用户偏好或账号授权时，才向用户简短提问。不要调用 job_list 等无关工具。`
            : '以上仅为进度同步，如有必要可简短告知用户，无需调用工具。');
      const wakeupCtx: RequestCtx = {
        tenantId: ev.ownerKey.split(':')[0] || 'default',
        userId: ev.ownerKey.split(':').slice(1).join(':') || 'anon',
        ownerKey: ev.ownerKey,
        conversationId: ev.parentConvId,
        sessionToken: '',
        lang: ev.lang,
        authenticated: true,
        isGuest: (ev.ownerKey.split(':')[1] || '').startsWith('guest-'),
      };
      void this.runTask(wakeupCtx, {
        conversationId: ev.parentConvId,
        prompt: askPrompt,
        lang: ev.lang,
        _wakeup: true,
        _parentActivityTaskId: ev.parentTaskId,
      });
    });
  }

  private getTaskTraceById(ownerKey: string, taskId: string): TaskActivityRecord | null {
    const raw = this.deps.storage.get<any[]>('task_traces', ownerKey, []);
    if (!Array.isArray(raw)) return null;
    const hit = raw.find((x) => String(x?.taskId) === String(taskId));
    return hit ? (hit as TaskActivityRecord) : null;
  }

  private mergeSubtaskIntoParentTrace(ev: {
    ownerKey: string;
    parentTaskId: string;
    parentConvId: string;
    subtask: any;
    deliverable?: TaskDeliverable;
    source?: TaskSourceItem;
  }): void {
    if (!ev.parentTaskId) return;
    const run = this.activeRunsByTaskId.get(ev.parentTaskId);
    const existing = this.getTaskTraceById(ev.ownerKey, ev.parentTaskId);
    const basePrompt = existing?.prompt || run?.prompt || '';
    const lang: 'en' | 'zh-CN' = /[\u4e00-\u9fff]/.test(`${basePrompt}${ev.subtask?.role || ''}${ev.subtask?.progressLabel || ''}`) ? 'zh-CN' : 'en';
    const now = Date.now();

    const subtasks: any[] = Array.isArray(existing?.subtasks) ? existing!.subtasks.slice() : [];
    const sIdx = subtasks.findIndex((s) => s.subTaskId === ev.subtask.subTaskId || s.subConvId === ev.subtask.subConvId);
    if (sIdx >= 0) subtasks[sIdx] = { ...subtasks[sIdx], ...ev.subtask };
    else subtasks.push(ev.subtask);

    const deliverables: TaskDeliverable[] = Array.isArray(existing?.deliverables) ? existing!.deliverables.slice() : [];
    if (ev.deliverable && !deliverables.some((d) => d.kind === ev.deliverable!.kind && d.id === ev.deliverable!.id)) {
      deliverables.push(ev.deliverable);
    }

    const sources: TaskSourceItem[] = Array.isArray(existing?.sources) ? existing!.sources.slice() : [];
    if (ev.source && !sources.some((s) => s.url === ev.source!.url) && sources.length < 40) {
      sources.push(ev.source);
    }

    const milestones: TaskActivityMilestone[] = Array.isArray(existing?.milestones) ? existing!.milestones.slice() : [];
    const anyRunning = subtasks.some((s) => s.status === 'running' || s.status === 'waiting_approval' || s.status === 'consulting');
    const allCancelled = subtasks.length > 0 && subtasks.every((s) => s.status === 'cancelled');
    const category = deriveActivityCategory(milestones, subtasks, deliverables);
    const title = existing?.title || refineTaskTitle(basePrompt, run?.customTitle, category, lang);
    const liveSummary = allCancelled
      ? (lang === 'en' ? 'Stopped by user' : '已由用户停止')
      : buildLiveProgressSummary(subtasks, milestones, lang);

    const nextStatus: TaskActivityRecord['status'] = allCancelled && !run
      ? 'cancelled'
      : (anyRunning || run ? 'running' : (existing?.status || 'running'));

    const rec: TaskActivityRecord = {
      taskId: ev.parentTaskId,
      conversationId: ev.parentConvId,
      schemaVersion: 2,
      title,
      prompt: basePrompt.slice(0, 200),
      status: nextStatus,
      category,
      liveSummary,
      summary: nextStatus === 'done' && existing?.summary ? existing.summary : liveSummary,
      finalSummary: existing?.finalSummary || '',
      fullSummary: existing?.fullSummary || '',
      subtasks,
      milestones,
      deliverables,
      sources,
      artifacts: Array.isArray(existing?.artifacts) ? existing!.artifacts : [],
      ts: existing?.ts || run?.startedAt || now,
      updatedAt: now,
      ...(nextStatus === 'done' && existing?.completedAt ? { completedAt: existing.completedAt } : {}),
    };
    this.saveTaskTrace(ev.ownerKey, rec);
    this.deps.wsHub.broadcastOwner(ev.ownerKey, {
      type: 'trace.updated',
      taskId: ev.parentTaskId,
      conversationId: ev.parentConvId,
      status: nextStatus,
      title,
    });
  }

  private mergeParentMilestoneIntoTrace(ev: {
    ownerKey: string;
    parentTaskId: string;
    parentConvId: string;
    milestone: TaskActivityMilestone;
    lang: 'en' | 'zh-CN';
  }): void {
    if (!ev.parentTaskId) return;
    const run = this.activeRunsByTaskId.get(ev.parentTaskId);
    const existing = this.getTaskTraceById(ev.ownerKey, ev.parentTaskId);
    const basePrompt = existing?.prompt || run?.prompt || '';
    const lang = ev.lang || 'zh-CN';
    const nextMilestones = appendOrAggregateMilestone(
      Array.isArray(existing?.milestones) ? existing!.milestones : [],
      ev.milestone,
      lang,
    );
    const subtasks = Array.isArray(existing?.subtasks) ? existing!.subtasks : [];
    const deliverables = Array.isArray(existing?.deliverables) ? existing!.deliverables : [];
    const category = deriveActivityCategory(nextMilestones, subtasks, deliverables);
    const title = existing?.title || refineTaskTitle(basePrompt, run?.customTitle, category, lang);
    const liveSummary = buildLiveProgressSummary(subtasks, nextMilestones, lang);
    const nextStatus: TaskActivityRecord['status'] = existing?.status || 'running';
    this.saveTaskTrace(ev.ownerKey, {
      ...(existing || {}),
      taskId: ev.parentTaskId,
      conversationId: ev.parentConvId,
      schemaVersion: 2,
      title,
      prompt: basePrompt.slice(0, 200),
      status: nextStatus,
      category,
      liveSummary,
      summary: nextStatus === 'done' && existing?.summary ? existing.summary : liveSummary,
      finalSummary: existing?.finalSummary || '',
      fullSummary: existing?.fullSummary || '',
      subtasks,
      milestones: nextMilestones,
      deliverables,
      sources: Array.isArray(existing?.sources) ? existing!.sources : [],
      artifacts: Array.isArray(existing?.artifacts) ? existing!.artifacts : [],
      ts: existing?.ts || run?.startedAt || Date.now(),
      updatedAt: Date.now(),
    });
    this.deps.wsHub.broadcastOwner(ev.ownerKey, {
      type: 'trace.updated',
      taskId: ev.parentTaskId,
      conversationId: ev.parentConvId,
      status: nextStatus,
      title,
    });
  }

  isTaskActive(taskId: string): boolean {
    return this.activeControllers.has(taskId) || this.activeRunsByTaskId.has(taskId);
  }

  appendParentTaskStep(parentTaskId: string, step: Record<string, any>): void {
    const run = this.activeRunsByTaskId.get(parentTaskId);
    if (!run) return;
    const idx = run.steps.findIndex((s) => s.stepId === step.stepId);
    if (idx >= 0) run.steps[idx] = { ...run.steps[idx], ...step };
    else run.steps.push(step);
    run.updatedAt = Date.now();
    // Do NOT overwrite v2 Activity traces with legacy span-only records;
    // mergeSubtaskIntoParentTrace / mergeParentMilestoneIntoTrace own v2 trace updates.
  }

  resolveDocCardsLive(ownerKey: string, rawCards: any[]): any[] {
    const docs = this.deps.storage.get<any[]>('docs', ownerKey, []);
    const docsMap = new Map<string, any>();
    for (const d of Array.isArray(docs) ? docs : []) {
      if (d?.id) docsMap.set(String(d.id), d);
    }
    const promoIdx = this.deps.storage.get<Record<string, any>>('promoted_docs_index', ownerKey, {}) || {};
    return rawCards
      .filter((dc) => dc && typeof dc === 'object')
      .map((dc) => {
        const docIdKey = String(dc.id || '');
        const doc = docsMap.get(docIdKey);
        const promoEntry = promoIdx[docIdKey];
        const vaultPath = String(doc?.vaultPath || promoEntry?.vaultPath || dc.vaultPath || '');
        const tempPath = String(doc?.tempPath || dc.tempPath || '');
        const vaultStat = vaultPath && this.deps.userFiles
          ? this.deps.userFiles.statFile(ownerKey, 'vault', vaultPath)
          : { exists: false };
        const tempStat = tempPath && this.deps.userFiles
          ? this.deps.userFiles.statFile(ownerKey, 'temp', tempPath)
          : { exists: false };

        let status: 'available' | 'deleted' | 'expired' = 'available';
        let promotedToVault = false;
        let vaultOnly = false;
        let downloadUrl = '';

        if (doc) {
          if (vaultStat.exists || doc.promotedToVault) {
            status = 'available';
            promotedToVault = true;
            downloadUrl = vaultStat.exists
              ? `/api/mirror/files/download?scope=vault&path=${encodeURIComponent(vaultPath)}`
              : (tempStat.exists ? `/api/mirror/files/download?scope=temp&path=${encodeURIComponent(tempPath)}` : '');
          } else if (tempPath && !tempStat.exists && tempStat.expired) {
            status = 'expired';
            promotedToVault = false;
            downloadUrl = '';
          } else {
            status = 'available';
            promotedToVault = false;
            downloadUrl = tempStat.exists
              ? `/api/mirror/files/download?scope=temp&path=${encodeURIComponent(tempPath)}`
              : '';
          }
        } else {
          if (vaultStat.exists) {
            status = 'available';
            promotedToVault = true;
            vaultOnly = true;
            downloadUrl = `/api/mirror/files/download?scope=vault&path=${encodeURIComponent(vaultPath)}`;
          } else {
            status = 'deleted';
            promotedToVault = false;
            downloadUrl = '';
          }
        }

        return {
          ...dc,
          title: doc?.title || dc.title,
          status,
          promotedToVault,
          ...(vaultPath ? { vaultPath } : {}),
          ...(vaultOnly ? { vaultOnly: true } : {}),
          downloadUrl,
        };
      });
  }

  getConversationActivity(ownerKey: string, convId: string) {
    const live = this.activeRuns.get(`${ownerKey}:${convId}`) || null;
    const conv = this.deps.storage.getConversation(ownerKey, convId);
    const chain = this.deps.storage.getAncestorChain(ownerKey, convId, { limit: 60 });
    const messages = chain
      .filter((m) => !(m.visibility === 'llm_only' || m.kind === 'internal_wakeup' || isInternalWakeupMessage(m)))
      .map((m) => {
        const isCheckpoint = m.kind === 'compaction_checkpoint' || m.role === 'summary';
        const isSystemEvent = m.kind === 'system_event' || m.role === 'system';
        const isAgent = !isCheckpoint && !isSystemEvent && m.role === 'assistant';
        const mappedRole = isCheckpoint ? 'summary' : (isSystemEvent ? 'system' : (isAgent ? 'agent' : 'user'));
        return {
          id: m.meta?.messageId || m.id,
          role: mappedRole,
          kind: isCheckpoint ? 'compaction_checkpoint' : (isSystemEvent ? 'system_event' : 'chat'),
          visibility: 'public',
          senderType: isCheckpoint || isSystemEvent ? 'system' : (isAgent ? 'agent' : 'human'),
          ...(m.senderId ? { senderId: m.senderId } : {}),
          ...(m.senderName ? { senderName: m.senderName } : {}),
          ...(isAgent && m.senderName ? { personaName: m.senderName } : {}),
          ...(m.senderAvatar ? { senderAvatar: m.senderAvatar } : {}),
          ...(m.senderColor ? { senderColor: m.senderColor } : {}),
          ...(isCheckpoint && Number(m.meta?.compactedCount || 0) > 0 ? { compactedCount: Number(m.meta?.compactedCount) } : {}),
          text: m.content,
          ts: m.createdAt,
          taskId: m.meta?.taskId,
          ...(m.meta?.wakeup ? { wakeup: true } : {}),
          ...(m.meta?.steered ? { steered: true } : {}),
          ...(m.meta?.cancelled ? { cancelled: true } : {}),
          ...(Array.isArray(m.meta?.followups) && m.meta.followups.length ? { followups: m.meta.followups } : {}),
          steps: Array.isArray(m.meta?.steps) ? m.meta.steps : undefined,
          docCards: Array.isArray(m.meta?.docCards) ? this.resolveDocCardsLive(ownerKey, m.meta.docCards) : undefined,
          artifacts: Array.isArray(m.meta?.artifacts) ? m.meta.artifacts : undefined,
          usage: m.meta?.usage,
        };
      });
    let steps: Array<Record<string, any>> = [];
    if (live) {
      steps = live.steps.slice();
    } else {
      const traces = this.deps.storage.get<any[]>('task_traces', ownerKey, []);
      const latest = (Array.isArray(traces) ? traces : []).find((t) => String(t?.conversationId) === convId);
      if (latest && Array.isArray(latest.spans)) steps = latest.spans;
    }
    return {
      ok: true,
      title: live?.title || conv?.title || '',
      activeRun: live ? {
        taskId: live.taskId,
        messageId: `agent-${live.taskId}`,
        status: 'running',
        phase: live.phase,
        startedAt: live.startedAt,
        updatedAt: live.updatedAt,
        title: live.title,
        partialText: live.partialText,
        thinkingText: live.thinkingText,
      } : null,
      steps,
      messages,
      queuedMessages: this.listQueued(ownerKey, convId),
      logs: [],
    };
  }

  private buildFallbackTaskMetadata(prompt: string, reply: string, lang: 'en' | 'zh-CN'): { title: string; summary: string } {
    const cleanPrompt = stripInternalPromptBlocks(prompt);
    const cleanReply = stripLeadingEnglishPreamble(reply, lang);
    const fallbackTitle = cleanFallbackTitle(cleanPrompt, lang);
    const fallbackSummary = stripMarkdownPreview(
      String(cleanReply || '')
        .replace(/^(?:我来|好的|收到|已派|已经派|正在|马上)[^。！!\n]{0,40}[。！!\n]\s*/i, '')
        .trim() || cleanReply,
      72,
    );
    return { title: fallbackTitle, summary: fallbackSummary };
  }

  setTaskMetadata(
    ownerKey: string,
    taskId: string,
    convId: string,
    meta: { title?: string; summary?: string },
  ): { ok: true; title: string; summary: string } {
    const title = String(meta?.title || '').replace(/\s+/g, ' ').trim().slice(0, 36);
    const summary = String(meta?.summary || '').replace(/\s+/g, ' ').trim().slice(0, 140);
    const activeRun = this.activeRunsByTaskId.get(taskId);
    if (activeRun && activeRun.ownerKey === ownerKey) {
      if (title) {
        activeRun.customTitle = title;
        activeRun.title = title;
      }
      if (summary) {
        activeRun.customSummary = summary;
      }
      if (activeRun.tracePersisted) {
        this.saveTaskTrace(ownerKey, {
          taskId: activeRun.taskId,
          conversationId: activeRun.conversationId || convId,
          prompt: activeRun.prompt.slice(0, 200),
          title: activeRun.title,
          status: 'running',
          summary: activeRun.customSummary || stripMarkdownPreview(activeRun.steps[activeRun.steps.length - 1]?.humanTitle || ''),
          fullSummary: activeRun.partialText.slice(0, 6000),
          spans: activeRun.steps.slice(),
          ts: activeRun.startedAt,
        });
        this.deps.wsHub.broadcastOwner(ownerKey, {
          type: 'trace.updated',
          taskId: activeRun.taskId,
          conversationId: activeRun.conversationId || convId,
          status: 'running',
          title: activeRun.title,
        });
      }
    }
    this.deps.delegation.updateSubagentMetadata(ownerKey, taskId, { title, summary });
    return { ok: true, title, summary };
  }

  getDshStatus() {
    const rt = resolveDshRuntime(this.deps.repoRoot);
    return {
      ok: Boolean(this.deps.taskExecutor) || this.dshPool.isPoolHealthy(),
      runtime: this.deps.taskExecutor ? 'injected-executor' : 'deepseek-harness-warm-pool',
      nodeVersion: process.version,
      dshVersion: rt?.version || null,
      dshSource: rt?.source || 'missing',
      dshBin: rt ? path.relative(this.deps.repoRoot, rt.bin) : null,
      pythonRequired: false,
      zeroStdioMcp: true,
      pool: this.dshPool.getStats(),
    };
  }

  cancelTask(taskId: string, ownerKey?: string, conversationId?: string): boolean {
    let effTaskId = String(taskId || '').trim();
    if ((!effTaskId || !this.activeControllers.has(effTaskId)) && ownerKey && conversationId) {
      const live = this.activeRuns.get(`${ownerKey}:${conversationId}`);
      if (live?.taskId) effTaskId = live.taskId;
    }
    let hit = false;
    const entry = effTaskId ? this.activeControllers.get(effTaskId) : undefined;
    if (entry) {
      if (!ownerKey || entry.ownerKey === ownerKey) {
        entry.ctrl.abort(new Error('USER_CANCELLED'));
        this.dshPool.cancelTask(effTaskId);
        this.deps.delegation.cancelChildrenOfTask(entry.ownerKey, effTaskId);
        hit = true;
      }
    }
    if (effTaskId) {
      // Always broadcast cross-container cancel so peer containers abort immediately!
      this.deps.clusterBus.publish(`cancel:${effTaskId}`, 'task.cancel', { taskId: effTaskId, ownerKey: ownerKey || '' }, this.deps.nodeId);
      if (ownerKey) {
        this.deps.delegation.cancelChildrenOfTask(ownerKey, effTaskId);
      }
    }
    return hit || Boolean(effTaskId);
  }

  async waitForDrain(timeoutMs = 30_000): Promise<void> {
    const deadline = Date.now() + Math.max(0, timeoutMs);
    while (this.activeControllers.size > 0 && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  disposeConversation(ownerKey: string, convId: string): void {
    const convKey = `${ownerKey}:${convId}`;
    this.dshPool.disposeSession(convKey);
    this.deps.clusterBus.publish(`dispose:${convKey}`, 'session.dispose', { ownerKey, conversationId: convId, convKey }, this.deps.nodeId);
  }

  private getActiveAgentSnapshot(ctx: RequestCtx): { id: string; name: string } {
    try {
      const pRes = this.deps.personaMemory.listPersonas(ctx);
      const list = Array.isArray(pRes?.personas) ? pRes.personas : [];
      const active = list.find((x: any) => x?.id === pRes?.activeId) || list[0];
      if (active) {
        return {
          id: String(active.id || 'agent:default'),
          name: String(active.name || 'MioAgent').slice(0, 60),
        };
      }
    } catch { /* fallback to default */ }
    return { id: 'agent:default', name: 'MioAgent' };
  }

  async compactConversationWithLlm(
    ctx: RequestCtx,
    convId: string,
  ): Promise<{
    ok: boolean;
    skipped?: boolean;
    reason?: string;
    message?: string;
    compactedCount: number;
    summaryNode?: any;
    mode?: 'dsh-llm' | 'skipped';
  }> {
    const convKey = `${ctx.ownerKey}:${convId}`;
    this.deps.storage.ensureConversation(ctx.ownerKey, convId);
    const chain = this.deps.storage.getAncestorChain(ctx.ownerKey, convId, { limit: 200, stopAtSummary: true });
    const freshChats = chain.filter(
      (m) => m.kind === 'chat' && m.visibility !== 'llm_only' && m.role !== 'summary' && !isInternalWakeupMessage(m),
    );
    const en = ctx.lang === 'en';
    if (freshChats.length === 0) {
      return {
        ok: true,
        skipped: true,
        mode: 'skipped',
        reason: 'ALREADY_COMPACTED',
        compactedCount: 0,
        message: en ? 'Context is already compacted — nothing new to summarize.' : '当前上下文已是最新压缩状态，无需重复压缩。',
      };
    }
    const totalChars = freshChats.reduce((acc, m) => acc + String(m.content || '').length, 0);
    if (freshChats.length < 4 || totalChars < 1200) {
      return {
        ok: true,
        skipped: true,
        mode: 'skipped',
        reason: 'TOO_SHORT',
        compactedCount: 0,
        message: en ? 'Conversation is short — no compaction needed.' : '当前对话内容较短，无需压缩。',
      };
    }
    this.manualCompacting.add(convKey);
    try {
      const warmRes = await this.dshPool.compactSession(convKey, 45_000);
      if (warmRes.ok && warmRes.summary && warmRes.summary.trim()) {
        const summaryNode = this.deps.storage.compactConversation(ctx.ownerKey, convId, warmRes.summary.trim(), {
          keepRecentCount: 4,
          compactedCount: freshChats.length,
        });
        this.disposeConversation(ctx.ownerKey, convId);
        return {
          ok: true,
          skipped: false,
          mode: 'dsh-llm',
          compactedCount: freshChats.length,
          summaryNode,
          message: en ? `Context compacted (${freshChats.length} messages).` : `已完成上下文压缩（整理 ${freshChats.length} 条对话）。`,
        };
      }
      const errStr = String(warmRes.error || 'COMPACT_FAILED');
      if (/not smaller|NOTHING_TO_COMPACT/i.test(errStr)) {
        return {
          ok: true,
          skipped: true,
          mode: 'skipped',
          reason: 'NOT_SMALLER',
          compactedCount: 0,
          message: en ? 'Conversation is already concise — no compaction needed.' : '当前对话已足够精简，无需压缩。',
        };
      }
      if (/NO_WARM_IDLE_SESSION|NO_WARM_WORKER/i.test(errStr)) {
        return {
          ok: true,
          skipped: true,
          mode: 'skipped',
          reason: 'SESSION_IDLE',
          compactedCount: 0,
          message: en ? 'Session is idle — send a message first, then run /compact.' : '当前会话尚未处于活跃状态，发一条消息后再试即可压缩。',
        };
      }
      return {
        ok: false,
        skipped: false,
        reason: errStr,
        compactedCount: 0,
        message: en ? 'Compaction failed. Please try again later.' : '压缩失败，请稍后重试。',
      };
    } finally {
      this.manualCompacting.delete(convKey);
    }
  }

  async shutdown(): Promise<void> {
    for (const unsub of this.disposeSubs.values()) {
      try { unsub(); } catch {}
    }
    this.disposeSubs.clear();
    for (const [, entry] of this.activeControllers.entries()) {
      entry.ctrl.abort(new Error('SERVER_SHUTDOWN'));
      entry.unsubCancel();
    }
    this.activeControllers.clear();
    if (this.ownsPool) {
      await this.dshPool.shutdown();
    }
  }

  private buildDynamicTurnContext(
    ctx: RequestCtx,
    convId: string,
    userPrompt: string,
    lang: 'en' | 'zh-CN',
    isFirstOrCold: boolean,
    prevMcpVer: number,
    prevMemVer: number,
    prevSkillVer: number,
    prevPersonaVer: number,
    frozenSnapshot?: string | null,
  ): { dynamicPrefix: string; l1Snapshot: string | null; nextMcpVer: number; nextMemVer: number; nextSkillVer: number; nextPersonaVer: number; catalogMode: string } {
    const parts: string[] = [];
    let l1Snapshot: string | null = frozenSnapshot || null;

    // 1. Progressive MCP Catalog (empty on unchanged warm turns -> 100% KV Cache hit!)
    const cat = this.deps.mcpGateway.buildCatalogInjection(ctx.ownerKey, {
      userPrompt,
      lastInjectedVer: prevMcpVer,
      forceFull: isFirstOrCold && prevMcpVer === 0,
    });
    const curMemVer = this.deps.personaMemory.getMemoryVersion(ctx.ownerKey);
    const curSkillVer = this.deps.workspace.getSkillVersion(ctx.ownerKey);
    const curPersonaVer = this.deps.personaMemory.getPersonaVersion(ctx.ownerKey);

    if (isFirstOrCold && !frozenSnapshot && prevMemVer === 0) {
      // Strictly ordered L1 Tenant Semi-Static Block so same-user new chats share prefix bytes!
      const pRes = this.deps.personaMemory.listPersonas(ctx);
      const persona = (pRes?.personas || []).find((x: any) => x.id === pRes?.activeId) || (pRes?.personas || [])[0];
      const skillRes = this.deps.workspace.listSkills(ctx);
      const enabledSkills = (skillRes?.skills || [])
        .filter((s: any) => s.enabled !== false)
        .sort((a: any, b: any) => String(a.id || '').localeCompare(String(b.id || '')));
      const memRes = this.deps.personaMemory.getMemory(ctx);
      const memItems = (Array.isArray(memRes?.memory?.items) ? memRes.memory.items.slice() : [])
        .sort((a: any, b: any) => String(a.id || a.title || '').localeCompare(String(b.id || b.title || '')))
        .slice(0, 12);

      const metaLines: string[] = [
        `Active Persona: ${persona?.name || 'MioAgent'}${persona?.markdown ? ` — ${String(persona.markdown).slice(0, 400)}` : ''}`,
      ];
      if (enabledSkills.length) {
        metaLines.push(
          `Enabled Skills: ${enabledSkills
            .slice(0, 16)
            .map((s: any) => `${String(s.nameEn || s.name || s.id).trim()}(${s.id})`)
            .join(', ')}`,
        );
      }
      parts.push(`[Session Profile]\n${metaLines.join('\n')}`);
      if (memItems.length) {
        parts.push(`[User Long-Term Memory]\n${memItems.map((m: any) => `- (${m.category || 'general'}) ${String(m.content || m.summary || m.title || '').slice(0, 200)}`).join('\n')}`);
      }
      if (cat.block) parts.push(cat.block);
      l1Snapshot = parts.join('\n\n') || null;
    } else {
      // Warm subsequent turns: append ONLY 1-line deltas for mutated domains (never rewrites history!)
      if (cat.block) parts.push(cat.block);
      if (prevMemVer > 0 && curMemVer !== prevMemVer) {
        const delta = this.deps.personaMemory.getMemoryDeltaNote(ctx.ownerKey, prevMemVer);
        if (delta.note) parts.push(`[记忆更新] ${delta.note}`);
      }
      if (prevSkillVer > 0 && curSkillVer !== prevSkillVer) {
        const delta = this.deps.workspace.getSkillDeltaNote(ctx.ownerKey, prevSkillVer);
        if (delta.note) parts.push(`[技能更新] ${delta.note}`);
      }
      if (prevPersonaVer > 0 && curPersonaVer !== prevPersonaVer) {
        const delta = this.deps.personaMemory.getPersonaDeltaNote(ctx.ownerKey, prevPersonaVer);
        if (delta.note) parts.push(`[人格切换] ${delta.note}`);
      }
    }

    return {
      dynamicPrefix: parts.join('\n\n'),
      l1Snapshot,
      nextMcpVer: cat.version,
      nextMemVer: curMemVer,
      nextSkillVer: curSkillVer,
      nextPersonaVer: curPersonaVer,
      catalogMode: cat.mode,
    };
  }

  async runSubagentTurn(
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
      thinkingEnabled?: boolean;
      lang?: 'en' | 'zh-CN';
    },
  ): Promise<{ ok: boolean; text: string; cancelled?: boolean; error?: string }> {
    const res = await this.executeTurn(ctx, {
      taskId: opts.taskId,
      conversationId: opts.conversationId,
      prompt: opts.prompt,
      model: opts.model,
      lang: opts.lang,
      depth: opts.depth,
      scope: opts.scope,
      isSubagent: true,
      parentTaskId: opts.parentTaskId,
      parentConvId: opts.parentConvId,
      roleLabel: opts.roleLabel,
    });
    return {
      ok: res.ok,
      text: res.text,
      cancelled: res.cancelled,
      error: res.error,
    };
  }

  getActiveModel(ownerKey: string, convId: string): string | null {
    return this.activeModels.get(`${ownerKey}:${convId}`) || null;
  }

  listQueued(ownerKey: string, convId: string): Array<{ id: string; text: string; createdAt: number }> {
    const q = this.convQueues.get(`${ownerKey}:${convId}`) || [];
    return q
      .filter((item) => item.kind === 'user')
      .map((item) => ({ id: item.taskId, text: item.text, createdAt: item.createdAt }));
  }

  private broadcastQueueUpdated(ownerKey: string, convId: string): void {
    this.deps.wsHub.broadcastOwner(ownerKey, {
      type: 'task.queue.updated',
      conversationId: convId,
      queue: this.listQueued(ownerKey, convId),
    });
  }

  removeQueued(ownerKey: string, convId: string, queueTaskId: string): boolean {
    const convKey = `${ownerKey}:${convId}`;
    const q = this.convQueues.get(convKey);
    if (!q || !q.length) return false;
    const next = q.filter((item) => item.taskId !== queueTaskId);
    if (next.length === q.length) return false;
    if (next.length) this.convQueues.set(convKey, next);
    else this.convQueues.delete(convKey);
    this.broadcastQueueUpdated(ownerKey, convId);
    return true;
  }

  async steerActiveTask(
    ctx: RequestCtx,
    convId: string,
    rawText: string,
    removeQueueTaskId?: string,
  ): Promise<{ ok: boolean; mode: 'steered' | 'queued' | 'started'; taskId?: string }> {
    const text = String(rawText || '').trim();
    if (!text) return { ok: false, mode: 'queued' };
    if (removeQueueTaskId) {
      this.removeQueued(ctx.ownerKey, convId, removeQueueTaskId);
    }
    const convKey = `${ctx.ownerKey}:${convId}`;
    const live = this.activeRuns.get(convKey);
    if (live) {
      const steered = this.deps.taskExecutor
        ? false
        : this.dshPool.steerTask(convKey, live.taskId, text);
      if (steered) {
        const msgId = `u-steer-${Date.now()}`;
        this.deps.storage.appendMessage(ctx.ownerKey, convId, {
          role: 'user',
          kind: 'chat',
          visibility: 'public',
          senderType: 'human',
          senderId: ctx.userId,
          senderName: ctx.userId,
          content: text,
          meta: { taskId: live.taskId, messageId: msgId, steered: true },
        });
        this.deps.wsHub.broadcastOwner(ctx.ownerKey, {
          type: 'chat.message',
          role: 'user',
          conversationId: convId,
          taskId: live.taskId,
          messageId: msgId,
          text,
          steered: true,
          ts: Date.now(),
        });
        this.deps.wsHub.broadcastOwner(ctx.ownerKey, {
          type: 'task.steered',
          conversationId: convId,
          taskId: live.taskId,
          text,
          ts: Date.now(),
        });
        this.broadcastQueueUpdated(ctx.ownerKey, convId);
        return { ok: true, mode: 'steered', taskId: live.taskId };
      }
      // Fallback: if live steer wasn't available (e.g. mock executor), enqueue it
      const taskId = `task-${crypto.randomBytes(5).toString('hex')}`;
      const q = this.convQueues.get(convKey) || [];
      q.unshift({ kind: 'user', ctx, body: { conversationId: convId, prompt: text }, taskId, text, createdAt: Date.now() });
      this.convQueues.set(convKey, q);
      this.broadcastQueueUpdated(ctx.ownerKey, convId);
      return { ok: true, mode: 'queued', taskId };
    }
    void this.runTask(ctx, { conversationId: convId, prompt: text });
    return { ok: true, mode: 'started' };
  }

  private drainQueue(convKey: string): void {
    const q = this.convQueues.get(convKey);
    if (!q || !q.length) return;
    if (this.activeRuns.has(convKey)) return;
    const next = q.shift()!;
    if (!q.length) this.convQueues.delete(convKey);
    const sepIdx = next.ctx.ownerKey.length + 1;
    const convId = convKey.slice(sepIdx);
    this.broadcastQueueUpdated(next.ctx.ownerKey, convId);
    void this.runTask(next.ctx, next.body, undefined, next.taskId);
  }

  async runTask(
    ctx: RequestCtx,
    body: Record<string, any>,
    onEvent?: (ev: Record<string, any>) => void,
    preTaskId?: string,
  ): Promise<void> {
    const convId = String(body.conversationId || ctx.conversationId || 'conv-default');
    const convKey = `${ctx.ownerKey}:${convId}`;
    const taskId = preTaskId || `task-${crypto.randomBytes(5).toString('hex')}`;
    if (this.activeRuns.has(convKey)) {
      const q = this.convQueues.get(convKey) || [];
      const qText = String(body.prompt || body.message || '').trim();
      q.push({ kind: body._wakeup ? 'wakeup' : 'user', ctx, body, taskId, text: qText, createdAt: Date.now() });
      this.convQueues.set(convKey, q);
      this.deps.wsHub.broadcastOwner(ctx.ownerKey, {
        type: 'task.queued',
        conversationId: convId,
        taskId,
        kind: body._wakeup ? 'wakeup' : 'user',
        text: body._wakeup ? '' : qText,
        queueLength: q.length,
        queue: this.listQueued(ctx.ownerKey, convId),
        ts: Date.now(),
      });
      this.broadcastQueueUpdated(ctx.ownerKey, convId);
      return;
    }

    const rawUserPrompt = String(body.prompt || body.message || '').trim();
    let prompt = rawUserPrompt;
    if (Array.isArray(body.mentions) && body.mentions.length) {
      const mLines = body.mentions
        .slice(0, 12)
        .map((m: any) => `- @${String(m?.name || m?.id || '')} (id: ${String(m?.id || '')}${m?.tier ? `, tier: ${String(m.tier)}` : ''})`)
        .join('\n');
      if (mLines) {
        prompt = `[User Explicitly Referenced Tools/Docs — Prioritize Using These]\n${mLines}\n\n${prompt}`;
      }
    }
    if (Array.isArray(body.attachments) && body.attachments.length) {
      const refs = body.attachments.map((a: any) => String(a || '').trim()).filter(Boolean).slice(0, 12);
      if (refs.length) {
        prompt = `${prompt}\n\n[User Attached Files (temp space)]\n${refs.map((r: string) => `- ${r}`).join('\n')}`;
      }
    }
    const rawThinking = body.thinking && typeof body.thinking === 'object' ? body.thinking : null;
    const thinkingEnabled = rawThinking && typeof rawThinking.enabled === 'boolean' ? rawThinking.enabled : undefined;
    await this.executeTurn(ctx, {
      taskId,
      conversationId: convId,
      prompt,
      displayPrompt: rawUserPrompt,
      model: String(body.model || this.deps.llm.defaultModel || 'deepseek-v4.1-flash'),
      thinkingEnabled,
      lang: String(body.lang || ctx.lang || 'en').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en',
      clientRequestId: body.clientRequestId ? String(body.clientRequestId).trim().slice(0, 128) : undefined,
      depth: 0,
      scope: 'full',
      isSubagent: false,
      isWakeup: Boolean(body._wakeup),
      parentActivityTaskId: body._parentActivityTaskId ? String(body._parentActivityTaskId) : undefined,
      wakeupArtifacts: Array.isArray(body._wakeupArtifacts) ? body._wakeupArtifacts : undefined,
      onEvent,
    });
  }

  private saveTaskTrace(ownerKey: string, trace: Record<string, any>): void {
    const raw = this.deps.storage.get<any[]>('task_traces', ownerKey, []);
    const list = Array.isArray(raw) ? raw.filter((x) => String(x?.taskId) !== String(trace.taskId)) : [];
    list.unshift(trace);
    this.deps.storage.set('task_traces', ownerKey, list.slice(0, 60));
  }

  private deleteTaskTrace(ownerKey: string, taskId: string): void {
    const raw = this.deps.storage.get<any[]>('task_traces', ownerKey, []);
    if (!Array.isArray(raw)) return;
    const next = raw.filter((x) => String(x?.taskId) !== String(taskId));
    if (next.length !== raw.length) {
      this.deps.storage.set('task_traces', ownerKey, next);
    }
  }

  private recordUsage(
    ownerKey: string,
    usage: Record<string, unknown> | undefined,
    promptText: string,
    replyText: string,
  ): {
    inputTokens: number;
    outputTokens: number;
    totalTokens: number;
    cacheReadTokens?: number;
    cacheWriteTokens?: number;
  } {
    const u = usage || {};
    let inputTokens = Number(u.inputTokens ?? u.prompt_tokens ?? u.promptTokens ?? 0) || 0;
    let outputTokens = Number(u.outputTokens ?? u.completion_tokens ?? u.completionTokens ?? 0) || 0;
    let totalTokens = Number(u.totalTokens ?? u.total_tokens ?? (inputTokens + outputTokens)) || 0;
    const cacheReadTokens = Number(u.cacheReadTokens ?? u.cache_read_input_tokens ?? 0) || 0;
    const cacheWriteTokens = Number(u.cacheWriteTokens ?? u.cache_creation_input_tokens ?? 0) || 0;
    if (totalTokens <= 0) {
      inputTokens = Math.max(1, Math.round(String(promptText || '').length / 3));
      outputTokens = Math.max(1, Math.round(String(replyText || '').length / 3));
      totalTokens = inputTokens + outputTokens;
    }

    const now = new Date();
    const dayKey = now.toISOString().slice(0, 10);
    const hourKey = now.toISOString().slice(0, 13);
    const prev = this.deps.storage.get<any>('usage_stats', ownerKey, {
      totalTokens: 0,
      inputTokens: 0,
      outputTokens: 0,
      requests: 0,
      daily: {},
      hourly: {},
    });
    const daily: Record<string, any> = prev?.daily && typeof prev.daily === 'object' ? { ...prev.daily } : {};
    const hourly: Record<string, number> = prev?.hourly && typeof prev.hourly === 'object' ? { ...prev.hourly } : {};
    const dRec = daily[dayKey] || { date: dayKey, totalTokens: 0, inputTokens: 0, outputTokens: 0, requests: 0 };
    dRec.totalTokens = Number(dRec.totalTokens || 0) + totalTokens;
    dRec.inputTokens = Number(dRec.inputTokens || 0) + inputTokens;
    dRec.outputTokens = Number(dRec.outputTokens || 0) + outputTokens;
    dRec.requests = Number(dRec.requests || 0) + 1;
    daily[dayKey] = dRec;
    hourly[hourKey] = Number(hourly[hourKey] || 0) + totalTokens;

    // Prune daily to last 30 days and hourly to last 48 hours
    const dKeys = Object.keys(daily).sort();
    while (dKeys.length > 30) { delete daily[dKeys.shift()!]; }
    const hKeys = Object.keys(hourly).sort();
    while (hKeys.length > 48) { delete hourly[hKeys.shift()!]; }

    this.deps.storage.set('usage_stats', ownerKey, {
      totalTokens: Number(prev?.totalTokens || 0) + totalTokens,
      inputTokens: Number(prev?.inputTokens || 0) + inputTokens,
      outputTokens: Number(prev?.outputTokens || 0) + outputTokens,
      requests: Number(prev?.requests || 0) + 1,
      daily,
      hourly,
      updatedAt: Date.now(),
    });
    return {
      inputTokens,
      outputTokens,
      totalTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
    };
  }

  private async executeTurn(
    ctx: RequestCtx,
    opts: {
      taskId: string;
      conversationId: string;
      prompt: string;
      displayPrompt?: string;
      model?: string;
      thinkingEnabled?: boolean;
      lang?: 'en' | 'zh-CN';
      clientRequestId?: string;
      depth: number;
      scope: CapabilityScope;
      isSubagent: boolean;
      parentTaskId?: string;
      parentConvId?: string;
      roleLabel?: string;
      isWakeup?: boolean;
      parentActivityTaskId?: string;
      wakeupArtifacts?: Array<any>;
      onEvent?: (ev: Record<string, any>) => void;
    },
  ): Promise<{ ok: boolean; text: string; cancelled?: boolean; error?: string }> {
    const taskId = opts.taskId;
    const convId = opts.conversationId;
    const convKey = `${ctx.ownerKey}:${convId}`;
    const model = opts.model || this.deps.llm.defaultModel || 'deepseek-v4.1-flash';
    this.activeModels.set(convKey, model);
    const lang: 'en' | 'zh-CN' = opts.lang || (ctx.lang === 'zh-CN' ? 'zh-CN' : 'en');
    const msgId = `m-${crypto.randomBytes(6).toString('hex')}`;
    const uiPrompt = stripInternalPromptBlocks(opts.displayPrompt || opts.prompt);

    const emit = (ev: Record<string, any>) => {
      const full = { ...ev, taskId, conversationId: convId, ts: Date.now() };
      if (opts.onEvent) opts.onEvent(full);
      if (!opts.isSubagent) {
        this.deps.wsHub.broadcastOwner(ctx.ownerKey, full);
      }
    };

    // Per-tenant concurrency protection (subagents charge against parent ownerKey!)
    if (!this.deps.limiter.tryAcquire(ctx.ownerKey, ctx.isGuest)) {
      const errMsg = lang === 'en' ? 'Too many concurrent requests for this account.' : '当前账号并发请求过多，请稍后重试。';
      emit({ type: 'chat.message', role: 'agent', messageId: msgId, text: errMsg, isError: true, stream: 'snapshot', final: true });
      emit({ type: 'task.error', error: 'TENANT_CONCURRENCY_LIMIT' });
      emit({ type: 'agent.phase', phase: 'error' });
      return { ok: false, text: '', error: 'TENANT_CONCURRENCY_LIMIT' };
    }

    // Cross-container conversation re-entry lock with short lease + heartbeat renewal
    const lockKey = `conv:${convKey}`;
    const lockToken = await this.deps.clusterBus.acquireLock(lockKey, this.lockLeaseMs);
    if (!lockToken) {
      this.deps.limiter.release(ctx.ownerKey);
      const errMsg = lang === 'en' ? 'This conversation is already running on another node.' : '该会话正在另一节点执行中，请稍候。';
      emit({ type: 'chat.message', role: 'agent', messageId: msgId, text: errMsg, isError: true, stream: 'snapshot', final: true });
      emit({ type: 'task.error', error: 'CONVERSATION_BUSY' });
      return { ok: false, text: '', error: 'CONVERSATION_BUSY' };
    }
    const renewIntervalMs = Math.max(100, Math.floor(this.lockLeaseMs / 3));
    const lockRenewTimer = setInterval(() => {
      void this.deps.clusterBus.renewLock(lockKey, lockToken, this.lockLeaseMs).catch(() => {});
    }, renewIntervalMs);
    if (typeof lockRenewTimer.unref === 'function') lockRenewTimer.unref();
    let tokenRefreshTimer: NodeJS.Timeout | null = null;
    let heartbeatTimer: NodeJS.Timeout | null = null;

    if (!this.disposeSubs.has(convKey)) {
      const unsubDisp = this.deps.clusterBus.subscribe(`dispose:${convKey}`, () => {
        this.dshPool.disposeSession(convKey);
      });
      this.disposeSubs.set(convKey, unsubDisp);
    }
    const ctrl = new AbortController();
    const unsubCancel = this.deps.clusterBus.subscribe(`cancel:${taskId}`, (env) => {
      if (env.payload?.ownerKey && env.payload.ownerKey !== ctx.ownerKey) return;
      ctrl.abort(new Error('CLUSTER_CANCELLED'));
      this.dshPool.cancelTask(taskId);
      this.deps.delegation.cancelChildrenOfTask(ctx.ownerKey, taskId);
    });
    this.activeControllers.set(taskId, { ownerKey: ctx.ownerKey, ctrl, unsubCancel });

    try {
      emit({ type: 'task.started', model, isWakeup: Boolean(opts.isWakeup) });
      emit({ type: 'agent.phase', phase: 'running', model });

      // If no LLM key AND no injected executor, emit friendly guidance immediately
      if (!this.deps.taskExecutor && !this.deps.llm.apiKey) {
        const msg = lang === 'en'
          ? 'Model service is not configured yet. Please contact the administrator.'
          : '服务尚未完成模型配置，请联系管理员处理。';
        emit({ type: 'chat.message', role: 'agent', messageId: msgId, text: msg, stream: 'snapshot', final: true });
        emit({ type: 'task.completed', text: msg });
        emit({ type: 'agent.phase', phase: 'done' });
        return { ok: true, text: msg };
      }

      // Ensure conversation exists in immutable message tree & pull ancestor chain (handles drift + forks!)
      const conv = this.deps.storage.ensureConversation(ctx.ownerKey, convId, {
        kind: opts.isSubagent ? 'subagent' : 'user',
        title: uiPrompt.slice(0, 60),
        depth: opts.depth,
      });
      const ancestorChain = this.deps.storage.getAncestorChain(ctx.ownerKey, convId, {
        limit: 40,
        stopAtSummary: true,
      });
      const isFirstOrCold = ancestorChain.length === 0 || (conv.mcpVer === 0 && conv.memVer === 0 && !conv.initialContextSnapshot);

      // Sanitize user text against spoofed <tenant_mcp_catalog> tags
      const safeUserPrompt = sanitizeUserPromptTags(opts.prompt);
      const { dynamicPrefix, l1Snapshot, nextMcpVer, nextMemVer, nextSkillVer, nextPersonaVer } = this.buildDynamicTurnContext(
        ctx,
        convId,
        safeUserPrompt,
        lang,
        isFirstOrCold,
        conv.mcpVer,
        conv.memVer,
        conv.skillVer || 0,
        conv.personaVer || 0,
        conv.initialContextSnapshot,
      );

      const subagentConstraint = opts.isSubagent
        ? '[Subagent Constraint] You are a depth=1 subagent. (1) NEVER call delegate_task or spawn further subagents. (2) Do NOT launch `browser_open_and_extract` (~200 MB Chrome) for routine research or non-essential blocked sites — prefer `curl_fetch`, public APIs, or existing knowledge; skip blocked non-mandatory pages. (3) If scope is ambiguous, overly broad, or a mandatory source is blocked, call `ask_parent` to consult the main agent instead of grinding blindly.\n\n'
        : '';
      const injectedPrefix = `${subagentConstraint}${dynamicPrefix}`.trim();
      const finalTurnPrompt = injectedPrefix
        ? `${injectedPrefix}\n\n[Current User Request]\n${safeUserPrompt}`
        : safeUserPrompt;

      // Sign out-of-band HMAC capability token (30-min TTL + auto-refresh every 10 min for long runs)
      const capClaims = {
        tenantId: ctx.tenantId,
        userId: ctx.userId,
        ownerKey: ctx.ownerKey,
        conversationId: convId,
        taskId,
        depth: opts.depth,
        scope: opts.scope,
        lang,
        ...(opts.parentConvId ? { parentConvId: opts.parentConvId } : {}),
      };
      const capabilityToken = signCapabilityToken(capClaims, this.deps.internalSecret, 1800);
      tokenRefreshTimer = setInterval(() => {
        if (ctrl.signal.aborted || this.deps.taskExecutor) return;
        try {
          const fresh = signCapabilityToken(capClaims, this.deps.internalSecret, 1800);
          this.dshPool.refreshAuth(convKey, taskId, fresh);
        } catch {}
      }, 600_000);
      if (typeof tokenRefreshTimer.unref === 'function') tokenRefreshTimer.unref();

      let lastTextOutputAt = Date.now();
      let lastHeartbeatInjectAt = 0;
      let toolStepsCount = 0;
      heartbeatTimer = (!opts.isSubagent && !this.deps.taskExecutor)
        ? setInterval(() => {
            if (ctrl.signal.aborted) return;
            const now = Date.now();
            const silentMs = now - lastTextOutputAt;
            if (silentMs >= 25_000 && toolStepsCount >= 1 && now - lastHeartbeatInjectAt >= 30_000) {
              lastHeartbeatInjectAt = now;
              const secs = Math.round(silentMs / 1000);
              this.dshPool.injectNote(
                convKey,
                taskId,
                `[Runtime progress check: ~${secs}s since your last user-facing message, after ${toolStepsCount} tool step(s). If you still need more steps or hit a blocker (e.g. a cookie/privacy popup or anti-bot gate), output ONE brief sentence in the user's language stating what you are doing right now before continuing; if you already have the answer, reply directly.]`,
              );
            }
          }, 10_000)
        : null;
      if (heartbeatTimer && typeof heartbeatTimer.unref === 'function') heartbeatTimer.unref();

      // Persist immutable user message node before running (idempotent when retrying with same clientRequestId)
      const clientReqId = opts.clientRequestId || '';
      const lastMsg = ancestorChain.length > 0 ? ancestorChain[ancestorChain.length - 1] : null;
      const reusePendingUserMsg = Boolean(
        clientReqId && lastMsg && lastMsg.role === 'user' && lastMsg.meta?.clientRequestId === clientReqId,
      );
      if (!reusePendingUserMsg) {
        this.deps.storage.appendMessage(ctx.ownerKey, convId, {
          role: 'user',
          kind: opts.isWakeup ? 'internal_wakeup' : 'chat',
          visibility: opts.isWakeup ? 'llm_only' : 'public',
          senderType: opts.isWakeup ? 'system' : 'human',
          senderId: opts.isWakeup ? 'system:wakeup' : ctx.userId,
          senderName: opts.isWakeup ? 'System' : ctx.userId,
          content: opts.isWakeup ? opts.prompt : uiPrompt,
          meta: {
            taskId,
            depth: opts.depth,
            ...(injectedPrefix ? { injectedPrefix } : {}),
            ...(opts.isWakeup ? { internalWakeup: true, hidden: true } : {}),
            ...(clientReqId ? { clientRequestId: clientReqId } : {}),
          },
        });
      }

      const skillLabelMap = new Map<string, string>();
      try {
        const skRes = this.deps.workspace.listSkills(ctx);
        for (const sk of (skRes?.skills || [])) {
          const id = String(sk?.id || '').trim();
          const label = lang === 'en' ? String(sk?.nameEn || sk?.name || id) : String(sk?.name || sk?.nameEn || id);
          if (id && label) skillLabelMap.set(id.toLowerCase(), label);
        }
      } catch { /* ignore */ }
      const resolveSkillName = (rawId: string): string => {
        const key = String(rawId || '').trim().toLowerCase();
        if (skillLabelMap.has(key)) return skillLabelMap.get(key)!;
        if (key === 'sk-builtin-research-brief') return lang === 'en' ? 'Deep Research Brief' : '深度调研简报';
        return String(rawId || '').replace(/^sk-builtin-/i, '').trim();
      };

      const seedSource = reusePendingUserMsg ? ancestorChain.slice(0, -1) : ancestorChain;
      const seedMessages = seedSource.map((m) => {
        const pref = typeof m.meta?.injectedPrefix === 'string' && m.meta.injectedPrefix.trim()
          ? m.meta.injectedPrefix.trim()
          : '';
        if (m.role === 'user' && pref) {
          return { role: m.role, content: `${pref}\n\n[Current User Request]\n${m.content}` };
        }
        return { role: m.role, content: m.content };
      });
      const skippedCallIds = new Set<string>();
      const callTitles = new Map<string, { tool: string; humanTitle: string; input?: any }>();
      const stepsTrace: Array<Record<string, any>> = [];
      let milestonesTrace: TaskActivityMilestone[] = [];
      const deliverablesTrace: TaskDeliverable[] = [];
      const sourcesTrace: TaskSourceItem[] = [];
      const traceStartedAt = Date.now();
      const initialTitle = refineTaskTitle(uiPrompt, undefined, 'done', lang);
      const activityTaskId = (opts.isWakeup && opts.parentActivityTaskId) ? opts.parentActivityTaskId : taskId;
      const activeRun: ActiveRunState | null = !opts.isSubagent ? {
        taskId,
        ownerKey: ctx.ownerKey,
        conversationId: convId,
        status: 'running',
        phase: 'running',
        startedAt: traceStartedAt,
        updatedAt: traceStartedAt,
        prompt: uiPrompt.slice(0, 200),
        title: initialTitle,
        partialText: '',
        thinkingText: '',
        steps: stepsTrace,
        tracePersisted: false,
      } : null;
      if (activeRun) {
        this.activeRuns.set(convKey, activeRun);
        this.activeRunsByTaskId.set(taskId, activeRun);
      }

      const pushMainMilestone = (m: TaskActivityMilestone | null, extra?: { deliverable?: TaskDeliverable; source?: TaskSourceItem }) => {
        if (m) {
          milestonesTrace = appendOrAggregateMilestone(milestonesTrace, m, lang);
        }
        if (extra?.deliverable) {
          const dKey = extra.deliverable.kind === 'doc' ? extra.deliverable.title.trim().toLowerCase() : extra.deliverable.id;
          const dIdx = deliverablesTrace.findIndex((d) =>
            d.kind === extra.deliverable!.kind &&
            ((d.kind === 'doc' && d.title.trim().toLowerCase() === dKey) || d.id === extra.deliverable!.id),
          );
          if (dIdx >= 0) deliverablesTrace[dIdx] = extra.deliverable;
          else deliverablesTrace.push(extra.deliverable);
        }
        if (extra?.source && !sourcesTrace.some((s) => s.url === extra.source!.url) && sourcesTrace.length < 40) {
          sourcesTrace.push(extra.source);
        }
        if (!activeRun || (!milestonesTrace.length && !deliverablesTrace.length && !opts.parentActivityTaskId)) return;
        const prev = this.getTaskTraceById(ctx.ownerKey, activityTaskId);
        let mergedMilestones: TaskActivityMilestone[] = (opts.isWakeup && Array.isArray(prev?.milestones))
          ? prev!.milestones.slice()
          : [];
        for (const item of milestonesTrace) {
          mergedMilestones = appendOrAggregateMilestone(mergedMilestones, item, lang);
        }
        const mergedDeliverables = Array.isArray(prev?.deliverables) ? prev!.deliverables.slice() : [];
        for (const d of deliverablesTrace) {
          const dKey = d.kind === 'doc' ? d.title.trim().toLowerCase() : d.id;
          const dIdx = mergedDeliverables.findIndex((x) =>
            x.kind === d.kind && ((x.kind === 'doc' && x.title.trim().toLowerCase() === dKey) || x.id === d.id),
          );
          if (dIdx >= 0) mergedDeliverables[dIdx] = d;
          else mergedDeliverables.push(d);
        }
        const mergedSources = Array.isArray(prev?.sources) ? prev!.sources.slice() : [];
        for (const s of sourcesTrace) {
          if (!mergedSources.some((x) => x.url === s.url) && mergedSources.length < 40) mergedSources.push(s);
        }
        const subtasks = Array.isArray(prev?.subtasks) ? prev!.subtasks : [];
        const category = deriveActivityCategory(mergedMilestones, subtasks, mergedDeliverables);
        const title = prev?.title || refineTaskTitle(uiPrompt, activeRun.customTitle, category, lang);
        const liveSummary = buildLiveProgressSummary(subtasks, mergedMilestones, lang);
        activeRun.tracePersisted = true;
        activeRun.updatedAt = Date.now();
        this.saveTaskTrace(ctx.ownerKey, {
          taskId: activityTaskId,
          conversationId: convId,
          schemaVersion: 2,
          title,
          prompt: (prev?.prompt || uiPrompt).slice(0, 200),
          status: 'running',
          category,
          liveSummary,
          summary: liveSummary,
          finalSummary: prev?.finalSummary || '',
          fullSummary: prev?.fullSummary || '',
          subtasks,
          milestones: mergedMilestones,
          deliverables: mergedDeliverables,
          sources: mergedSources,
          artifacts: Array.isArray(prev?.artifacts) ? prev!.artifacts : [],
          ts: prev?.ts || traceStartedAt,
          updatedAt: Date.now(),
        });
        this.deps.wsHub.broadcastOwner(ctx.ownerKey, {
          type: 'trace.updated',
          taskId: activityTaskId,
          conversationId: convId,
          status: 'running',
          title,
        });
      };

      const upsertTraceStep = (rec: Record<string, any>) => {
        const idx = stepsTrace.findIndex((s) => s.stepId === rec.stepId);
        if (idx >= 0) stepsTrace[idx] = { ...stepsTrace[idx], ...rec };
        else stepsTrace.push(rec);
      };

      const isFirstUserTurn = ancestorChain.length === 0;
      let streamedText = '';
      let emittedVisibleLen = 0;
      let cancelledFinalized = false;

      const finalizeCancelled = (rawPartial: string) => {
        if (cancelledFinalized) return;
        cancelledFinalized = true;
        this.deps.delegation.cancelChildrenOfTask(ctx.ownerKey, taskId);
        const partialVisible = extractFollowupsFromReply(rawPartial).cleanText;
        for (const st of stepsTrace) {
          if (st && st.status === 'running') st.status = 'cancelled';
        }
        if (!opts.isSubagent) {
          if (!opts.isWakeup && stepsTrace.length > 0 && !isPureDelegationSteps(stepsTrace)) {
            this.saveTaskTrace(ctx.ownerKey, {
              taskId,
              conversationId: convId,
              prompt: uiPrompt.slice(0, 200),
              title: activeRun?.title || initialTitle,
              status: 'cancelled',
              summary: lang === 'en' ? 'Stopped by user' : '已终止',
              fullSummary: partialVisible.slice(0, 6000),
              spans: stepsTrace,
              ts: traceStartedAt,
            });
            this.deps.wsHub.broadcastOwner(ctx.ownerKey, { type: 'trace.updated', taskId, conversationId: convId, status: 'cancelled' });
          }
          const hasCancelledArtifact = Boolean(partialVisible || stepsTrace.length > 0);
          if (hasCancelledArtifact) {
            const agentSnap = this.getActiveAgentSnapshot(ctx);
            this.deps.storage.appendMessage(ctx.ownerKey, convId, {
              role: 'assistant',
              kind: 'chat',
              visibility: 'public',
              senderType: 'agent',
              senderId: agentSnap.id,
              senderName: agentSnap.name,
              content: partialVisible,
              meta: {
                taskId,
                model,
                messageId: msgId,
                cancelled: true,
                ...(opts.isWakeup ? { wakeup: true } : {}),
                ...(!opts.isWakeup && stepsTrace.length ? { steps: stepsTrace } : {}),
              },
            });
            emit({
              type: 'chat.message',
              role: 'agent',
              messageId: msgId,
              text: partialVisible,
              stream: 'snapshot',
              final: true,
              cancelled: true,
              ...(!opts.isWakeup && stepsTrace.length ? { steps: stepsTrace } : {}),
            });
          }
          this.deps.storage.updateConversationMeta(ctx.ownerKey, convId, { status: 'idle' });
        }
        emit({ type: 'task.cancelled', messageId: msgId, text: partialVisible });
        emit({ type: 'agent.phase', phase: 'cancelled' });
      };

      const onPoolEvent = (ev: DshPoolEvent) => {
        if (opts.isSubagent) this.deps.delegation.touchSubagentActivity(convId);
        if (ev.type === 'llm_retry') {
          const retry = Number(ev.retry || 1);
          const maxRetries = Number(ev.maxRetries || 5);
          const delayMs = Number(ev.delayMs || 0);
          const reason = String(ev.message || ev.code || '');
          if (opts.isSubagent) {
            this.deps.delegation.recordSubagentRetry(convId, retry, maxRetries, delayMs, reason);
          } else {
            if (activeRun) {
              activeRun.phase = 'retrying';
              activeRun.updatedAt = Date.now();
            }
            emit({ type: 'agent.phase', phase: 'retrying', retry, maxRetries, delayMs, reason });
          }
          return;
        }
        if (ev.type === 'context_injection') {
          const kind = String(ev.kind || 'context');
          const summary = String(ev.summary || ev.text || '').trim();
          const humanTitle = lang === 'en'
            ? `Context Injection · ${kind}${summary ? ` · ${summary}` : ''}`
            : `上下文注入 · ${kind}${summary ? ` · ${summary}` : ''}`;
          const detail = String(ev.text || summary || '');
          const stepId = `ctx-${kind}-${Date.now()}-${crypto.randomBytes(2).toString('hex')}`;
          if (!opts.isSubagent) {
            upsertTraceStep({
              stepId,
              name: humanTitle,
              title: humanTitle,
              humanTitle,
              stepCategory: 'context_injection',
              status: 'done',
              humanDetail: detail,
              ts: Date.now(),
            });
            emit({
              type: 'task.step',
              stepId,
              title: humanTitle,
              humanTitle,
              stepCategory: 'context_injection',
              status: 'done',
              humanDetail: detail,
            });
          }
          return;
        }
        if (activeRun && activeRun.phase === 'retrying' && (ev.type === 'text' || ev.type === 'thinking' || ev.type === 'tool_call')) {
          activeRun.phase = 'running';
          activeRun.updatedAt = Date.now();
          emit({ type: 'agent.phase', phase: 'running' });
        }
        if (ev.type === 'thinking' && ev.text) {
          // BUG-19: Respect explicit thinking off toggle from composer
          if (opts.thinkingEnabled === false) return;
          if (activeRun) {
            activeRun.thinkingText += String(ev.text);
            activeRun.updatedAt = Date.now();
          }
          emit({ type: 'reasoning.delta', text: String(ev.text), delta: String(ev.text), stream: 'delta' });
        } else if (ev.type === 'text' && typeof ev.text === 'string' && ev.text) {
          lastTextOutputAt = Date.now();
          if (ev.delta) {
            streamedText += ev.text;
            const visible = stripFollowupsForStream(streamedText);
            if (activeRun) {
              activeRun.partialText = visible;
              activeRun.updatedAt = Date.now();
            }
            if (visible.length > emittedVisibleLen) {
              const deltaOut = visible.slice(emittedVisibleLen);
              emittedVisibleLen = visible.length;
              emit({ type: 'chat.message', role: 'agent', messageId: msgId, delta: deltaOut, stream: 'delta' });
            }
          } else if (!streamedText) {
            streamedText = ev.text;
            const visible = stripFollowupsForStream(streamedText);
            if (activeRun) {
              activeRun.partialText = visible;
              activeRun.updatedAt = Date.now();
            }
          }
        } else if (ev.type === 'tool_call') {
          toolStepsCount += 1;
          const callId = String(ev.callId || `step-${crypto.randomBytes(3).toString('hex')}`);
          const tool = String(ev.tool || 'tool');
          // delegation.ts is the single authoritative emitter for delegate_task steps;
          // report_task_title stays silent so it never creates noisy UI steps or empty-chat activity cards
          if (tool === 'report_task_title' || (!opts.isSubagent && tool === 'delegate_task')) {
            skippedCallIds.add(callId);
            return;
          }
          const humanTitle = friendlyToolTitle(tool, ev.input, lang);
          const formatPayload = (val: unknown, maxLen = 8000): string => {
            if (val === undefined || val === null) return '';
            if (typeof val === 'string') {
              const trimmed = val.trim();
              if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
                try { return JSON.stringify(JSON.parse(trimmed), null, 2).slice(0, maxLen); } catch {}
              }
              return val.slice(0, maxLen);
            }
            try { return JSON.stringify(val, null, 2).slice(0, maxLen); } catch { return String(val).slice(0, maxLen); }
          };
          const humanDetail = formatPayload(ev.input || {}, 8000);
          callTitles.set(callId, { tool, humanTitle, input: ev.input || {} });
          const built = buildCustomerMilestone({
            id: callId,
            tool,
            input: ev.input || {},
            lang,
            subRole: opts.isSubagent ? (opts.roleLabel || (lang === 'en' ? 'Subagent' : '子代理')) : undefined,
            status: 'running',
            resolveSkillName,
          });
          if (opts.isSubagent && opts.parentTaskId) {
            if (built.milestone) {
              this.deps.delegation.recordSubagentMilestone(convId, built.milestone, {
                deliverable: built.deliverable,
                source: built.source,
              });
            }
            const subStep = {
              stepId: `sub-${convId}-${callId}`,
              name: tool,
              title: tool,
              humanTitle,
              humanDetail,
              status: 'running',
              isSubagent: true,
              subConvId: convId,
              subagentRole: opts.roleLabel || (lang === 'en' ? 'Subagent' : '子代理'),
              ts: Date.now(),
            };
            this.deps.delegation.recordSubagentStep(convId, subStep);
            return;
          }
          if (built.milestone) pushMainMilestone(built.milestone, { deliverable: built.deliverable, source: built.source });
          upsertTraceStep({ stepId: callId, name: tool, title: tool, humanTitle, status: 'running', humanDetail, ts: Date.now() });
          emit({
            type: 'task.step',
            stepId: callId,
            title: tool,
            humanTitle,
            status: 'running',
            humanDetail,
          });
        } else if (ev.type === 'tool_result') {
          const callId = String(ev.callId || `step-${crypto.randomBytes(3).toString('hex')}`);
          if (skippedCallIds.has(callId)) return;
          const meta = callTitles.get(callId) || { tool: String(ev.tool || 'tool'), humanTitle: String(ev.tool || 'tool'), input: {} };
          if (!opts.isSubagent && (meta.tool === 'delegate_task' || String(ev.tool || '') === 'delegate_task' || meta.tool === 'tool')) return;
          let resultOkFalse = false;
          if (ev.result && typeof ev.result === 'object' && (ev.result as any).ok === false) {
            resultOkFalse = true;
          } else if (typeof ev.result === 'string' && ev.result.trim().startsWith('{')) {
            try {
              const parsedRes = JSON.parse(ev.result);
              if (parsedRes && parsedRes.ok === false) resultOkFalse = true;
            } catch { /* ignore */ }
          }
          const isErr = Boolean(ev.error) || ev.status === 'error' || resultOkFalse;
          const formatResult = (val: unknown, maxLen = 8000): string => {
            if (val === undefined || val === null) return '';
            if (typeof val === 'string') {
              const trimmed = val.trim();
              if ((trimmed.startsWith('{') && trimmed.endsWith('}')) || (trimmed.startsWith('[') && trimmed.endsWith(']'))) {
                try { return JSON.stringify(JSON.parse(trimmed), null, 2).slice(0, maxLen); } catch {}
              }
              return val.slice(0, maxLen);
            }
            try { return JSON.stringify(val, null, 2).slice(0, maxLen); } catch { return String(val).slice(0, maxLen); }
          };
          const detail = isErr
            ? formatResult(ev.error, 8000)
            : formatResult(ev.result || {}, 8000);
          const rawResStr = typeof ev.result === 'string'
            ? ev.result
            : (() => { try { return JSON.stringify(isErr ? ev.error : (ev.result || {})); } catch { return ''; } })();
          const builtRes = buildCustomerMilestone({
            id: callId,
            tool: meta.tool,
            input: meta.input || {},
            resultRaw: rawResStr,
            isErr,
            lang,
            subRole: opts.isSubagent ? (opts.roleLabel || (lang === 'en' ? 'Subagent' : '子代理')) : undefined,
            status: isErr ? 'error' : 'done',
            resolveSkillName,
          });
          if (opts.isSubagent && opts.parentTaskId) {
            if (builtRes.milestone) {
              this.deps.delegation.recordSubagentMilestone(convId, builtRes.milestone, {
                deliverable: builtRes.deliverable,
                source: builtRes.source,
              });
            }
            const subStep = {
              stepId: `sub-${convId}-${callId}`,
              name: meta.tool,
              title: meta.tool,
              humanTitle: meta.humanTitle,
              humanDetail: detail,
              status: isErr ? 'error' : 'done',
              isSubagent: true,
              subConvId: convId,
              subagentRole: opts.roleLabel || (lang === 'en' ? 'Subagent' : '子代理'),
              ts: Date.now(),
            };
            this.deps.delegation.recordSubagentStep(convId, subStep);
            return;
          }
          if (builtRes.milestone) pushMainMilestone(builtRes.milestone, { deliverable: builtRes.deliverable, source: builtRes.source });
          upsertTraceStep({ stepId: callId, name: meta.tool, title: meta.tool, humanTitle: meta.humanTitle, status: isErr ? 'error' : 'done', humanDetail: detail, ts: Date.now() });
          emit({
            type: 'task.step',
            title: meta.tool,
            stepId: callId,
            humanTitle: meta.humanTitle,
            status: isErr ? 'error' : 'done',
            humanDetail: detail,
          });
        }
      };

      const wsDir = path.join(this.deps.dataDir, 'workspaces', safeSlug(ctx.ownerKey, 'default'));
      fs.mkdirSync(wsDir, { recursive: true });

      const execResult = this.deps.taskExecutor
        ? await this.deps.taskExecutor.run(
            {
              taskId,
              conversationKey: convKey,
              conversationId: convId,
              tenantId: ctx.tenantId,
              userId: ctx.userId,
              ownerKey: ctx.ownerKey,
              capabilityToken,
              depth: opts.depth,
              scope: opts.scope,
              model,
              lang,
              systemPrompt: `You are MioAgent, an AI agent powered by the ${model} model.\n\n${FIXED_SHARED_SYSTEM_PROMPT}`,
              prompt: finalTurnPrompt,
              seedMessages,
              isSubagent: opts.isSubagent,
            },
            onPoolEvent,
            ctrl.signal,
          )
        : await this.dshPool.runTask(
            {
              taskId,
              conversationKey: convKey,
              conversationId: convId,
              tenantId: ctx.tenantId,
              userId: ctx.userId,
              ownerKey: ctx.ownerKey,
              capabilityToken,
              depth: opts.depth,
              scope: opts.scope,
              model,
              reasoningEffort: undefined,
              generation: conv.generation || 1,
              isSubagent: opts.isSubagent,
              prompt: finalTurnPrompt,
              cwd: wsDir,
              seedMessages,
              disposeAfterTurn: false,
            },
            onPoolEvent,
            ctrl.signal,
          );

      const cancelled = ctrl.signal.aborted || execResult.reason?.kind === 'cancelled';
      if (cancelled) {
        finalizeCancelled(streamedText || execResult.text || '');
        return { ok: false, text: extractFollowupsFromReply(streamedText || execResult.text || '').cleanText, cancelled: true };
      }

      if (execResult.reason?.kind === 'error') {
        const errText = String(execResult.reason.error?.message || 'DSH execution failed');
        if (!opts.isSubagent && !opts.isWakeup) {
          this.saveTaskTrace(ctx.ownerKey, {
            taskId,
            conversationId: convId,
            prompt: uiPrompt.slice(0, 200),
            title: activeRun?.title || initialTitle,
            status: 'error',
            summary: errText.slice(0, 120),
            fullSummary: errText.slice(0, 2000),
            spans: stepsTrace,
            ts: traceStartedAt,
          });
          this.deps.wsHub.broadcastOwner(ctx.ownerKey, { type: 'trace.updated', taskId, conversationId: convId, status: 'error' });
        }
        emit({ type: 'chat.message', role: 'agent', messageId: msgId, text: errText, isError: true, stream: 'snapshot', final: true });
        emit({ type: 'task.error', error: errText });
        emit({ type: 'agent.phase', phase: 'error' });
        return { ok: false, text: '', error: errText };
      }

      const rawReply = stripLeadingEnglishPreamble(String(execResult.text || streamedText || '').trim(), lang);
      const parsedFollowups = extractFollowupsFromReply(rawReply);
      const reply = parsedFollowups.cleanText;
      const followups = !opts.isSubagent ? parsedFollowups.followups : [];
      const recordedUsage = this.recordUsage(ctx.ownerKey, execResult.usage, opts.prompt, reply);
      if (!opts.isSubagent) {
        const existingParent = this.getTaskTraceById(ctx.ownerKey, activityTaskId);
        const stillRunningSubs = this.deps.delegation.hasRunningSubagentsForParentTask(ctx.ownerKey, activityTaskId);
        const hasSubtasks = Boolean(Array.isArray(existingParent?.subtasks) && existingParent!.subtasks.length > 0) || stillRunningSubs;
        const hadSubstantiveWork = milestonesTrace.length > 0 || deliverablesTrace.length > 0 || hasSubtasks || Boolean(opts.parentActivityTaskId && existingParent);

        if (opts.isWakeup && opts.parentActivityTaskId && existingParent) {
          let mergedMilestones: TaskActivityMilestone[] = Array.isArray(existingParent.milestones)
            ? existingParent.milestones.slice()
            : [];
          for (const m of milestonesTrace) {
            mergedMilestones = appendOrAggregateMilestone(mergedMilestones, m, lang);
          }
          const mergedDeliverables = Array.isArray(existingParent.deliverables) ? existingParent.deliverables.slice() : [];
          for (const d of deliverablesTrace) {
            const dKey = d.kind === 'doc' ? d.title.trim().toLowerCase() : d.id;
            const dIdx = mergedDeliverables.findIndex((x) =>
              x.kind === d.kind && ((x.kind === 'doc' && x.title.trim().toLowerCase() === dKey) || x.id === d.id),
            );
            if (dIdx >= 0) mergedDeliverables[dIdx] = d;
            else mergedDeliverables.push(d);
          }
          const mergedSources = Array.isArray(existingParent.sources) ? existingParent.sources.slice() : [];
          for (const s of sourcesTrace) {
            if (!mergedSources.some((x) => x.url === s.url) && mergedSources.length < 40) mergedSources.push(s);
          }
          const mergedArtifacts = Array.isArray(existingParent.artifacts) ? existingParent.artifacts.slice() : [];
          for (const a of (opts.wakeupArtifacts || [])) {
            if (!mergedArtifacts.some((x) => x.scope === a.scope && x.path === a.path)) mergedArtifacts.push(a);
          }
          const subtasks = Array.isArray(existingParent.subtasks) ? existingParent.subtasks : [];
          const category = deriveActivityCategory(mergedMilestones, subtasks, mergedDeliverables);
          const cleanedFinal = stripProcessNarration(reply, lang);
          const shortSummary = cleanCustomerSummary(activeRun?.customSummary || cleanedFinal, lang, 110);
          const nextStatus: TaskActivityRecord['status'] = stillRunningSubs ? 'running' : 'done';
          const liveSummary = stillRunningSubs
            ? buildLiveProgressSummary(subtasks, mergedMilestones, lang)
            : (shortSummary || (lang === 'en' ? 'Completed' : '已完成'));
          this.saveTaskTrace(ctx.ownerKey, {
            ...existingParent,
            taskId: activityTaskId,
            conversationId: convId,
            schemaVersion: 2,
            status: nextStatus,
            category,
            liveSummary,
            summary: liveSummary,
            finalSummary: nextStatus === 'done' ? cleanedFinal.slice(0, 6000) : (existingParent.finalSummary || ''),
            fullSummary: nextStatus === 'done' ? cleanedFinal.slice(0, 6000) : (existingParent.fullSummary || ''),
            milestones: mergedMilestones,
            deliverables: mergedDeliverables,
            sources: mergedSources,
            artifacts: mergedArtifacts,
            updatedAt: Date.now(),
            ...(nextStatus === 'done' ? { completedAt: Date.now() } : {}),
          });
          this.deps.wsHub.broadcastOwner(ctx.ownerKey, {
            type: 'trace.updated',
            taskId: activityTaskId,
            conversationId: convId,
            status: nextStatus,
            title: existingParent.title,
          });
        } else if (!opts.isWakeup && hadSubstantiveWork) {
          const subtasks = Array.isArray(existingParent?.subtasks) ? existingParent!.subtasks : [];
          const category = deriveActivityCategory(milestonesTrace, subtasks, deliverablesTrace);
          const title = activeRun?.customTitle || refineTaskTitle(uiPrompt, undefined, category, lang);
          if (isFirstUserTurn && title) {
            this.deps.storage.updateConversationMeta(ctx.ownerKey, convId, { title });
            this.deps.wsHub.broadcastOwner(ctx.ownerKey, { type: 'conversation.titled', conversationId: convId, title });
          }
          const cleanedFinal = stripProcessNarration(reply, lang);
          const shortSummary = cleanCustomerSummary(activeRun?.customSummary || cleanedFinal, lang, 110);
          const nextStatus: TaskActivityRecord['status'] = stillRunningSubs ? 'running' : 'done';
          const liveSummary = stillRunningSubs
            ? buildLiveProgressSummary(subtasks, milestonesTrace, lang)
            : (shortSummary || (lang === 'en' ? 'Completed' : '已完成'));
          this.saveTaskTrace(ctx.ownerKey, {
            taskId: activityTaskId,
            conversationId: convId,
            schemaVersion: 2,
            prompt: uiPrompt.slice(0, 200),
            title,
            status: nextStatus,
            category,
            liveSummary,
            summary: liveSummary,
            finalSummary: nextStatus === 'done' ? cleanedFinal.slice(0, 6000) : '',
            fullSummary: nextStatus === 'done' ? cleanedFinal.slice(0, 6000) : '',
            subtasks,
            milestones: milestonesTrace,
            deliverables: deliverablesTrace,
            sources: sourcesTrace,
            artifacts: Array.isArray(existingParent?.artifacts) ? existingParent!.artifacts : [],
            usage: recordedUsage,
            ts: existingParent?.ts || traceStartedAt,
            updatedAt: Date.now(),
            ...(nextStatus === 'done' ? { completedAt: Date.now() } : {}),
          });
          this.deps.wsHub.broadcastOwner(ctx.ownerKey, {
            type: 'trace.updated',
            taskId: activityTaskId,
            conversationId: convId,
            status: nextStatus,
            title,
          });
        } else if (!opts.isWakeup && !hadSubstantiveWork) {
          this.deleteTaskTrace(ctx.ownerKey, taskId);
        }
      }
      const docCards = !opts.isSubagent
        ? deliverablesTrace
            .filter((d) => d.kind === 'doc')
            .map((d) => ({
              id: d.id,
              title: d.title,
              ...(d.path ? { tempPath: d.path, downloadUrl: d.downloadUrl || `/api/mirror/files/download?scope=temp&path=${encodeURIComponent(d.path)}` } : {}),
            }))
        : [];
      const agentSnap = this.getActiveAgentSnapshot(ctx);
      this.deps.storage.appendMessage(ctx.ownerKey, convId, {
        role: 'assistant',
        kind: 'chat',
        visibility: 'public',
        senderType: 'agent',
        senderId: agentSnap.id,
        senderName: agentSnap.name,
        content: reply,
        meta: {
          taskId,
          model,
          messageId: msgId,
          usage: recordedUsage,
          ...(opts.isWakeup ? { wakeup: true } : {}),
          ...(opts.wakeupArtifacts?.length ? { artifacts: opts.wakeupArtifacts } : {}),
          ...(docCards.length ? { docCards } : {}),
          ...(followups.length ? { followups } : {}),
          ...(!opts.isWakeup && stepsTrace.length ? { steps: stepsTrace } : {}),
        },
      });
      this.deps.storage.updateConversationMeta(ctx.ownerKey, convId, {
        mcpVer: nextMcpVer,
        memVer: nextMemVer,
        skillVer: nextSkillVer,
        personaVer: nextPersonaVer,
        ...(!conv.initialContextSnapshot && l1Snapshot ? { initialContextSnapshot: l1Snapshot } : {}),
        status: opts.isSubagent ? 'done' : 'idle',
        ...(opts.isSubagent ? { resultSummary: reply.slice(0, 2000) } : {}),
      });

      emit({
        type: 'chat.message',
        role: 'agent',
        messageId: msgId,
        text: reply,
        stream: 'snapshot',
        final: true,
        usage: recordedUsage,
        ...(opts.isWakeup ? { wakeup: true } : {}),
        ...(opts.wakeupArtifacts?.length ? { artifacts: opts.wakeupArtifacts } : {}),
        ...(docCards.length ? { docCards } : {}),
        ...(followups.length ? { followups } : {}),
      });
      emit({ type: 'task.completed', text: reply });
      emit({ type: 'agent.phase', phase: 'done' });
      return { ok: true, text: reply };
    } catch (err: any) {
      const cancelled = ctrl.signal.aborted;
      const errMsg = String(err?.message || err);
      if (cancelled) {
        finalizeCancelled(streamedText || '');
        return { ok: false, text: extractFollowupsFromReply(streamedText || '').cleanText, cancelled: true };
      }
      emit({ type: 'chat.message', role: 'agent', messageId: msgId, text: errMsg, isError: true, stream: 'snapshot', final: true });
      emit({ type: 'task.error', error: errMsg });
      emit({ type: 'agent.phase', phase: 'error' });
      return { ok: false, text: '', error: errMsg };
    } finally {
      clearInterval(lockRenewTimer);
      if (tokenRefreshTimer) clearInterval(tokenRefreshTimer);
      if (heartbeatTimer) clearInterval(heartbeatTimer);
      unsubCancel();
      this.activeControllers.delete(taskId);
      this.activeRuns.delete(convKey);
      this.activeRunsByTaskId.delete(taskId);
      await this.deps.clusterBus.releaseLock(lockKey, lockToken);
      this.deps.limiter.release(ctx.ownerKey);
      if (!opts.isSubagent) this.drainQueue(convKey);
    }
  }
}
