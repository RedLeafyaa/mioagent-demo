import crypto from 'node:crypto';
import path from 'node:path';
import type { SqliteKvStore } from '../storage.ts';
import type { ControlWsHub } from '../ws-hub.ts';
import type { RequestCtx } from '../auth.ts';

export const BUILTIN_SKILLS = [
  { id: 'sk-builtin-research-brief', name: '深度调研简报', nameEn: 'Deep Research Brief', description: '结构化多源检索并输出带来源引用的调研简报', descriptionEn: 'Structured multi-source research brief with inline citations and actionable takeaways.', sourceUrl: '', builtin: true, content: '按背景、核心发现、数据对比、行动建议四段输出，每项关键结论附来源。' },
  { id: 'sk-builtin-travel-planner', name: '行程与订位攻略', nameEn: 'Travel & Dining Itinerary', description: '按地理动线与开放时间编排可执行行程与餐厅订位清单', descriptionEn: 'Plan day-by-day routes, opening hours, and restaurant booking checklists.', sourceUrl: '', builtin: true, content: '按区域聚合景点与餐饮，核实营业时间与交通耗时。' },
  { id: 'sk-builtin-daily-digest', name: '每日资讯汇总', nameEn: 'Daily News Digest', description: '快速整理多渠道要闻与待办事项', descriptionEn: 'Distill multi-channel news updates and priority follow-ups into a crisp brief.', sourceUrl: '', builtin: true, content: '按优先级提炼核心变化与需跟进事项。' },
  { id: 'sk-builtin-writing-polish', name: '公文与邮件润色', nameEn: 'Email & Document Polish', description: '按受众与场景润色邮件、公告或正式文档', descriptionEn: 'Polish emails, announcements, and formal documents for tone and clarity.', sourceUrl: '', builtin: true, content: '保持简洁、专业、直入主题。' },
];

export function normalizeGithubRawUrl(rawUrl: string): string {
  const u = String(rawUrl || '').trim().replace(/\/+$/, '');
  const mb = u.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/blob\/([^/]+)\/(.*)$/i);
  if (mb) return `https://raw.githubusercontent.com/${mb[1]}/${mb[2]}/${mb[3]}/${mb[4]}`;
  const mt = u.match(/^https:\/\/github\.com\/([^/]+)\/([^/]+)\/tree\/([^/]+)\/(.*)$/i);
  if (mt) {
    let sub = mt[4].replace(/\/+$/, '');
    if (!sub.toLowerCase().endsWith('.md')) sub = `${sub}/SKILL.md`;
    return `https://raw.githubusercontent.com/${mt[1]}/${mt[2]}/${mt[3]}/${sub}`;
  }
  return u;
}

export function parseSkillMarkdown(rawText: string, fallbackName = 'remote-skill'): { name: string; description: string; content: string } {
  const txt = String(rawText || '').replace(/\r\n/g, '\n').trim();
  let name = '';
  let description = '';
  let body = txt;
  if (txt.startsWith('---\n')) {
    const end = txt.indexOf('\n---', 4);
    if (end > 0) {
      const fm = txt.slice(4, end);
      body = txt.slice(end + 4).replace(/^\n+/, '');
      for (const line of fm.split('\n')) {
        const idx = line.indexOf(':');
        if (idx <= 0) continue;
        const k = line.slice(0, idx).trim().toLowerCase();
        const v = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '');
        if (k === 'name' && v) name = v;
        if (k === 'description' && v) description = v;
      }
    }
  }
  if (!name) {
    const h1 = body.match(/^#\s+(.+)$/m);
    name = h1 ? h1[1].trim() : fallbackName;
  }
  if (!description) {
    const firstPara = body.split('\n').map((l) => l.trim()).find((l) => l && !l.startsWith('#'));
    description = (firstPara || '').slice(0, 240);
  }
  return { name: name.slice(0, 80), description: description.slice(0, 300), content: body.slice(0, 40000) };
}

export async function fetchRemoteSkill(rawUrl: string): Promise<Record<string, any>> {
  const url = normalizeGithubRawUrl(rawUrl);
  let parsed: URL;
  try { parsed = new URL(url); } catch { return { ok: false, error: 'INVALID_URL', message: 'Invalid skill URL' }; }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return { ok: false, error: 'INVALID_URL', message: 'Only http/https allowed' };
  const host = parsed.hostname.toLowerCase();
  if (['localhost', '127.0.0.1', '0.0.0.0', '::1'].includes(host) || host.startsWith('10.') || host.startsWith('192.168.') || host.startsWith('169.254.')) {
    return { ok: false, error: 'INVALID_URL', message: 'Private host blocked' };
  }
  const fallbackName = path.basename(parsed.pathname, path.extname(parsed.pathname)) || 'remote-skill';
  const tryFetch = async (u: string, headers: Record<string, string>) => {
    const ctrl = new AbortController();
    const t = setTimeout(() => ctrl.abort(), 10000);
    try {
      const r = await fetch(u, { headers, signal: ctrl.signal });
      if (!r.ok) return { ok: false, status: r.status, text: '' };
      return { ok: true, status: r.status, text: (await r.text()).slice(0, 262144) };
    } finally { clearTimeout(t); }
  };

  let fetched: { ok: boolean; status: number; text: string } | null = null;
  try {
    fetched = await tryFetch(url, { 'user-agent': 'MioAgentSkillFetcher/2.0' });
  } catch { fetched = null; }

  if (!fetched || !fetched.ok || !fetched.text.trim()) {
    const mg = url.match(/^https:\/\/raw\.githubusercontent\.com\/([^/]+)\/([^/]+)\/([^/]+)\/(.*)$/i);
    if (mg) {
      const apiUrl = `https://api.github.com/repos/${mg[1]}/${mg[2]}/contents/${mg[4]}?ref=${mg[3]}`;
      try {
        fetched = await tryFetch(apiUrl, { 'user-agent': 'MioAgentSkillFetcher/2.0', accept: 'application/vnd.github.raw+json' });
      } catch { fetched = null; }
    }
  }
  if (!fetched || !fetched.ok || !fetched.text.trim()) {
    return { ok: false, error: 'FETCH_FAILED', message: `无法拉取远程技能 (${fetched?.status || 'network'})` };
  }
  const meta = parseSkillMarkdown(fetched.text, fallbackName);
  const hash = crypto.createHash('sha256').update(meta.content).digest('hex').slice(0, 16);
  return { ok: true, url, name: meta.name, description: meta.description, content: meta.content, contentHash: hash };
}

export class WorkspacePlugin {
  private readonly storage: SqliteKvStore;
  private readonly wsHub: ControlWsHub;
  constructor(storage: SqliteKvStore, wsHub: ControlWsHub) {
    this.storage = storage;
    this.wsHub = wsHub;
  }

  private loadSkillsCatalog(): any[] {
    const saved = this.storage.get<any[]>('shared_skills', 'catalog', []);
    const byId = new Map<string, any>();
    for (const b of BUILTIN_SKILLS) byId.set(b.id, { ...b });
    for (const s of Array.isArray(saved) ? saved : []) if (s?.id) byId.set(s.id, s);
    return [...byId.values()];
  }

  private saveCustomSkills(catalog: any[]): void {
    this.storage.set('shared_skills', 'catalog', catalog.filter((s) => !s.builtin));
  }

  listSkills(ctx: RequestCtx) {
    const catalog = this.loadSkillsCatalog();
    const prefs = this.storage.get<any>('user_skill_prefs', ctx.ownerKey, { enabled: BUILTIN_SKILLS.map((x) => x.id) });
    const enabledSet = new Set(Array.isArray(prefs?.enabled) ? prefs.enabled : []);
    return {
      ok: true,
      shared: true,
      skills: catalog.map((s) => {
        const isEn = enabledSet.has(s.id);
        const cnt = isEn ? Math.max(1, Number(s.activeUsers || s.activeUserCount || 0)) : 0;
        const useEn = ctx.lang === 'en';
        return {
          ...s,
          name: (useEn && s.nameEn) ? s.nameEn : s.name,
          description: (useEn && s.descriptionEn) ? s.descriptionEn : s.description,
          enabled: isEn,
          activeUsers: cnt,
          activeUserCount: cnt,
        };
      }),
    };
  }

  async previewSkillUrl(rawUrl: string) {
    if (!rawUrl) return { status: 400, body: { ok: false, error: 'URL_REQUIRED', message: '请输入技能链接' } };
    const res = await fetchRemoteSkill(rawUrl);
    if (!res.ok) return { status: 400, body: res };
    return { status: 200, body: { ok: true, preview: { name: res.name, description: res.description, url: res.url, contentHash: res.contentHash, contentLength: String(res.content || "").length, contentPreview: String(res.content || "").slice(0, 3500) } } };
  }

  getSkillVersion(ownerKey: string): number {
    const meta = this.storage.get<{ version?: number } | null>('skill_ver', ownerKey, null);
    return Number(meta?.version || 1);
  }

  private bumpSkillVersion(ownerKey: string, note: string): number {
    const meta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'skill_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const nextVer = Number(meta?.version || 1) + 1;
    const notes = [...(Array.isArray(meta?.notes) ? meta!.notes! : []), { ver: nextVer, text: note }].slice(-20);
    this.storage.set('skill_ver', ownerKey, { version: nextVer, notes, updatedAt: Date.now() });
    return nextVer;
  }

  getSkillDeltaNote(ownerKey: string, sinceVer: number): { version: number; note: string } {
    const meta = this.storage.get<{ version?: number; notes?: Array<{ ver: number; text: string }> } | null>(
      'skill_ver',
      ownerKey,
      { version: 1, notes: [] },
    );
    const curVer = Number(meta?.version || 1);
    if (curVer <= sinceVer) return { version: curVer, note: '' };
    const notes = (meta?.notes || []).filter((n) => n.ver > sinceVer).map((n) => n.text).slice(-4);
    return { version: curVer, note: notes.join('；') || '技能列表已更新' };
  }

  async addSkill(ctx: RequestCtx, body: Record<string, any>) {
    const catalog = this.loadSkillsCatalog();
    let sourceUrl = normalizeGithubRawUrl(String(body.sourceUrl || body.url || '').trim());
    let name = String(body.name || '').trim().slice(0, 80);
    let description = String(body.description || '').trim().slice(0, 300);
    let content = String(body.content || body.prompt || '').trim().slice(0, 40000);
    if (sourceUrl && !content) {
      const f = await fetchRemoteSkill(sourceUrl);
      if (!f.ok) return { status: 400, body: f };
      sourceUrl = f.url; name = name || f.name; description = description || f.description; content = f.content;
    }
    if (!name) return { status: 400, body: { ok: false, error: 'NAME_REQUIRED', message: '请输入技能名称' } };
    let item = sourceUrl ? catalog.find((x) => x.sourceUrl === sourceUrl) : null;
    const now = Date.now();
    if (item) {
      item.name = name; item.description = description || item.description; if (content) item.content = content; item.updatedAt = now;
    } else {
      item = { id: `sk-${crypto.randomBytes(5).toString('hex')}`, name, description, content, sourceUrl, builtin: false, createdAt: now, updatedAt: now };
      catalog.push(item);
    }
    this.saveCustomSkills(catalog);
    const prefs = this.storage.get<any>('user_skill_prefs', ctx.ownerKey, { enabled: BUILTIN_SKILLS.map((x) => x.id) });
    const enabled = new Set(Array.isArray(prefs?.enabled) ? prefs.enabled : []);
    enabled.add(item.id);
    this.storage.set('user_skill_prefs', ctx.ownerKey, { enabled: [...enabled] });
    this.bumpSkillVersion(ctx.ownerKey, `已新增技能：${name} (${item.id})`);
    return { status: 201, body: { ok: true, skill: { ...item, enabled: true } } };
  }

  toggleSkill(ctx: RequestCtx, skillId: string, enabledFlag: boolean) {
    const prefs = this.storage.get<any>('user_skill_prefs', ctx.ownerKey, { enabled: BUILTIN_SKILLS.map((x) => x.id) });
    const set = new Set(Array.isArray(prefs?.enabled) ? prefs.enabled : []);
    if (enabledFlag) set.add(skillId); else set.delete(skillId);
    this.storage.set('user_skill_prefs', ctx.ownerKey, { enabled: [...set] });
    const target = this.loadSkillsCatalog().find((s) => s.id === skillId);
    this.bumpSkillVersion(ctx.ownerKey, `${enabledFlag ? '已启用' : '已停用'}技能：${target?.name || skillId} (${skillId})`);
    return { ok: true, skillId, enabled: enabledFlag };
  }

  deleteSkill(ctx: RequestCtx, skillId: string) {
    const catalog = this.loadSkillsCatalog();
    const target = catalog.find((s) => s.id === skillId);
    if (!target) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    if (target.builtin) return { status: 403, body: { ok: false, error: 'BUILTIN_READONLY' } };
    this.saveCustomSkills(catalog.filter((s) => s.id !== skillId));
    this.bumpSkillVersion(ctx.ownerKey, `已删除技能：${target.name || skillId} (${skillId})`);
    return { status: 200, body: { ok: true, deleted: true, skillId } };
  }

  updateSkill(ctx: RequestCtx, skillId: string, body: Record<string, any>) {
    const catalog = this.loadSkillsCatalog();
    const target = catalog.find((s) => s.id === skillId);
    if (!target) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    if (target.builtin) return { status: 403, body: { ok: false, error: 'BUILTIN_READONLY' } };
    if (body.name !== undefined) target.name = String(body.name).trim().slice(0, 80) || target.name;
    if (body.description !== undefined) target.description = String(body.description).trim().slice(0, 300);
    if (body.content !== undefined || body.prompt !== undefined) target.content = String(body.content ?? body.prompt ?? '').trim().slice(0, 40000);
    if (body.sourceUrl !== undefined || body.url !== undefined) target.sourceUrl = normalizeGithubRawUrl(String(body.sourceUrl ?? body.url ?? '').trim());
    target.updatedAt = Date.now();
    this.saveCustomSkills(catalog);
    this.bumpSkillVersion(ctx.ownerKey, `已更新技能：${target.name || skillId} (${skillId})`);
    return { status: 200, body: { ok: true, skill: target } };
  }

  async checkSkillUpdate(ctx: RequestCtx, skillId: string, apply = false) {
    const catalog = this.loadSkillsCatalog();
    const target = catalog.find((s) => s.id === skillId);
    if (!target) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    if (!target.sourceUrl) {
      return { status: 200, body: { ok: true, skillId, hasUpdate: false, updated: false, message: '无远程来源链接' } };
    }
    const res = await fetchRemoteSkill(target.sourceUrl);
    if (!res.ok) return { status: 400, body: res };
    const curHash = crypto.createHash('sha256').update(String(target.content || '')).digest('hex').slice(0, 16);
    const hasUpdate = Boolean(res.contentHash && res.contentHash !== curHash);
    if (apply && hasUpdate && !target.builtin) {
      target.content = res.content;
      if (res.description) target.description = res.description;
      target.updatedAt = Date.now();
      this.saveCustomSkills(catalog);
      this.bumpSkillVersion(ctx.ownerKey, `已更新技能：${target.name || skillId} (${skillId})`);
    }
    return { status: 200, body: { ok: true, skillId, hasUpdate, updated: Boolean(apply && hasUpdate && !target.builtin), skill: target } };
  }

  async checkAllSkillUpdates(ctx: RequestCtx) {
    const customWithUrl = this.loadSkillsCatalog().filter((s) => !s.builtin && s.sourceUrl);
    const updates: any[] = [];
    for (const s of customWithUrl) {
      const r = await this.checkSkillUpdate(ctx, s.id, false);
      if (r.status === 200 && r.body?.ok) {
        updates.push({ id: s.id, name: s.name, hasUpdate: Boolean(r.body.hasUpdate) });
      }
    }
    return { ok: true, checked: customWithUrl.length, updates };
  }

  listDocs(ctx: RequestCtx, opts?: { conversationId?: string; scope?: string }) {
    const all = this.storage.get<any[]>('docs', ctx.ownerKey, []);
    const scope = String(opts?.scope || 'all').toLowerCase();
    const convId = String(opts?.conversationId || '').trim();
    if (scope === 'current' && convId) {
      const filtered = all.filter((d) => String(d?.conversationId || '') === convId);
      return { ok: true, docs: filtered, totalCount: all.length };
    }
    return { ok: true, docs: all, totalCount: all.length };
  }
  createDoc(ctx: RequestCtx, body: Record<string, any>) {
    const docs = this.storage.get<any[]>('docs', ctx.ownerKey, []);
    const now = Date.now();
    const doc: Record<string, any> = {
      id: `doc-${crypto.randomBytes(5).toString('hex')}`,
      title: String(body.title || 'untitled.md').slice(0, 160),
      content: String(body.content || ''),
      conversationId: String(body.conversationId || ctx.conversationId || '').trim(),
      tempPath: body.tempPath ? String(body.tempPath) : '',
      vaultPath: body.vaultPath ? String(body.vaultPath) : '',
      promotedToVault: Boolean(body.promotedToVault),
      updatedAt: now,
      createdAt: now,
    };
    docs.unshift(doc);
    this.storage.set('docs', ctx.ownerKey, docs.slice(0, 200));
    return { ok: true, doc };
  }
  getDoc(ctx: RequestCtx, id: string) {
    const doc = this.storage.get<any[]>('docs', ctx.ownerKey, []).find((d) => d.id === id || d.title === id);
    return doc ? { status: 200, body: { ok: true, doc } } : { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
  }
  updateDoc(ctx: RequestCtx, id: string, body: Record<string, any>) {
    const docs = this.storage.get<any[]>('docs', ctx.ownerKey, []);
    const doc = docs.find((d) => d.id === id || d.title === id);
    if (!doc) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    if (body.title !== undefined) doc.title = String(body.title).slice(0, 160);
    if (body.content !== undefined) doc.content = String(body.content);
    if (body.conversationId !== undefined && !doc.conversationId) doc.conversationId = String(body.conversationId);
    if (body.tempPath !== undefined) doc.tempPath = String(body.tempPath);
    if (body.vaultPath !== undefined) doc.vaultPath = String(body.vaultPath);
    if (body.promotedToVault !== undefined) doc.promotedToVault = Boolean(body.promotedToVault);
    doc.updatedAt = Date.now();
    this.storage.set('docs', ctx.ownerKey, docs);
    return { status: 200, body: { ok: true, doc } };
  }
  deleteDoc(ctx: RequestCtx, id: string) {
    const docs = this.storage.get<any[]>('docs', ctx.ownerKey, []);
    const next = docs.filter((d) => d.id !== id && d.title !== id);
    this.storage.set('docs', ctx.ownerKey, next);
    return { ok: true, deleted: next.length !== docs.length };
  }

  getPreferences(ctx: RequestCtx) {
    const cur = { ...(this.storage.get<any>('preferences', ctx.ownerKey, {}) || {}) };
    cur.browserIsolationMode = cur.browserIsolationMode === 'isolated' ? 'isolated' : 'shared';
    cur.browserContainerLimit = 3;
    return { ok: true, preferences: cur };
  }
  setPreferences(ctx: RequestCtx, body: Record<string, any>) {
    const cur = { ...(this.storage.get<any>('preferences', ctx.ownerKey, {}) || {}) };
    if (['zh-CN', 'zh-TW', 'en'].includes(body.lang)) cur.lang = body.lang;
    if (['light', 'dark'].includes(body.theme)) cur.theme = body.theme;
    if (typeof body.timezone === 'string' && body.timezone.trim()) cur.timezone = body.timezone.trim().slice(0, 64);
    if (body.browserIsolationMode === 'shared' || body.browserIsolationMode === 'isolated') {
      cur.browserIsolationMode = body.browserIsolationMode;
    }
    cur.browserContainerLimit = 3;
    cur.updatedAt = Date.now();
    this.storage.set('preferences', ctx.ownerKey, cur);
    this.wsHub.broadcastOwner(ctx.ownerKey, { type: 'preferences.updated', preferences: cur });
    return { ok: true, preferences: cur };
  }

  listScheduled(ctx: RequestCtx) {
    const jobs = this.storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []);
    return { ok: true, jobs, schedules: jobs, tasks: jobs, items: jobs };
  }
  createScheduled(ctx: RequestCtx, body: Record<string, any>) {
    const jobs = this.storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []);
    const label = String(body.title || body.name || 'Scheduled Task').trim().slice(0, 120);
    const id = `job-${crypto.randomBytes(4).toString('hex')}`;
    const targetMode = String(body.targetMode || body.sessionMode || 'dedicated').slice(0, 32);
    const job = {
      id,
      name: label,
      title: label,
      cron: String(body.cron || body.schedule || '0 9 * * *'),
      prompt: String(body.prompt || body.description || label).slice(0, 500),
      enabled: body.enabled !== false,
      targetMode,
      frequency: String(body.frequency || 'daily').slice(0, 24),
      weekday: body.weekday !== undefined ? String(body.weekday).slice(0, 8) : '',
      runDate: body.runDate !== undefined ? String(body.runDate).slice(0, 24) : '',
      runTime: body.runTime !== undefined ? String(body.runTime).slice(0, 16) : '',
      timezone: body.timezone !== undefined ? String(body.timezone).slice(0, 64) : '',
      conversationId: body.conversationId ? String(body.conversationId).slice(0, 120) : (targetMode === 'main' ? '' : `conv-sched-${id}`),
      runCount: 0,
      createdAt: Date.now(),
    };
    jobs.unshift(job);
    this.storage.set('scheduled_jobs', ctx.ownerKey, jobs.slice(0, 100));
    return { ok: true, job };
  }
  deleteScheduled(ctx: RequestCtx, id: string) {
    const jobs = this.storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []);
    const next = jobs.filter((j) => j.id !== id);
    this.storage.set('scheduled_jobs', ctx.ownerKey, next);
    return { ok: true, deleted: next.length !== jobs.length };
  }
  updateScheduled(ctx: RequestCtx, id: string, body: Record<string, any>) {
    const jobs = this.storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []);
    const job = jobs.find((j) => j.id === id);
    if (!job) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    if (body.title !== undefined || body.name !== undefined) {
      const label = String(body.title ?? body.name ?? job.title).trim().slice(0, 120);
      job.title = label;
      job.name = label;
    }
    if (body.cron !== undefined || body.schedule !== undefined) job.cron = String(body.cron ?? body.schedule ?? job.cron).slice(0, 80);
    if (body.prompt !== undefined || body.description !== undefined) job.prompt = String(body.prompt ?? body.description ?? job.prompt).slice(0, 500);
    if (typeof body.enabled === 'boolean') job.enabled = body.enabled;
    if (body.targetMode !== undefined) job.targetMode = String(body.targetMode).slice(0, 32);
    if (body.sessionMode !== undefined) job.sessionMode = String(body.sessionMode).slice(0, 32);
    if (body.frequency !== undefined) job.frequency = String(body.frequency).slice(0, 24);
    if (body.weekday !== undefined) job.weekday = String(body.weekday).slice(0, 8);
    if (body.runDate !== undefined) job.runDate = String(body.runDate).slice(0, 24);
    if (body.runTime !== undefined) job.runTime = String(body.runTime).slice(0, 16);
    if (body.conversationId !== undefined) job.conversationId = String(body.conversationId || '').slice(0, 120);
    if (body.timezone !== undefined) job.timezone = String(body.timezone || '').slice(0, 64);
    job.updatedAt = Date.now();
    this.storage.set('scheduled_jobs', ctx.ownerKey, jobs);
    return { status: 200, body: { ok: true, job } };
  }
  toggleScheduled(ctx: RequestCtx, id: string, enabled?: boolean) {
    const jobs = this.storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []);
    const job = jobs.find((j) => j.id === id);
    if (!job) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    job.enabled = typeof enabled === 'boolean' ? enabled : !job.enabled;
    job.updatedAt = Date.now();
    this.storage.set('scheduled_jobs', ctx.ownerKey, jobs);
    return { status: 200, body: { ok: true, job, enabled: job.enabled } };
  }
  runScheduled(ctx: RequestCtx, id: string) {
    const jobs = this.storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []);
    const job = jobs.find((j) => j.id === id);
    if (!job) return { status: 404, body: { ok: false, error: 'NOT_FOUND' } };
    job.lastRunAt = Date.now();
    job.runCount = Number(job.runCount || 0) + 1;
    if (job.targetMode !== 'main' && !job.conversationId) {
      job.conversationId = `conv-sched-${job.id}`;
    }
    this.storage.set('scheduled_jobs', ctx.ownerKey, jobs);
    return { status: 200, body: { ok: true, job, triggered: true } };
  }
  unbindScheduledConversation(ctx: RequestCtx, conversationId: string) {
    const jobs = this.storage.get<any[]>('scheduled_jobs', ctx.ownerKey, []);
    let unbound = 0;
    for (const j of jobs) {
      if (conversationId && j.conversationId === conversationId) {
        j.conversationId = '';
        j.updatedAt = Date.now();
        unbound += 1;
      }
    }
    if (unbound > 0) this.storage.set('scheduled_jobs', ctx.ownerKey, jobs);
    return { ok: true, unbound };
  }
}
