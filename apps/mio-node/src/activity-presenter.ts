/**
 * activity-presenter.ts — Customer-facing Activity ("动态") presentation & aggregation engine.
 *
 * Principles:
 *   1. Strictly 1 user substantive request = 1 parent Activity card (subagents live inside `subtasks[]`).
 *   2. Zero internal/debug noise tools (`get_goal`, `todo_write`, `job_list`, failed `skill`, etc.).
 *   3. Zero raw JSON payloads exposed in customer-facing titles or step details.
 *   4. Consecutive research/fetch calls fold into 1 clean milestone with clickable sources.
 */

import { deriveHumanSourceTitle, normalizeClickableSourceUrl } from './web-extract.ts';

export interface TaskSourceItem {
  url: string;
  domain: string;
  title?: string;
  ok: boolean;
}

export type MilestonePhase =
  | 'plan'
  | 'research'
  | 'collab'
  | 'consult'
  | 'write'
  | 'memory'
  | 'browser'
  | 'script'
  | 'mcp'
  | 'verify';

export interface TaskActivityMilestone {
  id: string;
  phase: MilestonePhase;
  label: string;
  detailText: string;
  status: 'running' | 'done' | 'error' | 'cancelled';
  count?: number;
  sources?: TaskSourceItem[];
  subRole?: string;
  /** Internal dedupe keys (not shown in customer UI) */
  seenCallIds?: string[];
  docKey?: string;
  ts: number;
}

export interface TaskSubtaskSummary {
  subConvId: string;
  subTaskId: string;
  role: string;
  goal: string;
  status: 'running' | 'waiting_approval' | 'consulting' | 'done' | 'cancelled' | 'error';
  progressLabel: string;
  sourceCount: number;
  retry?: number;
  maxRetries?: number;
  summary?: string;
  milestones: TaskActivityMilestone[];
  updatedAt: number;
}

export interface TaskDeliverable {
  kind: 'doc' | 'temp_file' | 'vault_file' | 'memory' | 'schedule' | 'setting';
  id: string;
  title: string;
  previewText?: string;
  downloadUrl?: string;
  scope?: string;
  path?: string;
}

export interface TaskActivityRecord {
  taskId: string;
  conversationId: string;
  schemaVersion: 2;
  title: string;
  prompt: string;
  status: 'running' | 'done' | 'cancelled' | 'error';
  category: 'research' | 'doc' | 'memory' | 'browser' | 'script' | 'mcp' | 'collab' | 'done';
  liveSummary: string;
  summary: string;
  finalSummary: string;
  fullSummary: string;
  subtasks: TaskSubtaskSummary[];
  milestones: TaskActivityMilestone[];
  deliverables: TaskDeliverable[];
  sources: TaskSourceItem[];
  artifacts: Array<{ scope: string; path: string; name: string; size?: number; downloadUrl?: string }>;
  ts: number;
  updatedAt: number;
  completedAt?: number;
  /** @deprecated legacy compatibility */
  spans?: Array<Record<string, any>>;
  /** @deprecated legacy compatibility */
  isSubagentTrace?: boolean;
}

const NOISE_TOOL_EXACT = new Set([
  'get_goal',
  'todo_write',
  'report_task_title',
  'job_list',
  'job_output',
  'job_kill',
  'tenant_mcp_describe',
  'delegate_task',
  'reply_subagent',
  'cancel_subagent',
]);

const NOISE_WORKSPACE_ACTIONS = new Set([
  'doc_list',
  'file_list',
  'file_search',
  'note_list',
  'goal_list',
  'scheduled_list',
]);

export function unwrapProxyUrl(rawUrl: string): string {
  const s = String(rawUrl || '').trim();
  if (!s) return '';
  const jina = s.match(/^https?:\/\/r\.jina\.ai\/(https?:\/\/.+)$/i);
  if (jina) return jina[1];
  return s;
}

export function extractCleanDomain(rawUrl: string): string {
  const unwrapped = unwrapProxyUrl(rawUrl);
  if (!unwrapped) return '';
  try {
    const u = new URL(unwrapped);
    return u.hostname.replace(/^www\./i, '');
  } catch {
    const m = unwrapped.match(/([a-z0-9.-]+\.[a-z]{2,})/i);
    return m ? m[1].replace(/^www\./i, '') : '';
  }
}

export function isNoiseTool(toolName: string, input?: any, isErr = false, resultObj?: any): boolean {
  const t = String(toolName || '').trim().toLowerCase();
  if (!t) return true;
  if (NOISE_TOOL_EXACT.has(t)) return true;
  if (t === 'skill' && isErr) return true;
  if (t === 'skill' && resultObj && resultObj.ok === false) return true;
  if (t.includes('workspace_tool') || t === 'workspace') {
    const act = String(input?.action || '').trim().toLowerCase();
    if (NOISE_WORKSPACE_ACTIONS.has(act)) return true;
    if (act === 'memory_search') {
      const items = resultObj?.items || resultObj?.results || resultObj?.matches;
      if (Array.isArray(items) && items.length === 0) return true;
    }
  }
  if (t === 'platform_settings') {
    const act = String(input?.action || '').trim().toLowerCase();
    if (act === 'help' || act.endsWith('.list') || act.endsWith('.get')) return true;
  }
  return false;
}

function safeParseJson(raw?: string): any {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith('{') && !trimmed.startsWith('[')) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

export function buildCustomerMilestone(opts: {
  id: string;
  tool: string;
  input?: any;
  resultRaw?: string;
  isErr?: boolean;
  lang: 'en' | 'zh-CN';
  subRole?: string;
  status?: 'running' | 'done' | 'error';
  resolveSkillName?: (rawId: string) => string;
  ts?: number;
}): { milestone: TaskActivityMilestone | null; deliverable?: TaskDeliverable; source?: TaskSourceItem } {
  const t = String(opts.tool || '').trim();
  const tl = t.toLowerCase();
  const input = opts.input && typeof opts.input === 'object' ? opts.input : {};
  const parsed = safeParseJson(opts.resultRaw);
  const failed = Boolean(opts.isErr || (parsed && parsed.ok === false));
  const en = opts.lang === 'en';
  const ts = opts.ts || Date.now();
  const status: TaskActivityMilestone['status'] = opts.status || (failed ? 'error' : 'done');

  if (isNoiseTool(tl, input, failed, parsed)) {
    return { milestone: null };
  }

  // 1. Public web fetch (curl_fetch)
  if (tl.includes('curl_fetch')) {
    const rawTargetUrl = unwrapProxyUrl(String(input.url || parsed?.url || ''));
    const cleanUrl = normalizeClickableSourceUrl(rawTargetUrl);
    const domain = extractCleanDomain(cleanUrl || rawTargetUrl) || (en ? 'public web' : '公开网页');
    const sourceTitle = deriveHumanSourceTitle(rawTargetUrl, parsed?.title ? String(parsed.title) : undefined);
    const isRawMode = String(input.mode || parsed?.mode || '') === 'raw';
    const source: TaskSourceItem | undefined = cleanUrl
      ? { url: cleanUrl, domain, title: sourceTitle, ok: !failed }
      : undefined;
    const label = isRawMode
      ? (status === 'running'
          ? (en ? `Inspecting structure of ${domain}…` : `正在查看 ${domain} 页面结构…`)
          : (en ? `Inspected structure of ${domain}` : `查看页面结构：${domain}`))
      : (status === 'running'
          ? (en ? `Reading ${sourceTitle}…` : `正在查阅 ${sourceTitle}…`)
          : (en ? `Reviewed ${sourceTitle}` : `查阅 ${sourceTitle}`));
    const detailText = failed
      ? (en ? `Access to ${domain} was limited; switched to other public sources.` : `访问 ${domain} 受限，已改用其他公开来源。`)
      : (parsed?.hint === 'SPA_EMPTY_SHELL'
          ? (en ? `${domain} renders dynamically via JavaScript and returned little static text.` : `${domain} 为动态渲染页面，静态抓取未返回正文内容。`)
          : (en ? `Retrieved public information from ${sourceTitle}.` : `已获取「${sourceTitle}」的公开内容。`));
    return {
      milestone: {
        id: opts.id,
        phase: 'research',
        label,
        detailText,
        status: status === 'running' ? 'running' : (failed ? 'error' : 'done'),
        count: 1,
        seenCallIds: opts.id ? [opts.id] : [],
        sources: source ? [source] : [],
        ...(opts.subRole ? { subRole: opts.subRole } : {}),
        ts,
      },
      source,
    };
  }

  // 2. Cloud browser
  if (tl.includes('browser_')) {
    const act = String(input.action || (input.url ? 'navigate' : 'extract')).toLowerCase();
    const cleanUrl = unwrapProxyUrl(String(input.url || parsed?.url || ''));
    const domain = extractCleanDomain(cleanUrl) || (en ? 'webpage' : '当前页面');
    const source: TaskSourceItem | undefined = cleanUrl
      ? { url: cleanUrl, domain, title: parsed?.title ? String(parsed.title).slice(0, 80) : undefined, ok: !failed }
      : undefined;
    const pageTitle = parsed?.title ? String(parsed.title).trim().slice(0, 48) : '';
    const targetTxt = String(input.text || input.selector || parsed?.clickedText || '').trim().slice(0, 32);
    let label = en ? `Browsed ${domain}` : `浏览网页：${domain}`;
    let detailText = failed
      ? (parsed?.message ? String(parsed.message) : (en ? `Could not complete browsing ${domain}.` : `未能完成对 ${domain} 的浏览操作。`))
      : (pageTitle
          ? (en ? `Opened "${pageTitle}" (${domain}) in the cloud browser and extracted key details.` : `已通过云端浏览器打开「${pageTitle}」（${domain}）并提取关键信息。`)
          : (en ? `Opened ${domain} in the cloud browser and extracted key details.` : `已通过云端浏览器打开 ${domain} 并提取关键信息。`));
    if (act === 'click') {
      const clickLabel = targetTxt || (input.ref ? String(input.ref) : (en ? 'element' : '目标按钮'));
      label = en ? `Clicked: ${clickLabel}` : `点击页面元素：${clickLabel}`;
      if (!failed) detailText = en ? `Clicked "${clickLabel}" on ${domain}.` : `已在 ${domain} 点击「${clickLabel}」。`;
    } else if (act === 'type') {
      label = en ? `Entered text in page` : `在网页中输入内容`;
      if (!failed) detailText = en ? `Filled input on ${domain}${input.submit ? ' and submitted' : ''}.` : `已在 ${domain} 填写输入框${input.submit ? '并提交' : ''}。`;
    } else if (act === 'scroll') {
      label = en ? `Scrolled page` : `滚动浏览网页`;
      if (!failed) detailText = en ? `Scrolled ${input.direction === 'up' ? 'up' : 'down'} on ${domain}.` : `已在 ${domain} ${input.direction === 'up' ? '向上' : '向下'}滚动页面。`;
    } else if (act === 'snapshot' || act === 'extract') {
      label = en ? `Read page structure & controls` : `读取页面结构与交互元素`;
    }
    return {
      milestone: {
        id: opts.id,
        phase: 'browser',
        label,
        detailText,
        status,
        sources: source ? [source] : [],
        ...(opts.subRole ? { subRole: opts.subRole } : {}),
        ts,
      },
      source,
    };
  }

  // 3. Workspace docs / memory / notes / files / schedules
  if (tl.includes('workspace')) {
    const act = String(input.action || '').trim().toLowerCase();
    const p = input.params && typeof input.params === 'object' ? input.params : {};
    if (act === 'doc_create' || act === 'doc_update') {
      const docObj = parsed?.doc || {};
      const docId = String(docObj.id || docObj.docId || p.docId || p.id || '');
      const docTitle = String(docObj.title || p.title || (en ? 'Workspace Document' : '工作区文档')).trim().slice(0, 64);
      const docKey = (docTitle || docId).toLowerCase().replace(/\.(md|markdown|txt)$/i, '').trim();
      const isUpdate = act === 'doc_update';
      const deliverable: TaskDeliverable | undefined = (status === 'done' && !failed && (docId || docTitle))
        ? {
            kind: 'doc',
            id: docId || docTitle,
            title: docTitle,
            previewText: String(docObj.content || p.content || '').slice(0, 200),
            ...(docObj.tempPath ? { path: String(docObj.tempPath), scope: 'temp', downloadUrl: `/api/mirror/files/download?scope=temp&path=${encodeURIComponent(String(docObj.tempPath))}` } : {}),
          }
        : undefined;
      return {
        milestone: {
          id: opts.id,
          phase: 'write',
          docKey: docKey || undefined,
          seenCallIds: opts.id ? [opts.id] : [],
          label: en
            ? `${isUpdate ? 'Updated' : 'Drafted'} document: ${docTitle}`
            : `${isUpdate ? '修订' : '编写'}文档：${docTitle}`,
          detailText: failed
            ? (en ? `Could not save "${docTitle}".` : `未能保存文档「${docTitle}」。`)
            : (status === 'running'
                ? (en ? `Writing "${docTitle}"…` : `正在编写文档「${docTitle}」…`)
                : (en
                    ? `Saved "${docTitle}" to Workspace Docs and session temp space. Click the file card below the reply to preview or save to Library.`
                    : `已将「${docTitle}」保存至工作区文档并同步到会话临时空间，可在回复下方文件卡片直接预览、下载或转存长期资料库。`)),
          status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
        deliverable,
      };
    }
    if (act === 'memory_add') {
      const item = parsed?.item || {};
      const preview = String(item.summary || item.title || p.content || p.summary || '').trim().slice(0, 180);
      const memId = String(item.id || `mem-${ts}`);
      const shortTitle = preview ? (preview.length > 24 ? `${preview.slice(0, 24)}…` : preview) : (en ? 'Long-term memory' : '长期记忆条目');
      const rejected = Boolean(failed && (parsed?.error === 'USER_REJECTED' || parsed?.error === 'APPROVAL_TIMEOUT'));
      const deliverable: TaskDeliverable | undefined = (status === 'done' && !failed)
        ? { kind: 'memory', id: memId, title: shortTitle, previewText: preview }
        : undefined;
      return {
        milestone: {
          id: opts.id,
          phase: 'memory',
          label: rejected
            ? (en ? 'Memory update skipped' : '未写入长期记忆')
            : (en ? 'Saved to long-term memory' : '保存到长期记忆'),
          detailText: rejected
            ? (String(parsed?.message || (en ? 'Memory update was not approved.' : '未经确认，未写入长期记忆。')))
            : failed
              ? (en ? 'Could not save to long-term memory.' : '长期记忆保存未能完成。')
              : (en ? `Saved preference/fact: "${preview}"` : `已记录长期记忆：「${preview}」`),
          status: rejected ? 'cancelled' : status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
        deliverable,
      };
    }
    if (act === 'memory_delete') {
      return {
        milestone: {
          id: opts.id,
          phase: 'memory',
          label: en ? 'Removed long-term memory' : '移除长期记忆',
          detailText: en ? 'Removed the specified entry from long-term memory.' : '已从长期记忆中移除指定条目。',
          status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
      };
    }
    if (act === 'memory_search') {
      const items = parsed?.items || parsed?.results || parsed?.matches || [];
      const cnt = Array.isArray(items) ? items.length : 0;
      return {
        milestone: {
          id: opts.id,
          phase: 'memory',
          label: en ? `Checked memory (${cnt} found)` : `查阅相关记忆（命中 ${cnt} 条）`,
          detailText: en
            ? `Searched long-term memory and found ${cnt} relevant record(s).`
            : `已检索长期记忆，找到 ${cnt} 条相关记录作为参考。`,
          status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
      };
    }
    if (act === 'note_create' || act === 'note_update') {
      const nTitle = String(parsed?.note?.title || p.title || (en ? 'Quick note' : '速记笔记')).trim().slice(0, 48);
      return {
        milestone: {
          id: opts.id,
          phase: 'write',
          label: en ? `Saved note: ${nTitle}` : `保存速记：${nTitle}`,
          detailText: en ? `Updated quick note "${nTitle}".` : `已保存速记笔记「${nTitle}」。`,
          status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
      };
    }
    if (act === 'file_write_temp' || act === 'file_save_to_vault') {
      const fName = String(p.newName || p.name || p.path || parsed?.path || (en ? 'File' : '文件')).split('/').pop() || 'file';
      const isVault = act === 'file_save_to_vault';
      const scope = isVault ? 'vault' : 'temp';
      const fPath = String(parsed?.path || p.path || p.newName || fName);
      const deliverable: TaskDeliverable | undefined = (status === 'done' && !failed)
        ? {
            kind: isVault ? 'vault_file' : 'temp_file',
            id: `${scope}:${fPath}`,
            title: fName,
            scope,
            path: fPath,
            downloadUrl: `/api/mirror/files/download?scope=${encodeURIComponent(scope)}&path=${encodeURIComponent(fPath)}`,
          }
        : undefined;
      return {
        milestone: {
          id: opts.id,
          phase: 'write',
          label: en
            ? `${isVault ? 'Saved to Library' : 'Created file'}: ${fName}`
            : `${isVault ? '转存资料库' : '生成文件'}：${fName}`,
          detailText: en
            ? `Saved "${fName}" in your ${isVault ? 'Library' : 'temporary workspace'}.`
            : `已将「${fName}」保存至${isVault ? '长期资料库' : '临时工作空间'}。`,
          status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
        deliverable,
      };
    }
    if (act === 'scheduled_create') {
      const sTitle = String(parsed?.item?.title || p.title || (en ? 'Scheduled task' : '定时任务')).slice(0, 48);
      return {
        milestone: {
          id: opts.id,
          phase: 'write',
          label: en ? `Created schedule: ${sTitle}` : `创建定时任务：${sTitle}`,
          detailText: en ? `Scheduled recurring task "${sTitle}".` : `已创建定时任务「${sTitle}」。`,
          status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
        deliverable: (status === 'done' && !failed) ? { kind: 'schedule', id: String(parsed?.item?.id || sTitle), title: sTitle } : undefined,
      };
    }
    if (act === 'doc_read' || act === 'file_read' || act === 'note_read') {
      const target = String(p.title || p.path || p.docId || p.noteId || '').split('/').pop() || (en ? 'workspace item' : '工作区内容');
      return {
        milestone: {
          id: opts.id,
          phase: 'research',
          label: en ? `Read ${target}` : `读取 ${target}`,
          detailText: en ? `Read "${target}" from your workspace.` : `已读取工作区内容「${target}」。`,
          status,
          ...(opts.subRole ? { subRole: opts.subRole } : {}),
          ts,
        },
      };
    }
    return { milestone: null };
  }

  // 4. Isolated script execution
  if (tl === 'run_script') {
    const langName = String(input.language || 'bash').toLowerCase() === 'python'
      ? 'Python'
      : String(input.language || 'bash').toLowerCase() === 'node'
        ? 'Node.js'
        : 'Shell';
    return {
      milestone: {
        id: opts.id,
        phase: 'script',
        label: en ? `Ran isolated ${langName} script` : `运行隔离 ${langName} 脚本`,
        detailText: failed
          ? (en ? `${langName} script did not finish cleanly.` : `${langName} 脚本执行未成功完成。`)
          : (en ? `Executed ${langName} script inside a network-isolated sandbox.` : `已在无网络隔离环境中完成 ${langName} 脚本运行。`),
        status,
        ...(opts.subRole ? { subRole: opts.subRole } : {}),
        ts,
      },
    };
  }

  // 5. Subagent -> Main Agent scope consultation
  if (tl === 'ask_parent') {
    const q = String(input.question || '').trim();
    const reply = parsed?.reply ? String(parsed.reply).trim() : '';
    const detailText = reply && reply !== 'NOTIFIED_PARENT'
      ? (en ? `Question: ${q}\n\nDecision: ${reply}` : `确认事项：${q}\n\n已确认口径：${reply}`)
      : (q || (en ? 'Confirmed task scope with main agent.' : '已与主代理对齐执行口径。'));
    return {
      milestone: {
        id: opts.id,
        phase: 'consult',
        label: en ? 'Confirmed scope' : '确认执行口径',
        detailText,
        status,
        ...(opts.subRole ? { subRole: opts.subRole } : {}),
        ts,
      },
    };
  }

  // 6. Tenant MCP connector call
  if (tl === 'tenant_mcp_call') {
    const toolLabel = String(input.toolName || (en ? 'connector tool' : '连接器能力'));
    return {
      milestone: {
        id: opts.id,
        phase: 'mcp',
        label: en ? `Used connector: ${toolLabel}` : `调用连接器：${toolLabel}`,
        detailText: failed
          ? (en ? `Connector call "${toolLabel}" did not succeed.` : `连接器能力「${toolLabel}」调用未成功。`)
          : (en ? `Completed authorized call to "${toolLabel}".` : `已完成对已授权连接器「${toolLabel}」的调用。`),
        status,
        ...(opts.subRole ? { subRole: opts.subRole } : {}),
        ts,
      },
    };
  }

  // 7. Platform settings
  if (tl === 'platform_settings') {
    const act = String(input.action || '').trim();
    return {
      milestone: {
        id: opts.id,
        phase: 'write',
        label: en ? `Updated platform setting` : `调整平台设置`,
        detailText: en ? `Applied setting update (${act || 'settings'}).` : `已处理平台设置变更。`,
        status,
        ...(opts.subRole ? { subRole: opts.subRole } : {}),
        ts,
      },
    };
  }

  // 8. Successful skill load only (always display friendly human name, never raw sk-builtin-... ID)
  if (tl === 'skill' && !failed) {
    const rawSk = String(input.name || input.skill || '').trim();
    const friendlySk = rawSk
      ? (opts.resolveSkillName ? opts.resolveSkillName(rawSk) : rawSk.replace(/^sk-builtin-research-brief$/i, en ? 'Deep Research Brief' : '深度调研简报').replace(/^sk-builtin-/i, ''))
      : '';
    return {
      milestone: {
        id: opts.id,
        phase: 'plan',
        label: friendlySk ? (en ? `Loaded skill: ${friendlySk}` : `启用技能：${friendlySk}`) : (en ? 'Loaded skill' : '启用专业技能'),
        detailText: en ? `Used skill "${friendlySk || 'assistant'}" to guide this task.` : `已加载技能「${friendlySk || '专业助手'}」辅助完成本次任务。`,
        status: 'done',
        ...(opts.subRole ? { subRole: opts.subRole } : {}),
        ts,
      },
    };
  }

  return { milestone: null };
}

function summarizeDomains(sources: TaskSourceItem[], lang: 'en' | 'zh-CN'): { top: string; all: string } {
  const counts = new Map<string, number>();
  for (const s of sources) {
    if (!s.domain) continue;
    counts.set(s.domain, (counts.get(s.domain) || 0) + 1);
  }
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([d]) => d);
  const topList = ranked.slice(0, 2);
  const sep = lang === 'en' ? ', ' : '、';
  const more = ranked.length > 2 ? (lang === 'en' ? ' etc.' : ' 等') : '';
  return {
    top: topList.length ? `${topList.join(sep)}${more}` : (lang === 'en' ? 'public web' : '公开网页'),
    all: ranked.slice(0, 6).join(sep) || (lang === 'en' ? 'public web' : '公开网页'),
  };
}

export function appendOrAggregateMilestone(
  list: TaskActivityMilestone[],
  next: TaskActivityMilestone,
  lang: 'en' | 'zh-CN',
): TaskActivityMilestone[] {
  const out = list.slice();
  const en = lang === 'en';

  // 1. Exact ID match -> always update in place (prevents duplicate tool_call / tool_result nodes)
  if (next.id) {
    const exactIdx = out.findIndex((m) => m.id === next.id);
    if (exactIdx >= 0) {
      const prev = out[exactIdx];
      const mergedIds = Array.from(new Set([...(prev.seenCallIds || (prev.id ? [prev.id] : [])), ...(next.seenCallIds || [next.id])]));
      const mergedSources = Array.isArray(prev.sources) ? prev.sources.slice() : [];
      for (const s of next.sources || []) {
        if (!s?.url) continue;
        const hit = mergedSources.find((x) => x.url === s.url);
        if (hit) {
          if (s.ok) hit.ok = true;
          if (s.title && (!hit.title || hit.title === hit.domain)) hit.title = s.title;
        } else if (mergedSources.length < 30) {
          mergedSources.push(s);
        }
      }
      if (prev.phase === 'research' && next.phase === 'research' && Number(prev.count || 1) > 1) {
        const count = Math.max(mergedIds.length, mergedSources.length, Number(prev.count || 1));
        const { top, all } = summarizeDomains(mergedSources, lang);
        const anyOk = mergedSources.some((s) => s.ok) || next.status === 'done' || prev.status === 'done';
        out[exactIdx] = {
          ...prev,
          sources: mergedSources,
          seenCallIds: mergedIds,
          count,
          status: next.status === 'running' ? 'running' : (anyOk ? 'done' : 'error'),
          label: en ? `Reviewed ${count} public sources (${top})` : `查阅 ${count} 篇公开资料（${top}）`,
          detailText: anyOk
            ? (en ? `Reviewed and cross-checked ${count} public sources from ${all}.` : `已检索并交叉核对来自 ${all} 的 ${count} 篇公开资料。`)
            : (en ? `Tried ${count} public sources, but access was restricted.` : `尝试访问 ${count} 篇公开来源，均受到访问限制。`),
          ts: next.ts,
        };
      } else {
        out[exactIdx] = {
          ...prev,
          ...next,
          sources: mergedSources.length ? mergedSources : next.sources,
          seenCallIds: mergedIds,
          count: prev.phase === 'research' ? Math.max(1, mergedIds.length) : next.count,
        };
      }
      return out;
    }
  }

  // 2. Fallback: research milestones that were already aggregated under another callId
  if (next.phase === 'research' && next.id) {
    const aggIdx = out.findIndex(
      (m) => m.phase === 'research' && (m.subRole || '') === (next.subRole || '') && Array.isArray(m.seenCallIds) && m.seenCallIds.includes(next.id),
    );
    if (aggIdx >= 0) {
      const prev = out[aggIdx];
      const mergedSources = Array.isArray(prev.sources) ? prev.sources.slice() : [];
      for (const s of next.sources || []) {
        if (!s?.url) continue;
        const hit = mergedSources.find((x) => x.url === s.url);
        if (hit) {
          if (s.ok) hit.ok = true;
          if (s.title && (!hit.title || hit.title === hit.domain)) hit.title = s.title;
        } else if (mergedSources.length < 30) {
          mergedSources.push(s);
        }
      }
      const totalCount = Math.max(prev.seenCallIds?.length || 1, mergedSources.length, 1);
      const { top, all } = summarizeDomains(mergedSources, lang);
      const anyOk = mergedSources.some((s) => s.ok) || next.status === 'done' || prev.status === 'done';
      out[aggIdx] = {
        ...prev,
        sources: mergedSources,
        count: totalCount,
        status: next.status === 'running' ? 'running' : (anyOk ? 'done' : 'error'),
        label: totalCount <= 1 ? next.label : (en ? `Reviewed ${totalCount} public sources (${top})` : `查阅 ${totalCount} 篇公开资料（${top}）`),
        detailText: totalCount <= 1
          ? next.detailText
          : (anyOk
              ? (en ? `Reviewed and cross-checked ${totalCount} public sources from ${all}.` : `已检索并交叉核对来自 ${all} 的 ${totalCount} 篇公开资料。`)
              : (en ? `Tried ${totalCount} public sources, but access was restricted.` : `尝试访问 ${totalCount} 篇公开来源，均受到访问限制。`)),
        ts: next.ts,
      };
      return out;
    }
  }

  // 3. Deduplicate identical skill loads in the same task/subRole
  if (next.phase === 'plan') {
    const dupSkillIdx = out.findIndex(
      (m) => m.phase === 'plan' && (m.subRole || '') === (next.subRole || '') && m.label === next.label,
    );
    if (dupSkillIdx >= 0) {
      out[dupSkillIdx] = { ...out[dupSkillIdx], ...next };
      return out;
    }
  }

  const last = out.length > 0 ? out[out.length - 1] : null;

  // 4. Merge consecutive research milestones under the same subRole (or main task)
  if (
    last &&
    last.phase === 'research' &&
    next.phase === 'research' &&
    (last.subRole || '') === (next.subRole || '')
  ) {
    const mergedSources: TaskSourceItem[] = Array.isArray(last.sources) ? last.sources.slice() : [];
    const seenUrls = new Set(mergedSources.map((s) => s.url));
    for (const s of next.sources || []) {
      if (!s?.url) continue;
      if (seenUrls.has(s.url)) {
        const hit = mergedSources.find((x) => x.url === s.url);
        if (hit) {
          if (s.ok) hit.ok = true;
          if (s.title && (!hit.title || hit.title === hit.domain)) hit.title = s.title;
        }
      } else if (mergedSources.length < 30) {
        seenUrls.add(s.url);
        mergedSources.push(s);
      }
    }
    const prevIds = Array.isArray(last.seenCallIds) ? last.seenCallIds : (last.id ? [last.id] : []);
    const nextIds = Array.isArray(next.seenCallIds) ? next.seenCallIds : (next.id ? [next.id] : []);
    const mergedIds = Array.from(new Set([...prevIds, ...nextIds]));
    const totalCount = Math.max(mergedIds.length, mergedSources.length, 1);
    const { top, all } = summarizeDomains(mergedSources, lang);
    const anyOk = mergedSources.some((s) => s.ok) || next.status === 'done' || last.status === 'done';
    const nextStatus: TaskActivityMilestone['status'] = next.status === 'running'
      ? 'running'
      : (anyOk ? 'done' : 'error');

    out[out.length - 1] = {
      ...last,
      count: totalCount,
      seenCallIds: mergedIds,
      sources: mergedSources,
      status: nextStatus,
      label: totalCount <= 1
        ? next.label
        : (en ? `Reviewed ${totalCount} public sources (${top})` : `查阅 ${totalCount} 篇公开资料（${top}）`),
      detailText: totalCount <= 1
        ? next.detailText
        : (anyOk
            ? (en ? `Reviewed and cross-checked ${totalCount} public sources from ${all}.` : `已检索并交叉核对来自 ${all} 的 ${totalCount} 篇公开资料。`)
            : (en ? `Tried ${totalCount} public sources, but access was restricted.` : `尝试访问 ${totalCount} 篇公开来源，均受到访问限制。`)),
      ts: next.ts,
    };
    return out;
  }

  // 5. Document-writing consecutive merge state machine:
  //    - Create blank + write OR write -> think -> write same doc => MERGE into 1 node!
  //    - Write -> research/browser/script/consult/collab -> write same doc => NEW "修订文档" node!
  if (
    last &&
    last.phase === 'write' &&
    next.phase === 'write' &&
    (last.subRole || '') === (next.subRole || '') &&
    last.docKey &&
    next.docKey &&
    last.docKey === next.docKey
  ) {
    const prevIds = Array.isArray(last.seenCallIds) ? last.seenCallIds : (last.id ? [last.id] : []);
    const nextIds = Array.isArray(next.seenCallIds) ? next.seenCallIds : (next.id ? [next.id] : []);
    const mergedIds = Array.from(new Set([...prevIds, ...nextIds]));
    out[out.length - 1] = {
      ...last,
      label: last.label,
      detailText: next.detailText || last.detailText,
      status: next.status,
      seenCallIds: mergedIds,
      ts: next.ts,
    };
    return out;
  }

  // 6. Fallback: non-running result matching a lingering running node with same phase/subRole/docKey or label
  if (next.status !== 'running') {
    for (let i = out.length - 1; i >= 0; i--) {
      const m = out[i];
      if (m.status !== 'running') continue;
      if (m.phase !== next.phase || (m.subRole || '') !== (next.subRole || '')) continue;
      const sameDoc = Boolean(m.docKey && next.docKey && m.docKey === next.docKey);
      if (sameDoc || m.label === next.label) {
        out[i] = { ...m, ...next };
        return out;
      }
    }
  }

  // 7. If writing a doc that was written earlier with a substantive step in between, label it clearly as a revision
  if (next.phase === 'write' && next.docKey) {
    const wroteBefore = out.some((m) => m.phase === 'write' && m.docKey === next.docKey && (m.subRole || '') === (next.subRole || ''));
    if (wroteBefore) {
      const titlePart = next.label.replace(/^(?:编写|创建|更新|修订)文档[：:]\s*|^(?:Drafted|Created|Updated|Revised)\s+document:\s*/i, '').trim();
      out.push({
        ...next,
        label: en ? `Revised document: ${titlePart}` : `修订文档：${titlePart}`,
      });
      return out;
    }
  }

  out.push(next);
  return out;
}

export function stripProcessNarration(rawMarkdown: string, lang: 'en' | 'zh-CN'): string {
  const s = String(rawMarkdown || '').trim();
  if (!s) return '';
  if (lang === 'en') {
    return s.replace(/^(?:(?:I'll|I will|Let me|I am going to|I'm going to)\s+[^.\n]{0,140}\.\s*)+/i, '').trim() || s;
  }
  const lines = s.split(/\r?\n/);
  const filtered: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const ln = lines[i].trim();
    if (
      i < 4 &&
      /^(?:我先|我将先|我来|让我先|技能不可用|文档站点返回的是|已确认口径|等待子代理|结果返回后我|好的，我来|收到，我先)/.test(ln) &&
      ln.length < 140
    ) {
      continue;
    }
    filtered.push(lines[i]);
  }
  return filtered.join('\n').trim() || s;
}

export function cleanCustomerSummary(rawText: string, lang: 'en' | 'zh-CN', maxLen = 110): string {
  const cleaned = stripProcessNarration(rawText, lang)
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^#{1,6}\s+/gm, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    .replace(/__(.*?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/^\s*[-*+|:]+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen)}…` : cleaned;
}

export function refineTaskTitle(
  rawPrompt: string,
  customTitle: string | undefined,
  category: TaskActivityRecord['category'],
  lang: 'en' | 'zh-CN',
): string {
  if (customTitle && customTitle.trim().length >= 3) {
    return customTitle.trim().slice(0, 28);
  }
  let s = String(rawPrompt || '')
    .replace(/^\s*\[User Explicitly Referenced Tools\/Docs[^\]]*\]\s*(?:\n?\s*-\s+[^\n]*)*\s*/i, '')
    .replace(/\n*\s*\[User Attached Files \(temp space\)\][\s\S]*$/i, '')
    .replace(/^\s*\[(?:后台子代理完成回报|后台子代理中途请示|Background Subagent Update|Subagent Mid-Task Consultation)\]\s*/i, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (lang === 'zh-CN') {
    s = s
      .replace(/^(?:请帮我|麻烦帮我|帮我|麻烦|请问|我想让你|你可以帮我)\s*/, '')
      .replace(/^(?:同时做(?:两|2|几|多)件事[：:]\s*(?:1[.、]\s*)?)/, '')
      .replace(/^(?:记住我(?:平时|以后)?(?:偏好)?)/, '记录偏好：')
      .replace(/^(?:查一下|帮我查|搜索一下|调研一下|研究一下)\s*/, '调研 ')
      .replace(/[。？?！!]+$/, '')
      .trim();
  } else {
    s = s
      .replace(/^(?:please\s+|can you\s+|could you\s+|help me\s+)/i, '')
      .replace(/[.?!]+$/, '')
      .trim();
  }
  if (!s) {
    const fallback: Record<string, string> = lang === 'en'
      ? { research: 'Web research', doc: 'Create document', memory: 'Update memory', browser: 'Browse webpage', script: 'Run script', collab: 'Collaborate on task', mcp: 'Connector action', done: 'Task' }
      : { research: '联网调研', doc: '整理文档', memory: '更新长期记忆', browser: '浏览网页', script: '运行脚本', collab: '协作任务', mcp: '调用连接器', done: '完成任务' };
    return fallback[category] || fallback.done;
  }
  // Cut cleanly at punctuation before exceeding 22 chars
  if (s.length > 22) {
    const cutMatch = s.slice(0, 22).match(/^(.{8,20})[，,；;、。：:]/);
    if (cutMatch) return cutMatch[1].trim();
    return `${s.slice(0, 21).trim()}…`;
  }
  return s;
}

export function deriveActivityCategory(
  milestones: TaskActivityMilestone[],
  subtasks: TaskSubtaskSummary[],
  deliverables: TaskDeliverable[],
): TaskActivityRecord['category'] {
  if (deliverables.some((d) => d.kind === 'doc')) return 'doc';
  if (deliverables.some((d) => d.kind === 'memory') || milestones.some((m) => m.phase === 'memory')) return 'memory';
  if (milestones.some((m) => m.phase === 'browser')) return 'browser';
  if (milestones.some((m) => m.phase === 'script')) return 'script';
  if (subtasks.length > 0) return 'collab';
  if (milestones.some((m) => m.phase === 'research')) return 'research';
  if (milestones.some((m) => m.phase === 'mcp')) return 'mcp';
  return 'done';
}

export function buildLiveProgressSummary(
  subtasks: TaskSubtaskSummary[],
  milestones: TaskActivityMilestone[],
  lang: 'en' | 'zh-CN',
): string {
  const en = lang === 'en';
  if (subtasks.length > 0) {
    const running = subtasks.filter((s) => s.status === 'running' || s.status === 'waiting_approval' || s.status === 'consulting');
    const doneCount = subtasks.filter((s) => s.status === 'done').length;
    if (running.length > 0) {
      const waitApr = running.find((s) => s.status === 'waiting_approval');
      if (waitApr) return waitApr.progressLabel;
      const consulting = running.find((s) => s.status === 'consulting');
      if (consulting) return consulting.progressLabel;
      if (doneCount > 0) {
        return en
          ? `Done ${doneCount}/${subtasks.length} · ${running[0].role}: ${running[0].progressLabel}`
          : `已完成 ${doneCount}/${subtasks.length} · 正在推进「${running[0].role}」`;
      }
      const roles = running.map((s) => s.role).join(' / ');
      return en ? `Working in parallel: ${roles}` : `正在并行协作：${roles}`;
    }
    return en ? `All ${subtasks.length} subtasks complete, synthesizing…` : `已完成 ${subtasks.length} 项协作，正在汇总…`;
  }
  const latest = milestones.length > 0 ? milestones[milestones.length - 1] : null;
  if (latest) return latest.label;
  return en ? 'Working on your request…' : '正在处理中…';
}
