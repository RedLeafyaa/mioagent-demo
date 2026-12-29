#!/usr/bin/env node
/**
 * Pure-Node.js Unified Stdio MCP Server (zero Python dependencies).
 * Projected into real DeepSeek Harness (dsh) via Cordis --patch YAML (@deepseek-ai/dsh-mcp-client):
 *   --profile=platform   -> sys__platform
 *   --profile=workspace  -> sys__workspace
 *   --profile=browser    -> sys__browser
 *   --profile=curl       -> sys__curl
 */
import readline from 'node:readline';
import { probeStreamableHttpMcp } from '../../../apps/mio-node/src/plugins/connectors.ts';

const profileArg = process.argv.find((a) => a.startsWith('--profile=')) || '--profile=platform';
const PROFILE = profileArg.split('=')[1] || 'platform';
const GATEWAY_URL = (process.env.MIO_L2_LOOPBACK_URL || 'http://127.0.0.1:8790').replace(/\/+$/, '');
const LANG = String(process.env.MUSE_LANG || 'en').toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';

const ACTING_HEADERS: Record<string, string> = {
  'content-type': 'application/json',
  'accept-language': LANG,
  'x-tenant-id': process.env.MUSE_TENANT_ID || 'default',
  'x-user-id': process.env.MUSE_USER_ID || 'anon',
  'x-conversation-id': process.env.MUSE_CONVERSATION_ID || 'conv-default',
  'x-session-token': process.env.MUSE_SESSION_TOKEN || '',
  'x-internal-secret': process.env.MUSE_INTERNAL_SECRET || '',
};

const HELP_CATALOG: Record<string, any> = {
  preferences: {
    'preferences.get': { approval: false, params: {}, desc: 'Get lang (en|zh-CN), theme (light|dark), timezone.' },
    'preferences.set': { approval: false, params: { lang: 'en|zh-CN', theme: 'light|dark', timezone: 'string' }, desc: 'Update UI preferences live.' },
  },
  skills: {
    'skills.list': { approval: false, params: {}, desc: 'List installed and built-in skills.' },
    'skills.preview_url': { approval: false, params: { url: 'GitHub or raw SKILL.md URL' }, desc: 'Fetch & parse a remote SKILL.md URL to inspect before installing.' },
    'skills.toggle': { approval: false, params: { skillId: 'string', enabled: 'boolean' }, desc: 'Enable/disable a skill.' },
    'skills.install': { approval: true, params: { url: 'optional URL', name: 'optional', description: 'optional', content: 'optional' }, desc: 'Propose installing a Skill (mandatory Approval card).' },
    'skills.delete': { approval: true, params: { skillId: 'string', name: 'optional' }, desc: 'Propose deleting a Skill (mandatory Approval card).' },
  },
  connectors: {
    'connectors.list': { approval: false, params: {}, desc: 'List L2 system (read-only), L3 platform, and user MCP connectors.' },
    'connectors.probe': { approval: false, params: { connectorId: 'optional', url: 'optional Streamable HTTP MCP URL' }, desc: 'Probe an existing connector or test an unknown URL.' },
    'connectors.toggle': { approval: false, params: { connectorId: 'string', enabled: 'boolean' }, desc: 'Enable/disable a platform or user MCP connector.' },
    'connectors.add': { approval: true, params: { name: 'string', url: 'https://...', transport: 'streamable-http', token: 'optional' }, desc: 'Propose adding a Streamable HTTP MCP connector (mandatory Approval card).' },
    'connectors.delete': { approval: true, params: { connectorId: 'string', name: 'optional' }, desc: 'Propose deleting a user MCP connector (L2 system connectors are RL-03 read-only).' },
  },
  memory: {
    'memory.list': { approval: false, params: {}, desc: 'List long-term user memory items.' },
    'memory.add': { approval: false, params: { content: 'string', category: 'preference|fact|workflow|general' }, desc: 'Add a long-term memory item.' },
    'memory.delete': { approval: false, params: { id: 'string' }, desc: 'Delete a long-term memory item by id.' },
  },
  personas: {
    'personas.list': { approval: false, params: {}, desc: 'List available agent personas.' },
    'personas.select': { approval: false, params: { personaId: 'string' }, desc: 'Switch active agent persona.' },
  },
  goals: {
    'goals.list': { approval: false, params: {}, desc: 'List user goals.' },
    'goals.add': { approval: false, params: { title: 'string', note: 'optional string' }, desc: 'Create a new user goal.' },
  },
  scheduled: {
    'scheduled.list': { approval: false, params: {}, desc: 'List scheduled/recurring tasks.' },
    'scheduled.add': { approval: false, params: { title: 'string', cron: 'string', prompt: 'string' }, desc: 'Create a new scheduled task.' },
  },
  docs: { 'docs.list': { approval: false, params: {}, desc: 'List workspace documents.' } },
  models: { 'models.list': { approval: false, params: {}, desc: 'List available LLM models.' } },
  approvals: {
    'approvals.list': { approval: false, params: {}, desc: 'List approval scopes.' },
    'approvals.set_auto': { approval: true, params: { scope: 'string (sandbox/browser/script forbidden by RL-01)', autoApprove: 'boolean' }, desc: 'Propose updating auto-approval policy (mandatory Approval card).' },
  },
};

const ACTION_ALIASES: Record<string, string> = {
  get_preferences: 'preferences.get',
  set_preferences: 'preferences.set',
  update_preferences: 'preferences.set',
  list_skills: 'skills.list',
  preview_skill: 'skills.preview_url',
  install_skill: 'skills.install',
  toggle_skill: 'skills.toggle',
  delete_skill: 'skills.delete',
  list_connectors: 'connectors.list',
  probe_connector: 'connectors.probe',
  add_connector: 'connectors.add',
  toggle_connector: 'connectors.toggle',
  delete_connector: 'connectors.delete',
  list_memory: 'memory.list',
  add_memory: 'memory.add',
  delete_memory: 'memory.delete',
  list_personas: 'personas.list',
  select_persona: 'personas.select',
  set_persona: 'personas.select',
  list_goals: 'goals.list',
  add_goal: 'goals.add',
  create_goal: 'goals.add',
  list_scheduled: 'scheduled.list',
  add_scheduled: 'scheduled.add',
  create_scheduled: 'scheduled.add',
  list_docs: 'docs.list',
  list_models: 'models.list',
  list_approvals: 'approvals.list',
  set_auto_approve: 'approvals.set_auto',
};

const TOOLS_BY_PROFILE: Record<string, any[]> = {
  platform: [{
    name: 'platform_settings',
    description:
      'Unified gateway for MioAgent platform user settings: Preferences (preferences.get, preferences.set {lang:"en"|"zh-CN", theme:"light"|"dark", timezone}), ' +
      'Skills (skills.list, skills.preview_url {url}, skills.toggle {skillId, enabled}, skills.install {url, name, description}, skills.delete {skillId}), ' +
      'MCP Connectors (connectors.list, connectors.probe {url|connectorId}, connectors.toggle {connectorId, enabled}, connectors.add {url, name}, connectors.delete {connectorId}), ' +
      'Memory (memory.list, memory.add {content, category}, memory.delete {id}), Personas (personas.list, personas.select {personaId}), ' +
      'Goals (goals.list, goals.add {title, note}), Scheduled (scheduled.list, scheduled.add {title, cron, prompt}), ' +
      'Docs (docs.list), Models (models.list), Approvals (approvals.list, approvals.set_auto {scope, autoApprove}). ' +
      'High-impact writes create an Approvals card; L2 system connectors (RL-03) and sandbox auto-approve (RL-01) are permanently protected.',
    inputSchema: { type: 'object', properties: { action: { type: 'string' }, params: { type: 'object' } }, required: ['action'] },
  }],
  workspace: [
    { name: 'doc_list', description: 'List workspace documents.', inputSchema: { type: 'object', properties: {} } },
    { name: 'doc_read', description: 'Read a workspace document.', inputSchema: { type: 'object', properties: { docId: { type: 'string' }, title: { type: 'string' } } } },
    { name: 'doc_create', description: 'Create a Markdown workspace document.', inputSchema: { type: 'object', properties: { title: { type: 'string' }, content: { type: 'string' } }, required: ['title', 'content'] } },
    { name: 'doc_edit', description: 'Update a workspace document.', inputSchema: { type: 'object', properties: { docId: { type: 'string' }, content: { type: 'string' } }, required: ['docId', 'content'] } },
    { name: 'doc_delete', description: 'Delete a workspace document.', inputSchema: { type: 'object', properties: { docId: { type: 'string' } }, required: ['docId'] } },
    { name: 'memory_list', description: 'List long-term memory items.', inputSchema: { type: 'object', properties: {} } },
    { name: 'memory_search', description: 'Search long-term memory.', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
    { name: 'memory_add', description: 'Add a long-term memory item.', inputSchema: { type: 'object', properties: { content: { type: 'string' }, category: { type: 'string' } }, required: ['content'] } },
    { name: 'memory_propose', description: 'Propose adding/deleting long-term memory (requires user approval).', inputSchema: { type: 'object', properties: { action: { type: 'string' }, content: { type: 'string' }, itemId: { type: 'string' }, category: { type: 'string' } } } },
    { name: 'goal_list', description: 'List user goals.', inputSchema: { type: 'object', properties: {} } },
    { name: 'goal_create', description: 'Create a user goal.', inputSchema: { type: 'object', properties: { title: { type: 'string' }, note: { type: 'string' } }, required: ['title'] } },
    { name: 'scheduled_list', description: 'List scheduled/recurring tasks.', inputSchema: { type: 'object', properties: {} } },
    { name: 'scheduled_create', description: 'Create a scheduled/recurring task.', inputSchema: { type: 'object', properties: { title: { type: 'string' }, cron: { type: 'string' }, prompt: { type: 'string' } }, required: ['title'] } },
  ],
  browser: [
    { name: 'browser_open_and_extract', description: 'Acquire/reuse the v4 native Chrome cloud browser, navigate to url, and extract readable page text in one step.', inputSchema: { type: 'object', properties: { url: { type: 'string' }, maxChars: { type: 'number' } }, required: ['url'] } },
    { name: 'browser_session_open', description: 'Acquire or reuse the v4 native Chrome browser sandbox.', inputSchema: { type: 'object', properties: { url: { type: 'string' } } } },
    { name: 'browser_navigate', description: 'Navigate the active v4 browser session to a URL.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, url: { type: 'string' } }, required: ['sessionId', 'url'] } },
    { name: 'browser_extract_page', description: 'Extract readable page text from the v4 browser.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, maxChars: { type: 'number' } }, required: ['sessionId'] } },
    { name: 'browser_run_flow', description: 'Run structured browser automation steps.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' }, steps: { type: 'array' } }, required: ['sessionId', 'steps'] } },
    { name: 'browser_close', description: 'Close the v4 browser session.', inputSchema: { type: 'object', properties: { sessionId: { type: 'string' } }, required: ['sessionId'] } },
  ],
  curl: [
    { name: 'curl_fetch', description: 'Fetch a public web page or raw file over HTTP(S).', inputSchema: { type: 'object', properties: { url: { type: 'string' }, maxChars: { type: 'number' } }, required: ['url'] } },
  ],
};

function isPrivateHost(host: string): boolean {
  const h = host.toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '0.0.0.0' ||
    h.startsWith('10.') || h.startsWith('192.168.') || h.startsWith('169.254.') ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(h) || h.endsWith('.local') || h.endsWith('.internal');
}

async function api(method: string, reqPath: string, body?: any): Promise<{ status: number; data: any }> {
  const r = await fetch(`${GATEWAY_URL}${reqPath}`, {
    method,
    headers: ACTING_HEADERS,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(async () => ({ ok: r.ok, raw: (await r.text()).slice(0, 1000) }));
  return { status: r.status, data };
}

async function handlePlatform(args: Record<string, any>): Promise<[any, boolean]> {
  const rawAction = String(args.action || 'help').trim().toLowerCase();
  const action = ACTION_ALIASES[rawAction] || rawAction;
  const topRest: Record<string, any> = {};
  for (const [k, v] of Object.entries(args || {})) {
    if (k !== 'action' && k !== 'params') topRest[k] = v;
  }
  const p: Record<string, any> = {
    ...topRest,
    ...(args.params && typeof args.params === 'object' ? args.params : {}),
  };

  if (['help', 'list_actions', 'discover'].includes(action)) {
    const dom = String(p.domain || '').toLowerCase();
    return [dom && HELP_CATALOG[dom] ? { ok: true, domain: dom, actions: HELP_CATALOG[dom] } : { ok: true, domains: Object.keys(HELP_CATALOG), actions: HELP_CATALOG }, false];
  }
  if (action === 'preferences.get') { const r = await api('GET', '/api/mirror/preferences'); return [r.data, r.status >= 400]; }
  if (action === 'preferences.set') {
    const clean: Record<string, any> = {};
    if (p.lang) clean.lang = String(p.lang).toLowerCase().startsWith('zh') ? 'zh-CN' : 'en';
    if (p.theme) clean.theme = String(p.theme).toLowerCase() === 'dark' ? 'dark' : 'light';
    if (p.timezone) clean.timezone = String(p.timezone).trim();
    const r = await api('PUT', '/api/mirror/preferences', clean);
    return [r.data, r.status >= 400];
  }
  if (action === 'skills.list') { const r = await api('GET', '/api/mirror/skills'); return [r.data, r.status >= 400]; }
  if (action === 'skills.preview_url') { const r = await api('POST', '/api/mirror/skills/preview-url', { url: p.url || p.sourceUrl }); return [r.data, r.status >= 400]; }
  if (action === 'skills.toggle') { const r = await api('POST', `/api/mirror/skills/${encodeURIComponent(String(p.skillId || p.id || ''))}/toggle`, { enabled: Boolean(p.enabled ?? true) }); return [r.data, r.status >= 400]; }
  if (action === 'skills.install') {
    let url = String(p.url || p.sourceUrl || '').trim();
    let name = String(p.name || '').trim();
    let description = String(p.description || '').trim();
    if (url && !p.content) {
      const pr = await api('POST', '/api/mirror/skills/preview-url', { url });
      if (pr.status >= 400 || !pr.data?.ok) return [pr.data, true];
      url = pr.data.preview?.url || url;
      name = name || pr.data.preview?.name || 'Remote Skill';
      description = description || pr.data.preview?.description || '';
    }
    const r = await api('POST', '/api/mirror/approvals', {
      kind: 'platform_setting',
      title: LANG === 'zh-CN' ? `安装 Skill：${name || url}` : `Install Skill: ${name || url}`,
      summary: LANG === 'zh-CN' ? `安装技能「${name}」（${url}）` : `Install skill "${name}" (${url})`,
      reason: String(p.reason || (LANG === 'zh-CN' ? '安装外部技能需用户确认' : 'Installing external skill requires user approval')),
      platformAction: { action: 'skills.install', payload: { url, sourceUrl: url, name, description, content: p.content } },
    });
    return [{ ok: r.status < 400, status: 'pending_approval', approvalId: r.data?.approval?.id, title: r.data?.approval?.title }, r.status >= 400];
  }
  if (action === 'skills.delete') {
    const skillId = String(p.skillId || p.id || '');
    const r = await api('POST', '/api/mirror/approvals', {
      kind: 'platform_setting',
      title: LANG === 'zh-CN' ? `删除 Skill：${p.name || skillId}` : `Delete Skill: ${p.name || skillId}`,
      summary: LANG === 'zh-CN' ? `删除技能 ${skillId}` : `Delete skill ${skillId}`,
      reason: String(p.reason || (LANG === 'zh-CN' ? '删除技能需用户确认' : 'Deleting a skill requires user approval')),
      platformAction: { action: 'skills.delete', payload: { skillId } },
    });
    return [{ ok: r.status < 400, status: 'pending_approval', approvalId: r.data?.approval?.id }, r.status >= 400];
  }
  if (action === 'connectors.list') { const r = await api('GET', '/api/mirror/connectors'); return [r.data, r.status >= 400]; }
  if (action === 'connectors.probe') {
    if (p.connectorId) { const r = await api('POST', `/api/mirror/connectors/${encodeURIComponent(String(p.connectorId))}/probe`, {}); return [r.data, r.status >= 400]; }
    return [await probeStreamableHttpMcp(String(p.url || ''), p.headers, p.token), false];
  }
  if (action === 'connectors.toggle') {
    const cid = String(p.connectorId || p.id || '');
    if (cid.startsWith('sys-')) {
      return [{ ok: false, error: 'SYSTEM_CONNECTOR_READONLY', message: 'RL-03: L2 system connectors are permanently read-only and cannot be disabled or removed.' }, true];
    }
    const r = await api('PATCH', `/api/mirror/connectors/${encodeURIComponent(cid)}`, { enabled: Boolean(p.enabled ?? true) });
    return [r.data, r.status >= 400];
  }
  if (action === 'connectors.add') {
    const url = String(p.url || '').trim();
    const probe = await probeStreamableHttpMcp(url, p.headers, p.token);
    const name = String(p.name || probe.suggestedName || 'MCP Server').trim();
    const r = await api('POST', '/api/mirror/approvals', {
      kind: 'platform_setting',
      title: LANG === 'zh-CN' ? `添加 MCP 连接器：${name}` : `Add MCP Connector: ${name}`,
      summary: LANG === 'zh-CN' ? `接入外部 MCP「${name}」（${url}）` : `Connect external MCP "${name}" (${url})`,
      reason: String(p.reason || (LANG === 'zh-CN' ? '接入第三方 MCP 需用户确认' : 'Connecting third-party MCP requires user approval')),
      platformAction: { action: 'connectors.add', payload: { name, url, transport: 'streamable-http', token: p.token, headers: p.headers } },
    });
    return [{ ok: r.status < 400, status: 'pending_approval', approvalId: r.data?.approval?.id, title: r.data?.approval?.title, probe }, r.status >= 400];
  }
  if (action === 'connectors.delete') {
    const cid = String(p.connectorId || p.id || '');
    if (cid.startsWith('sys-') || ['browser', 'curl', 'script', 'workspace', 'platform'].some((k) => cid.toLowerCase().includes(k) && !cid.startsWith('usr-'))) {
      return [{ ok: false, error: 'SYSTEM_CONNECTOR_READONLY', message: 'RL-03: L2 system built-in connectors are permanently read-only and cannot be deleted.' }, true];
    }
    const r = await api('POST', '/api/mirror/approvals', {
      kind: 'platform_setting',
      title: LANG === 'zh-CN' ? `删除 MCP 连接器：${p.name || cid}` : `Delete MCP Connector: ${p.name || cid}`,
      summary: LANG === 'zh-CN' ? `移除连接器 ${cid}` : `Remove connector ${cid}`,
      reason: String(p.reason || (LANG === 'zh-CN' ? '删除连接器需用户确认' : 'Deleting connector requires user approval')),
      platformAction: { action: 'connectors.delete', payload: { connectorId: cid } },
    });
    return [{ ok: r.status < 400, status: 'pending_approval', approvalId: r.data?.approval?.id }, r.status >= 400];
  }
  if (action === 'memory.list') { const r = await api('GET', '/api/mirror/memory'); return [r.data, r.status >= 400]; }
  if (action === 'memory.add') { const r = await api('POST', '/api/mirror/memory/items', { content: p.content || p.text || '', category: p.category || 'preference' }); return [r.data, r.status >= 400]; }
  if (action === 'memory.delete') { const r = await api('DELETE', `/api/mirror/memory/items/${encodeURIComponent(String(p.id || p.itemId || ''))}`); return [r.data, r.status >= 400]; }
  if (action === 'personas.list') { const r = await api('GET', '/api/mirror/personas'); return [r.data, r.status >= 400]; }
  if (action === 'personas.select') { const r = await api('POST', '/api/mirror/personas/active', { personaId: String(p.personaId || p.id || 'default') }); return [r.data, r.status >= 400]; }
  if (action === 'goals.list') { const r = await api('GET', '/api/mirror/goals'); return [r.data, r.status >= 400]; }
  if (action === 'goals.add') { const r = await api('POST', '/api/mirror/goals', { title: p.title || p.name || '', note: p.note || p.description || '' }); return [r.data, r.status >= 400]; }
  if (action === 'scheduled.list') { const r = await api('GET', '/api/mirror/scheduled'); return [r.data, r.status >= 400]; }
  if (action === 'scheduled.add') { const r = await api('POST', '/api/mirror/scheduled', { title: p.title || p.name || '', cron: p.cron || p.schedule || '0 9 * * *', prompt: p.prompt || p.description || p.title || '' }); return [r.data, r.status >= 400]; }
  if (action === 'docs.list') { const r = await api('GET', '/api/mirror/docs'); return [r.data, r.status >= 400]; }
  if (action === 'models.list') { const r = await api('GET', '/api/mirror/models'); return [r.data, r.status >= 400]; }
  if (action === 'approvals.list') { const r = await api('GET', '/api/mirror/approval-scopes'); return [r.data, r.status >= 400]; }
  if (action === 'approvals.set_auto') {
    const scope = String(p.scope || '');
    if (['sandbox', 'browser', 'script'].some((k) => scope.toLowerCase().includes(k))) {
      return [{ ok: false, error: 'SANDBOX_AUTO_APPROVE_FORBIDDEN', message: 'RL-01: sandbox/browser/script scopes are permanently prohibited from auto-approval.' }, true];
    }
    const r = await api('POST', '/api/mirror/approvals', {
      kind: 'platform_setting',
      title: LANG === 'zh-CN' ? `修改自动审批策略：${scope}` : `Update Auto-Approval: ${scope}`,
      summary: LANG === 'zh-CN' ? `将 ${scope} 自动放行设为 ${Boolean(p.autoApprove)}` : `Set ${scope} autoApprove=${Boolean(p.autoApprove)}`,
      reason: String(p.reason || (LANG === 'zh-CN' ? '修改自动审批策略需用户确认' : 'Changing auto-approval policy requires user approval')),
      platformAction: { action: 'approvals.set_auto', payload: { scope, autoApprove: Boolean(p.autoApprove) } },
    });
    return [{ ok: r.status < 400, status: 'pending_approval', approvalId: r.data?.approval?.id }, r.status >= 400];
  }
  return [{ ok: false, error: `UNKNOWN_ACTION:${action}` }, true];
}

async function callTool(name: string, args: Record<string, any>): Promise<[any, boolean]> {
  if (name === 'platform_settings') return handlePlatform(args);
  if (name === 'doc_list') { const r = await api('GET', '/api/mirror/docs'); return [r.data, r.status >= 400]; }
  if (name === 'doc_read') { const r = await api('GET', `/api/mirror/docs/${encodeURIComponent(String(args.docId || args.title || ''))}`); return [r.data, r.status >= 400]; }
  if (name === 'doc_create') { const r = await api('POST', '/api/mirror/docs', args); return [r.data, r.status >= 400]; }
  if (name === 'doc_edit') { const r = await api('PUT', `/api/mirror/docs/${encodeURIComponent(String(args.docId || ''))}`, args); return [r.data, r.status >= 400]; }
  if (name === 'doc_delete') { const r = await api('DELETE', `/api/mirror/docs/${encodeURIComponent(String(args.docId || ''))}`); return [r.data, r.status >= 400]; }
  if (name === 'memory_list') { const r = await api('GET', '/api/mirror/memory'); return [r.data, r.status >= 400]; }
  if (name === 'memory_search') { const r = await api('POST', '/api/mirror/memory/search', args); return [r.data, r.status >= 400]; }
  if (name === 'memory_add') { const r = await api('POST', '/api/mirror/memory/items', { content: args.content || '', category: args.category || 'preference' }); return [r.data, r.status >= 400]; }
  if (name === 'memory_propose') { const r = await api('POST', '/api/mirror/memory/propose', args); return [r.data, r.status >= 400]; }
  if (name === 'goal_list') { const r = await api('GET', '/api/mirror/goals'); return [r.data, r.status >= 400]; }
  if (name === 'goal_create') { const r = await api('POST', '/api/mirror/goals', args); return [r.data, r.status >= 400]; }
  if (name === 'scheduled_list') { const r = await api('GET', '/api/mirror/scheduled'); return [r.data, r.status >= 400]; }
  if (name === 'scheduled_create') { const r = await api('POST', '/api/mirror/scheduled', args); return [r.data, r.status >= 400]; }
  if (name === 'browser_open_and_extract') {
    const url = String(args.url || '').trim();
    const acq = await api('POST', '/api/mirror/sandbox/acquire', { url });
    const sid = acq.data?.sessionId || acq.data?.session?.id;
    if (!sid) return [{ ok: false, error: 'BROWSER_ACQUIRE_FAILED', detail: acq.data }, true];
    const nav = await api('POST', `/api/mirror/sessions/${encodeURIComponent(sid)}/navigate`, { url });
    const ext = await api('POST', `/api/mirror/sessions/${encodeURIComponent(sid)}/extract`, { maxChars: Number(args.maxChars || 8000) });
    return [{ ok: true, sessionId: sid, url, title: ext.data?.title || nav.data?.title || '', text: String(ext.data?.text || ext.data?.content || '').slice(0, Number(args.maxChars || 8000)) }, false];
  }
  if (name === 'browser_session_open') { const r = await api('POST', '/api/mirror/sandbox/acquire', args); return [r.data, r.status >= 400]; }
  if (name === 'browser_navigate') { const r = await api('POST', `/api/mirror/sessions/${encodeURIComponent(String(args.sessionId || ''))}/navigate`, args); return [r.data, r.status >= 400]; }
  if (name === 'browser_extract_page') { const r = await api('POST', `/api/mirror/sessions/${encodeURIComponent(String(args.sessionId || ''))}/extract`, args); return [r.data, r.status >= 400]; }
  if (name === 'browser_run_flow') { const r = await api('POST', `/api/mirror/sessions/${encodeURIComponent(String(args.sessionId || ''))}/run-flow`, args); return [r.data, r.status >= 400]; }
  if (name === 'browser_close') { const r = await api('DELETE', `/api/mirror/sessions/${encodeURIComponent(String(args.sessionId || ''))}`); return [r.data, r.status >= 400]; }
  if (name === 'curl_fetch') {
    const urlStr = String(args.url || '').trim();
    let u: URL;
    try { u = new URL(urlStr); } catch { return [{ ok: false, error: 'INVALID_URL' }, true]; }
    if (!['http:', 'https:'].includes(u.protocol) || isPrivateHost(u.hostname)) {
      return [{ ok: false, error: 'SSRF_BLOCKED', message: 'Only public HTTP(S) URLs are allowed.' }, true];
    }
    const r = await fetch(u.toString(), { headers: { 'user-agent': 'MioAgent-Fetch/2.0' }, signal: AbortSignal.timeout(15000) });
    return [{ ok: r.ok, status: r.status, url: u.toString(), text: (await r.text()).slice(0, Number(args.maxChars || 16000)) }, !r.ok];
  }
  return [{ ok: false, error: `UNKNOWN_TOOL:${name}` }, true];
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
const write = (obj: any) => process.stdout.write(`${JSON.stringify(obj)}\n`);

rl.on('line', async (line) => {
  const s = line.trim();
  if (!s) return;
  let msg: any;
  try { msg = JSON.parse(s); } catch { return; }
  const { id, method, params = {} } = msg;
  if (method === 'initialize') {
    write({ jsonrpc: '2.0', id, result: { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: `mio-node-mcp-${PROFILE}`, version: '4.0.0' } } });
  } else if (method === 'tools/list') {
    write({ jsonrpc: '2.0', id, result: { tools: TOOLS_BY_PROFILE[PROFILE] || [] } });
  } else if (method === 'tools/call') {
    try {
      const [payload, isError] = await callTool(String(params.name || ''), params.arguments || {});
      write({ jsonrpc: '2.0', id, result: { isError, content: [{ type: 'text', text: JSON.stringify(payload) }] } });
    } catch (err: any) {
      write({ jsonrpc: '2.0', id, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(err?.message || err) }) }] } });
    }
  } else if (id !== undefined) {
    write({ jsonrpc: '2.0', id, result: {} });
  }
});
