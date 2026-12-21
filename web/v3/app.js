/* ==========================================================================
   MioAgent Standalone Frontend Engine (Zero-innerHTML, CSP-Safe, Self-Contained)
   Supports V2 (Obsidian IDE), V3 (Warm Editorial), V4 (Breeze Bento)
   100% independent per folder — delete this folder to remove completely.
   ========================================================================== */

(() => {
  'use strict';

  const root = document.getElementById('app-root');
  if (!root) return;

  const VERSION = root.dataset.version || 'v2';
  const LAYOUT = root.dataset.layout || 'ide';

  // ---- i18n Dictionary (Zero zh/en mixing) ----
  const I18N = {
    zh: {
      brandBadge: VERSION === 'v2' ? 'STUDIO' : VERSION === 'v3' ? '纸感日间' : 'BENTO',
      brandBadgeNight: '柔暮夜间',
      toggleToNight: '☾ 暮色',
      toggleToDay: '☀ 纸感',
      switchedNight: '已切换至柔暮书斋（夜间）',
      switchedDay: '已切换至温润纸感（日间）',
      appearanceLabel: '昼夜主题',
      heroEyebrowNight: 'MioAgent V3 · 柔暮书斋',
      heroTitleNight: '夜色正好，一起把想法落到实处。',
      newChat: '新建对话',
      nav: {
        chat: '对话',
        search: '搜索',
        connectors: '连接器',
        skills: '技能',
        scheduled: '定时任务',
        library: '文件库',
        goals: '目标',
        inbox: '收件箱',
        usage: '用量统计',
        identity: '身份设定',
        memory: '长期记忆',
      },
      navMore: '工作台管理',
      recentChats: '最近对话',
      settings: '设置',
      inspector: '实时面板',
      cmdk: '命令',
      langSwitch: 'EN',
      statusReady: '引擎在线',
      statusBusy: '任务执行中',
      statusOffline: '网关离线',
      heroEyebrow: VERSION === 'v2' ? 'MioAgent V2 · 暗黑工作台' : VERSION === 'v3' ? 'MioAgent V3 · 温润纸感' : 'MioAgent V4 · 悬浮便当盒',
      heroTitle: '你好，我是 MioAgent。今天想完成什么？',
      heroSub: '直接描述你的任务：我可以进行对话分析、自动打开真实浏览器查数据与办杂事，并在关键操作前向你确认。',
      honestyNote: '真实浏览器驱动：所有价格、余票与网页状态均来自实时抓取，绝不编造。',
      caseHint: '点击填入输入框，可自由修改',
      placeholder: '给 MioAgent 发消息…（Enter 发送，Shift+Enter 换行）',
      planMode: '规划模式',
      clearInput: '清空',
      send: '发送',
      stop: '停止',
      you: '你',
      agent: 'MioAgent',
      tabs: { live: '实时状态', docs: '文档产物', approvals: '待审批' },
      refresh: '刷新',
      close: '关闭',
      save: '保存',
      add: '添加',
      delete: '删除',
      loading: '加载中…',
      emptyDocs: '当前对话暂无可预览的文档产物。',
      emptyApprovals: '当前没有等待审批的沙盒操作。',
      emptyList: '暂无记录。',
      engineCard: '运行引擎状态',
      activityLog: '操作日志',
      bentoStatusTile: '引擎与会话状态',
      bentoChatsTile: '快捷会话切换',
      searchPlaceholder: '搜索对话内容或页面功能…',
      cmdkTitle: '快速命令面板',
      cmdkPlaceholder: '输入页面名称或快捷操作…',
      settingsTitle: '工作台设置',
      userIdLabel: '用户隔离 ID (X-User-Id)',
      langLabel: '界面语言',
      modelLabel: '默认推理模型',
      clearChats: '清空本地对话记录',
      savedOk: '已保存',
      addedOk: '已添加',
      deletedOk: '已删除',
      refreshed: '已刷新',
      caseFilled: '已填入示例任务，可直接发送或修改',
      planOn: '已开启规划模式',
      planOff: '已关闭规划模式',
      taskCancelled: '已请求停止当前任务',
      taskFailed: '任务请求失败，请检查网关状态',
      reqField: '请先填写必要内容',
      pages: {
        search: { title: '全局搜索', sub: '快速检索本地会话记录与工作台模块。' },
        connectors: { title: '连接器 (MCP / API)', sub: '管理可供 Agent 调用的外部工具与服务连接。' },
        skills: { title: '技能库', sub: '配置可复用的专家指令与工作流技能。' },
        scheduled: { title: '定时任务', sub: '管理自动巡检、周期汇报与条件触发任务。' },
        library: { title: '文件库', sub: '查看并管理工作空间中生成的文档与产物。' },
        goals: { title: '长期目标', sub: '定义持续追踪的项目目标与关键里程碑。' },
        inbox: { title: '收件箱', sub: '查看异步任务回报、提醒与系统通知。' },
        usage: { title: '用量统计', sub: '实时查看引擎模式、活跃会话与接口用量。' },
        identity: { title: '身份设定', sub: '自定义 MioAgent 的角色定位、偏好与回复风格。' },
        memory: { title: '长期记忆', sub: '管理跨会话保留的偏好、事实与工作背景。' },
      },
      forms: {
        connName: '连接器名称（如 GitHub）',
        connUrl: '服务端点 URL（如 https://example.com/mcp）',
        skillName: '技能名称',
        skillDesc: '技能描述或指令内容',
        schedName: '任务名称',
        schedCron: '周期表达式（如 0 9 * * *）',
        schedPrompt: '触发时执行的任务指令',
        goalTitle: '目标标题',
        goalDesc: '衡量标准或背景说明',
        identityPlaceholder: '输入你的角色、常用语言风格、输出偏好…',
        memoryPlaceholder: '输入希望 Agent 长期记住的项目背景或约束…',
      },
      fallbackCases: [
        { icon: '🎬', title: '澳门《复仇者联盟5》电影票', prompt: '帮我查一下澳门近期《复仇者联盟5》的排片和票价信息' },
        { icon: '🍜', title: '香港亲子餐厅推荐', prompt: '帮我调研香港评分高、适合带小孩的亲子餐厅，列出地址与人均' },
        { icon: '🏨', title: '纽约万豪圣诞房态', prompt: '帮我查询纽约市中心万豪酒店圣诞节期间的房态与大致价格' },
      ],
    },
    en: {
      brandBadge: VERSION === 'v2' ? 'STUDIO' : VERSION === 'v3' ? 'PAPER' : 'BENTO',
      brandBadgeNight: 'NOCTURNE',
      toggleToNight: '☾ Dusk',
      toggleToDay: '☀ Paper',
      switchedNight: 'Switched to Soft Nocturne (Night)',
      switchedDay: 'Switched to Warm Paper (Day)',
      appearanceLabel: 'Day / Night Theme',
      heroEyebrowNight: 'MioAgent V3 · Soft Nocturne',
      heroTitleNight: 'Quiet evening — let us bring your ideas to life.',
      newChat: 'New Chat',
      nav: {
        chat: 'Chat',
        search: 'Search',
        connectors: 'Connectors',
        skills: 'Skills',
        scheduled: 'Scheduled',
        library: 'Library',
        goals: 'Goals',
        inbox: 'Inbox',
        usage: 'Usage',
        identity: 'Identity',
        memory: 'Memory',
      },
      navMore: 'Workspace',
      recentChats: 'Recent Chats',
      settings: 'Settings',
      inspector: 'Inspector',
      cmdk: 'Cmd',
      langSwitch: '中文',
      statusReady: 'Engine Ready',
      statusBusy: 'Running Task',
      statusOffline: 'Gateway Offline',
      heroEyebrow: VERSION === 'v2' ? 'MioAgent V2 · Obsidian Studio' : VERSION === 'v3' ? 'MioAgent V3 · Warm Editorial' : 'MioAgent V4 · Breeze Bento',
      heroTitle: 'Hi, I am MioAgent. What shall we get done?',
      heroSub: 'Describe any task: I can reason through problems, drive a real browser for live data, and pause for your approval before sensitive actions.',
      honestyNote: 'Real browser grounded: prices, availability, and live states are fetched directly, never fabricated.',
      caseHint: 'Click to prefill composer — edit freely',
      placeholder: 'Message MioAgent… (Enter to send, Shift+Enter for newline)',
      planMode: 'Plan Mode',
      clearInput: 'Clear',
      send: 'Send',
      stop: 'Stop',
      you: 'You',
      agent: 'MioAgent',
      tabs: { live: 'Live', docs: 'Docs', approvals: 'Approvals' },
      refresh: 'Refresh',
      close: 'Close',
      save: 'Save',
      add: 'Add',
      delete: 'Delete',
      loading: 'Loading…',
      emptyDocs: 'No viewable documents in this conversation yet.',
      emptyApprovals: 'No pending sandbox approvals.',
      emptyList: 'No items yet.',
      engineCard: 'Engine Health',
      activityLog: 'Activity Log',
      bentoStatusTile: 'Engine & Session Status',
      bentoChatsTile: 'Quick Conversations',
      searchPlaceholder: 'Search conversations or workspace pages…',
      cmdkTitle: 'Command Palette',
      cmdkPlaceholder: 'Type a page or quick action…',
      settingsTitle: 'Workspace Settings',
      userIdLabel: 'User Isolation ID (X-User-Id)',
      langLabel: 'Interface Language',
      modelLabel: 'Default Model',
      clearChats: 'Clear Local Chats',
      savedOk: 'Saved',
      addedOk: 'Added',
      deletedOk: 'Deleted',
      refreshed: 'Refreshed',
      caseFilled: 'Sample task prefilled — ready to send or edit',
      planOn: 'Plan Mode enabled',
      planOff: 'Plan Mode disabled',
      taskCancelled: 'Cancellation requested',
      taskFailed: 'Task request failed — check gateway status',
      reqField: 'Please fill in required fields',
      pages: {
        search: { title: 'Search', sub: 'Search across local conversations and workspace modules.' },
        connectors: { title: 'Connectors', sub: 'Manage external MCP tools and API connections.' },
        skills: { title: 'Skills', sub: 'Configure reusable domain instructions and workflows.' },
        scheduled: { title: 'Scheduled Tasks', sub: 'Manage recurring automations and triggers.' },
        library: { title: 'Library', sub: 'Browse and manage generated files and artifacts.' },
        goals: { title: 'Goals', sub: 'Track ongoing objectives and milestones.' },
        inbox: { title: 'Inbox', sub: 'Review async reports and system notifications.' },
        usage: { title: 'Usage', sub: 'Inspect engine mode, active sessions, and usage metrics.' },
        identity: { title: 'Identity', sub: 'Customize MioAgent persona and communication style.' },
        memory: { title: 'Memory', sub: 'Manage persistent preferences and project context.' },
      },
      forms: {
        connName: 'Connector name (e.g. GitHub)',
        connUrl: 'Endpoint URL (e.g. https://example.com/mcp)',
        skillName: 'Skill name',
        skillDesc: 'Skill description or instructions',
        schedName: 'Task name',
        schedCron: 'Cron schedule (e.g. 0 9 * * *)',
        schedPrompt: 'Prompt to run on schedule',
        goalTitle: 'Goal title',
        goalDesc: 'Success criteria or notes',
        identityPlaceholder: 'Describe your role, preferred tone, and output conventions…',
        memoryPlaceholder: 'Add persistent facts or project constraints…',
      },
      fallbackCases: [
        { icon: '🎬', title: 'Macau Avengers 5 Tickets', prompt: 'Check current movie showtimes and ticket prices for Avengers 5 in Macau' },
        { icon: '🍜', title: 'Hong Kong Family Dining', prompt: 'Find top-rated family-friendly restaurants in Hong Kong with locations and price range' },
        { icon: '🏨', title: 'NYC Marriott Holiday Rates', prompt: 'Check Christmas room availability and rates at Marriott hotels in Midtown NYC' },
      ],
    },
  };

  const NAV_PRIMARY = [
    { id: 'chat', icon: '💬' },
    { id: 'search', icon: '🔍' },
    { id: 'connectors', icon: '🔌' },
    { id: 'skills', icon: '✨' },
  ];

  const NAV_SECONDARY = [
    { id: 'scheduled', icon: '⏰' },
    { id: 'library', icon: '📚' },
    { id: 'goals', icon: '🎯' },
    { id: 'inbox', icon: '📥' },
    { id: 'usage', icon: '📊' },
    { id: 'identity', icon: '🪪' },
    { id: 'memory', icon: '🧠' },
  ];

  const ALL_PAGES = [...NAV_PRIMARY, ...NAV_SECONDARY];
  const BENTO_DOCK_TABS = ['chat', 'connectors', 'skills', 'scheduled', 'library', 'usage'];

  // ---- Storage helpers ----
  function getStored(key, fallback) {
    try {
      const v = localStorage.getItem(key);
      return v === null ? fallback : v;
    } catch {
      return fallback;
    }
  }
  function setStored(key, val) {
    try {
      localStorage.setItem(key, val);
    } catch {}
  }

  function makeId(prefix) {
    return `${prefix}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
  }

  function loadConvs() {
    try {
      const raw = localStorage.getItem(`mio_convs_${VERSION}`);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr) && arr.length > 0) return arr;
      }
    } catch {}
    return [{ id: makeId('conv'), title: '', messages: [] }];
  }

  // ---- Application State ----
  const state = {
    lang: getStored('mio_lang', 'zh') === 'en' ? 'en' : 'zh',
    appearance: getStored('mio_v3_appearance', 'day') === 'night' ? 'night' : 'day',
    userId: getStored('mio_user_id', '') || (() => {
      const id = `user_${Math.random().toString(36).slice(2, 8)}`;
      setStored('mio_user_id', id);
      return id;
    })(),
    page: 'chat',
    sidebarCollapsed: false,
    mobileSidebarOpen: false,
    navGroupCollapsed: false,
    inspectorOpen: LAYOUT === 'ide',
    inspectorTab: 'live',
    planMode: false,
    composerText: '',
    selectedModel: getStored('mio_model', ''),
    models: [],
    cases: [],
    health: null,
    conversations: loadConvs(),
    activeConvId: '',
    logs: [],
    docs: [],
    approvals: [],
    pageData: {},
    pageLoading: {},
    searchQuery: '',
    cmdkOpen: false,
    cmdkQuery: '',
    settingsOpen: false,
    bentoMoreOpen: false,
    pollTimer: null,
  };
  state.activeConvId = state.conversations[0].id;

  const t = () => I18N[state.lang];

  function saveConvs() {
    setStored(`mio_convs_${VERSION}`, JSON.stringify(state.conversations.slice(0, 30)));
  }

  function activeConv() {
    let c = state.conversations.find((x) => x.id === state.activeConvId);
    if (!c) {
      c = state.conversations[0];
      state.activeConvId = c.id;
    }
    return c;
  }

  function pushLog(msg) {
    const now = new Date();
    const time = now.toTimeString().slice(0, 8);
    state.logs.unshift({ time, msg });
    if (state.logs.length > 40) state.logs.pop();
  }

  // ---- Pure DOM Builder (Zero innerHTML) ----
  function h(tag, props, ...children) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === null || v === undefined || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'dataset') {
          for (const [dk, dv] of Object.entries(v)) el.dataset[dk] = String(dv);
        } else if (k.startsWith('on') && typeof v === 'function') {
          el.addEventListener(k.slice(2).toLowerCase(), v);
        } else if (k === 'value' && ('value' in el)) {
          el.value = v;
        } else if (k === 'checked' && ('checked' in el)) {
          el.checked = Boolean(v);
        } else if (k === 'disabled' && ('disabled' in el)) {
          el.disabled = Boolean(v);
        } else {
          el.setAttribute(k, v === true ? '' : String(v));
        }
      }
    }
    for (const ch of children.flat(Infinity)) {
      if (ch === null || ch === undefined || ch === false) continue;
      el.appendChild(typeof ch === 'string' || typeof ch === 'number' ? document.createTextNode(String(ch)) : ch);
    }
    return el;
  }

  // ---- Toast Host ----
  let toastHost = null;
  function showToast(text) {
    if (!toastHost || !document.body.contains(toastHost)) {
      toastHost = h('div', { class: 'toast-host' });
      document.body.appendChild(toastHost);
    }
    const item = h('div', { class: 'toast' }, text);
    toastHost.appendChild(item);
    setTimeout(() => item.remove(), 2400);
  }

  // ---- Safe API Client ----
  async function apiFetch(path, opts = {}) {
    const headers = Object.assign(
      { 'X-User-Id': state.userId },
      opts.body ? { 'Content-Type': 'application/json' } : {},
      opts.headers || {}
    );
    try {
      const res = await fetch(path, Object.assign({}, opts, { headers }));
      const ct = res.headers.get('content-type') || '';
      const data = ct.includes('application/json') ? await res.json().catch(() => null) : await res.text().catch(() => null);
      return { ok: res.ok, status: res.status, data };
    } catch (err) {
      return { ok: false, status: 0, error: String(err) };
    }
  }

  function extractArray(data, keys = ['items', 'list', 'data', 'rows', 'connectors', 'skills', 'scheduled', 'library', 'goals', 'inbox', 'docs', 'pending', 'tasks', 'cases', 'models']) {
    if (Array.isArray(data)) return data;
    if (data && typeof data === 'object') {
      for (const k of keys) {
        if (Array.isArray(data[k])) return data[k];
      }
    }
    return [];
  }

  // ---- Data Loaders ----
  async function loadBootstrap() {
    const [healthRes, modelsRes, casesRes] = await Promise.all([
      apiFetch('/api/mirror/health'),
      apiFetch('/api/mirror/models'),
      apiFetch('/api/cases'),
    ]);

    if (healthRes.ok && healthRes.data) {
      state.health = healthRes.data;
      pushLog(`Gateway connected (${state.health.mode || 'local'}, browser: ${state.health.browserAvailable ? 'OK' : 'N/A'})`);
    } else {
      state.health = { ok: false };
      pushLog('Gateway health check unavailable');
    }

    const rawModels = extractArray(modelsRes.data, ['models', 'items', 'data']);
    state.models = rawModels.map((m) => {
      if (typeof m === 'string') return { id: m, label: m };
      return { id: m.id || m.name || m.model || 'default', label: m.label || m.name || m.id || 'default' };
    });
    if (state.models.length === 0) {
      state.models = [
        { id: 'deepseek-chat', label: 'DeepSeek-V4' },
        { id: 'deepseek-reasoner', label: 'DeepSeek-R1' },
      ];
    }
    if (!state.selectedModel || !state.models.some((m) => m.id === state.selectedModel)) {
      state.selectedModel = state.models[0].id;
    }

    const rawCases = extractArray(casesRes.data, ['cases', 'items', 'data']);
    if (rawCases.length > 0) {
      state.cases = rawCases.slice(0, 3).map((c, idx) => ({
        icon: c.icon || ['🎬', '🍜', '🏨'][idx % 3],
        title: c.title || c.label || c.name || `Case ${idx + 1}`,
        prompt: c.prompt || c.query || c.title || '',
      }));
    } else {
      state.cases = [];
    }

    render();
  }

  let pageReqSeq = 0;
  let inspReqSeq = 0;

  async function loadPageData(pageId) {
    const endpointMap = {
      connectors: '/api/mirror/connectors',
      skills: '/api/mirror/skills',
      scheduled: '/api/mirror/scheduled',
      library: '/api/mirror/library',
      goals: '/api/mirror/goals',
      inbox: '/api/mirror/inbox',
      usage: '/api/mirror/usage',
      identity: '/api/mirror/identity',
      memory: '/api/mirror/memory',
    };
    const ep = endpointMap[pageId];
    if (!ep) return;
    const seq = ++pageReqSeq;
    state.pageLoading[pageId] = true;
    const res = await apiFetch(ep);
    state.pageLoading[pageId] = false;
    state.pageData[pageId] = res.ok ? res.data : null;
    pushLog(`Loaded ${pageId} (${res.status || 'ERR'})`);
    if (seq === pageReqSeq && state.page === pageId) {
      render();
    }
  }

  async function loadInspectorData() {
    const seq = ++inspReqSeq;
    const tab = state.inspectorTab;
    if (tab === 'docs') {
      const conv = activeConv();
      const res = await apiFetch(`/api/mirror/docs?conversationId=${encodeURIComponent(conv.id)}`);
      state.docs = res.ok ? extractArray(res.data) : [];
    } else if (tab === 'approvals') {
      const res = await apiFetch('/api/mirror/sandbox/pending');
      state.approvals = res.ok ? extractArray(res.data) : [];
    } else {
      const res = await apiFetch('/api/mirror/health');
      if (res.ok && res.data) state.health = res.data;
    }
    if (seq === inspReqSeq && state.inspectorOpen && state.inspectorTab === tab) {
      render();
    }
  }

  // ---- Actions ----
  function setPage(pageId) {
    state.page = pageId;
    state.mobileSidebarOpen = false;
    state.bentoMoreOpen = false;
    pushLog(`Navigated to ${pageId}`);
    render();
    if (pageId !== 'chat' && pageId !== 'search') {
      loadPageData(pageId);
    }
  }

  function createNewChat() {
    const conv = { id: makeId('conv'), title: '', messages: [] };
    state.conversations.unshift(conv);
    state.activeConvId = conv.id;
    state.page = 'chat';
    state.mobileSidebarOpen = false;
    saveConvs();
    pushLog('Created new conversation');
    render();
    const ta = root.querySelector('.composer textarea');
    if (ta) ta.focus();
  }

  function selectConversation(id) {
    state.activeConvId = id;
    state.page = 'chat';
    state.mobileSidebarOpen = false;
    render();
  }

  function deleteConversation(id, ev) {
    if (ev) ev.stopPropagation();
    if (state.conversations.length <= 1) {
      state.conversations[0].messages = [];
      state.conversations[0].title = '';
      saveConvs();
      render();
      showToast(t().deletedOk);
      return;
    }
    state.conversations = state.conversations.filter((c) => c.id !== id);
    if (state.activeConvId === id) {
      state.activeConvId = state.conversations[0].id;
    }
    saveConvs();
    render();
    showToast(t().deletedOk);
  }

  function applyAppearance() {
    document.documentElement.dataset.appearance = state.appearance;
    setStored('mio_v3_appearance', state.appearance);
  }

  function toggleAppearance() {
    state.appearance = state.appearance === 'day' ? 'night' : 'day';
    applyAppearance();
    pushLog(`Appearance switched to ${state.appearance}`);
    showToast(state.appearance === 'night' ? t().switchedNight : t().switchedDay);
    render();
  }

  function toggleLang() {
    state.lang = state.lang === 'zh' ? 'en' : 'zh';
    setStored('mio_lang', state.lang);
    document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
    pushLog(`Language switched to ${state.lang}`);
    render();
  }

  async function sendMessage() {
    const text = state.composerText.trim();
    if (!text) return;
    const conv = activeConv();
    const now = new Date().toTimeString().slice(0, 5);
    conv.messages.push({ role: 'user', text, time: now });
    if (!conv.title) conv.title = text.slice(0, 22);
    const agentMsg = { role: 'agent', text: state.lang === 'zh' ? '正在连接 MioAgent 执行任务…' : 'Connecting to MioAgent engine…', time: now, pending: true };
    conv.messages.push(agentMsg);
    conv.running = true;
    state.composerText = '';
    saveConvs();
    pushLog(`Task submitted: ${text.slice(0, 40)}`);
    render();

    const res = await apiFetch('/api/mirror/tasks', {
      method: 'POST',
      body: JSON.stringify({
        prompt: text,
        conversationId: conv.id,
        model: state.selectedModel,
        planMode: state.planMode,
        sandboxMode: 'auto',
      }),
    });

    if (!res.ok || !res.data) {
      conv.running = false;
      agentMsg.pending = false;
      agentMsg.text = `${t().taskFailed} (HTTP ${res.status || 'ERR'})`;
      saveConvs();
      render();
      return;
    }

    const taskId = res.data.taskId || res.data.id || (res.data.task && res.data.task.id);
    conv.taskId = taskId || null;

    if (res.data.reply || res.data.answer || res.data.output) {
      conv.running = false;
      agentMsg.pending = false;
      agentMsg.text = res.data.reply || res.data.answer || res.data.output;
      saveConvs();
      render();
      return;
    }

    if (taskId) {
      pollTask(conv, agentMsg, taskId);
    } else {
      conv.running = false;
      agentMsg.pending = false;
      agentMsg.text = JSON.stringify(res.data, null, 2);
      saveConvs();
      render();
    }
  }

  function pollTask(conv, agentMsg, taskId) {
    let tries = 0;
    const step = async () => {
      if (!conv.running || tries > 60) {
        conv.running = false;
        agentMsg.pending = false;
        saveConvs();
        render();
        return;
      }
      tries += 1;
      const res = await apiFetch('/api/mirror/tasks');
      if (res.ok && res.data) {
        const list = extractArray(res.data, ['tasks', 'items', 'data']);
        const found = list.find((x) => (x.id || x.taskId) === taskId);
        if (found) {
          const st = String(found.status || '').toLowerCase();
          if (found.result || found.output || found.reply || found.answer) {
            agentMsg.text = found.result || found.output || found.reply || found.answer;
          } else if (found.summary) {
            agentMsg.text = found.summary;
          }
          if (['done', 'completed', 'finished', 'failed', 'error', 'cancelled', 'canceled'].includes(st)) {
            conv.running = false;
            agentMsg.pending = false;
            if (!agentMsg.text || agentMsg.text.includes('…')) {
              agentMsg.text = found.error || found.message || `Task ${st}`;
            }
            saveConvs();
            render();
            return;
          }
          render();
        }
      }
      state.pollTimer = setTimeout(step, 1800);
    };
    state.pollTimer = setTimeout(step, 1200);
  }

  async function cancelCurrentTask() {
    const conv = activeConv();
    if (state.pollTimer) clearTimeout(state.pollTimer);
    if (conv.taskId) {
      await apiFetch('/api/mirror/agent/cancel', {
        method: 'POST',
        body: JSON.stringify({ taskId: conv.taskId }),
      });
    }
    conv.running = false;
    const last = conv.messages[conv.messages.length - 1];
    if (last && last.pending) {
      last.pending = false;
      last.text = t().taskCancelled;
    }
    saveConvs();
    pushLog('Task cancelled by user');
    showToast(t().taskCancelled);
    render();
  }

  // ---- Shared UI Builders ----
  function buildVersionSwitcher() {
    const versions = [
      { id: 'v1', label: 'V1 原版', href: '/' },
      { id: 'v2', label: 'V2 暗黑', href: '/v2/' },
      { id: 'v3', label: 'V3 纸感', href: '/v3/' },
      { id: 'v4', label: 'V4 便当', href: '/v4/' },
    ];
    const labelsEn = { v1: 'V1', v2: 'V2', v3: 'V3', v4: 'V4' };
    return h(
      'div',
      { class: 'ver-switcher', role: 'navigation', 'aria-label': 'Frontend versions' },
      ...versions.map((v) =>
        h(
          'a',
          {
            class: `ver-link${VERSION === v.id ? ' is-current' : ''}`,
            href: v.href,
          },
          state.lang === 'zh' ? v.label : labelsEn[v.id]
        )
      )
    );
  }

  function statusDotClass() {
    const conv = activeConv();
    if (conv && conv.running) return 'dot is-busy';
    if (state.health && state.health.ok) return 'dot';
    return 'dot is-warn';
  }

  function statusLabel() {
    const conv = activeConv();
    if (conv && conv.running) return t().statusBusy;
    if (state.health && state.health.ok) {
      return `${t().statusReady} · ${state.health.mode || 'local'}`;
    }
    return t().statusOffline;
  }

  // ---- Sidebar (V2 & V3) ----
  function buildSidebar() {
    const dict = t();
    const convs = state.conversations;
    return h(
      'aside',
      { class: 'sidebar', 'aria-label': 'Sidebar navigation' },
      h(
        'div',
        { class: 'sidebar__head' },
        h(
          'div',
          { class: 'brand' },
          h('div', { class: 'brand__logo' }, 'M'),
          h('span', { class: 'brand__name' }, 'MioAgent'),
          h('span', { class: 'brand__badge' }, state.appearance === 'night' ? dict.brandBadgeNight : dict.brandBadge)
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            title: state.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar',
            dataset: { test: 'sidebar-toggle' },
            onClick: () => {
              if (window.innerWidth <= 960 && state.mobileSidebarOpen) {
                state.mobileSidebarOpen = false;
              } else {
                state.sidebarCollapsed = !state.sidebarCollapsed;
              }
              render();
            },
          },
          state.sidebarCollapsed ? '»' : '«'
        )
      ),
      h(
        'div',
        { class: 'sidebar__body' },
        h(
          'button',
          {
            type: 'button',
            class: 'new-chat-btn',
            dataset: { test: 'new-chat' },
            onClick: createNewChat,
          },
          h('span', null, '＋'),
          h('span', null, dict.newChat)
        ),
        ...NAV_PRIMARY.map((item) =>
          h(
            'button',
            {
              type: 'button',
              class: `nav-item${state.page === item.id ? ' is-active' : ''}`,
              dataset: { nav: item.id },
              onClick: () => setPage(item.id),
            },
            h('span', { class: 'nav-item__icon' }, item.icon),
            h('span', { class: 'nav-item__label' }, dict.nav[item.id])
          )
        ),
        h(
          'div',
          { class: `nav-group${state.navGroupCollapsed ? ' is-collapsed' : ''}` },
          h(
            'button',
            {
              type: 'button',
              class: 'nav-group-btn',
              dataset: { test: 'nav-group-toggle' },
              onClick: () => {
                state.navGroupCollapsed = !state.navGroupCollapsed;
                render();
              },
            },
            h('span', null, dict.navMore),
            h('span', { class: 'chev' }, '▾')
          ),
          h(
            'div',
            { class: 'nav-group-body' },
            ...NAV_SECONDARY.map((item) =>
              h(
                'button',
                {
                  type: 'button',
                  class: `nav-item${state.page === item.id ? ' is-active' : ''}`,
                  dataset: { nav: item.id },
                  onClick: () => setPage(item.id),
                },
                h('span', { class: 'nav-item__icon' }, item.icon),
                h('span', { class: 'nav-item__label' }, dict.nav[item.id])
              )
            )
          )
        ),
        h(
          'div',
          { class: 'conv-section' },
          h('div', { class: 'conv-section__title' }, dict.recentChats),
          ...convs.map((c, idx) =>
            h(
              'div',
              { class: `conv-row${c.id === state.activeConvId && state.page === 'chat' ? ' is-active' : ''}` },
              h(
                'button',
                {
                  type: 'button',
                  class: 'conv-btn',
                  dataset: { conv: c.id },
                  onClick: () => selectConversation(c.id),
                },
                h('span', { class: 'conv-badge' }, `#${idx + 1}`),
                h('span', { class: 'conv-title' }, c.title || `${dict.nav.chat} ${idx + 1}`)
              ),
              h(
                'button',
                {
                  type: 'button',
                  class: 'conv-del',
                  title: dict.delete,
                  dataset: { convDel: c.id },
                  onClick: (ev) => deleteConversation(c.id, ev),
                },
                '×'
              )
            )
          )
        )
      ),
      h(
        'div',
        { class: 'sidebar__foot' },
        h(
          'div',
          { class: 'user-pill' },
          h('div', { class: 'user-avatar' }, state.userId.slice(0, 1).toUpperCase()),
          h('span', null, state.userId)
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'nav-item',
            dataset: { test: 'open-settings' },
            onClick: () => {
              state.settingsOpen = true;
              render();
            },
          },
          h('span', { class: 'nav-item__icon' }, '⚙'),
          h('span', { class: 'nav-item__label' }, dict.settings)
        )
      )
    );
  }

  // ---- Topbar (V2 & V3) ----
  function buildTopbar() {
    const dict = t();
    return h(
      'header',
      { class: 'topbar' },
      h(
        'div',
        { class: 'topbar__left' },
        h(
          'button',
          {
            type: 'button',
            class: 'icon-btn mobile-menu-btn',
            dataset: { test: 'mobile-menu' },
            onClick: () => {
              state.mobileSidebarOpen = !state.mobileSidebarOpen;
              render();
            },
          },
          '☰'
        ),
        h('span', { class: 'page-crumb' }, dict.nav[state.page] || 'MioAgent'),
        h(
          'span',
          { class: 'status-chip' },
          h('span', { class: statusDotClass() }),
          h('span', null, statusLabel())
        )
      ),
      h(
        'div',
        { class: 'topbar__right' },
        buildVersionSwitcher(),
        h(
          'button',
          {
            type: 'button',
            class: 'top-btn theme-toggle-btn',
            dataset: { test: 'toggle-theme' },
            onClick: toggleAppearance,
          },
          state.appearance === 'night' ? dict.toggleToDay : dict.toggleToNight
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'top-btn',
            dataset: { test: 'open-cmdk' },
            onClick: () => {
              state.cmdkOpen = true;
              state.cmdkQuery = '';
              render();
            },
          },
          '⌘K',
          ` ${dict.cmdk}`
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'top-btn',
            dataset: { test: 'toggle-lang' },
            onClick: toggleLang,
          },
          dict.langSwitch
        ),
        h(
          'button',
          {
            type: 'button',
            class: `top-btn${state.inspectorOpen ? ' is-active' : ''}`,
            dataset: { test: 'toggle-inspector' },
            onClick: () => {
              state.inspectorOpen = !state.inspectorOpen;
              render();
              if (state.inspectorOpen) loadInspectorData();
            },
          },
          dict.inspector
        )
      )
    );
  }

  // ---- Floating Top Dock (V4 Bento) ----
  function buildBentoDock() {
    const dict = t();
    const isSecondary = !BENTO_DOCK_TABS.includes(state.page);
    return h(
      'div',
      { class: 'bento-dock-wrap' },
      h(
        'header',
        { class: 'bento-dock' },
        h(
          'div',
          { class: 'bento-dock__left' },
          h(
            'button',
            {
              type: 'button',
              class: 'brand',
              style: 'border:none;background:transparent;cursor:pointer;padding:0;',
              onClick: () => setPage('chat'),
            },
            h('div', { class: 'brand__logo' }, 'M'),
            h('span', null, 'MioAgent')
          ),
          h(
            'nav',
            { class: 'dock-nav', 'aria-label': 'Dock navigation' },
            ...BENTO_DOCK_TABS.map((id) =>
              h(
                'button',
                {
                  type: 'button',
                  class: `dock-tab${state.page === id ? ' is-active' : ''}`,
                  dataset: { nav: id },
                  onClick: () => setPage(id),
                },
                dict.nav[id]
              )
            ),
            h(
              'button',
              {
                type: 'button',
                class: `dock-tab${isSecondary || state.bentoMoreOpen ? ' is-active' : ''}`,
                dataset: { test: 'bento-more' },
                onClick: () => {
                  state.bentoMoreOpen = !state.bentoMoreOpen;
                  render();
                },
              },
              state.lang === 'zh' ? '更多 ▾' : 'More ▾'
            )
          )
        ),
        h(
          'div',
          { class: 'bento-dock__right' },
          buildVersionSwitcher(),
          h(
            'button',
            {
              type: 'button',
              class: 'top-btn',
              dataset: { test: 'open-cmdk' },
              onClick: () => {
                state.cmdkOpen = true;
                state.cmdkQuery = '';
                render();
              },
            },
            '⌘K'
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'top-btn',
              dataset: { test: 'toggle-lang' },
              onClick: toggleLang,
            },
            dict.langSwitch
          ),
          h(
            'button',
            {
              type: 'button',
              class: `top-btn${state.inspectorOpen ? ' is-active' : ''}`,
              dataset: { test: 'toggle-inspector' },
              onClick: () => {
                state.inspectorOpen = !state.inspectorOpen;
                render();
                if (state.inspectorOpen) loadInspectorData();
              },
            },
            dict.inspector
          ),
          h(
            'button',
            {
              type: 'button',
              class: 'icon-btn',
              title: dict.settings,
              dataset: { test: 'open-settings' },
              onClick: () => {
                state.settingsOpen = true;
                render();
              },
            },
            '⚙'
          )
        )
      ),
      state.bentoMoreOpen
        ? h(
            'div',
            {
              style: 'max-width:1180px;margin:8px auto 0;display:flex;justify-content:center;',
            },
            h(
              'div',
              {
                class: 'bento-tile',
                style: 'padding:8px 12px;border-radius:999px;display:flex;gap:6px;flex-wrap:wrap;',
              },
              ...ALL_PAGES.filter((p) => !BENTO_DOCK_TABS.includes(p.id)).map((p) =>
                h(
                  'button',
                  {
                    type: 'button',
                    class: `conv-pill-btn${state.page === p.id ? ' is-active' : ''}`,
                    dataset: { nav: p.id },
                    onClick: () => setPage(p.id),
                  },
                  `${p.icon} ${dict.nav[p.id]}`
                )
              )
            )
          )
        : null
    );
  }

  // ---- Chat View ----
  function buildCasesGrid() {
    const dict = t();
    const list = state.cases.length > 0 ? state.cases : dict.fallbackCases;
    return h(
      'div',
      { class: 'cases-grid' },
      ...list.map((c, idx) =>
        h(
          'button',
          {
            type: 'button',
            class: 'case-card',
            dataset: { caseIdx: idx },
            onClick: () => {
              state.composerText = c.prompt || c.title;
              showToast(dict.caseFilled);
              render();
              const ta = root.querySelector('.composer textarea');
              if (ta) {
                ta.focus();
                ta.selectionStart = ta.selectionEnd = ta.value.length;
              }
            },
          },
          h('div', { class: 'case-card__icon' }, c.icon || '⚡'),
          h('div', { class: 'case-card__title' }, c.title),
          h('div', { class: 'case-card__hint' }, dict.caseHint)
        )
      )
    );
  }

  function buildChatView() {
    const dict = t();
    const conv = activeConv();
    const hasMessages = conv.messages.length > 0;

    let bodyNode;
    if (!hasMessages) {
      if (LAYOUT === 'bento') {
        bodyNode = h(
          'div',
          { class: 'container' },
          h(
            'div',
            { class: 'bento-grid' },
            h(
              'div',
              { class: 'bento-hero' },
              h('div', { class: 'hero__eyebrow' }, dict.heroEyebrow),
              h('h1', { class: 'hero__title' }, dict.heroTitle),
              h('p', { class: 'hero__sub' }, dict.heroSub),
              h('div', { style: 'font-size:12px;color:var(--muted);' }, `🛡️ ${dict.honestyNote}`)
            ),
            h(
              'div',
              { class: 'bento-side' },
              h(
                'div',
                { class: 'bento-tile' },
                h(
                  'div',
                  { class: 'bento-tile__title' },
                  h('span', null, dict.bentoStatusTile),
                  h('span', { class: statusDotClass() })
                ),
                h('div', { style: 'font-weight:650;font-size:14px;margin-bottom:4px;' }, statusLabel()),
                h(
                  'div',
                  { style: 'font-size:12px;color:var(--muted);' },
                  state.health && state.health.ok
                    ? state.lang === 'zh'
                      ? `活跃会话：${state.health.activeSessions ?? 0}/${state.health.maxSessions ?? 5} · 浏览器：${state.health.browserAvailable ? '就绪' : '未启用'}`
                      : `Active Sessions: ${state.health.activeSessions ?? 0}/${state.health.maxSessions ?? 5} · Browser: ${state.health.browserAvailable ? 'Ready' : 'Off'}`
                    : dict.statusOffline
                )
              ),
              h(
                'div',
                { class: 'bento-tile' },
                h(
                  'div',
                  { class: 'bento-tile__title' },
                  h('span', null, dict.bentoChatsTile),
                  h(
                    'button',
                    {
                      type: 'button',
                      class: 'pill-btn',
                      dataset: { test: 'new-chat' },
                      onClick: createNewChat,
                    },
                    `＋ ${dict.newChat}`
                  )
                ),
                h(
                  'div',
                  { class: 'conv-pills' },
                  ...state.conversations.slice(0, 5).map((c, idx) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        class: `conv-pill-btn${c.id === state.activeConvId ? ' is-active' : ''}`,
                        dataset: { conv: c.id },
                        onClick: () => selectConversation(c.id),
                      },
                      c.title || `${dict.nav.chat} ${idx + 1}`
                    )
                  )
                )
              )
            )
          ),
          buildCasesGrid()
        );
      } else {
        bodyNode = h(
          'div',
          { class: 'container' },
          h(
            'div',
            { class: 'hero' },
            h('div', { class: 'hero__eyebrow' }, state.appearance === 'night' ? dict.heroEyebrowNight : dict.heroEyebrow),
            h('h1', { class: 'hero__title' }, state.appearance === 'night' ? dict.heroTitleNight : dict.heroTitle),
            h('p', { class: 'hero__sub' }, dict.heroSub),
            buildCasesGrid(),
            h('div', { class: 'honesty-note' }, `🛡️ ${dict.honestyNote}`)
          )
        );
      }
    } else {
      bodyNode = h(
        'div',
        { class: 'container' },
        h(
          'div',
          { class: 'messages' },
          ...conv.messages.map((m) =>
            h(
              'div',
              { class: `msg ${m.role === 'user' ? 'is-user' : 'is-agent'}` },
              h('div', { class: 'msg__meta' }, `${m.role === 'user' ? dict.you : dict.agent} · ${m.time || ''}`),
              h('div', { class: 'msg__bubble' }, m.text)
            )
          )
        )
      );
    }

    const textarea = h('textarea', {
      rows: 2,
      placeholder: dict.placeholder,
      value: state.composerText,
      dataset: { test: 'composer-input' },
      onInput: (ev) => {
        state.composerText = ev.target.value;
        const sendBtn = root.querySelector('[data-test="send-btn"]');
        if (sendBtn && !conv.running) {
          sendBtn.disabled = state.composerText.trim().length === 0;
        }
      },
      onKeydown: (ev) => {
        if (ev.key === 'Enter' && !ev.shiftKey) {
          ev.preventDefault();
          if (!conv.running && state.composerText.trim()) sendMessage();
        }
      },
    });

    const composer = h(
      'div',
      { class: 'composer-wrap' },
      h(
        'div',
        { class: 'composer' },
        textarea,
        h(
          'div',
          { class: 'composer__bar' },
          h(
            'div',
            { class: 'composer__tools' },
            h(
              'button',
              {
                type: 'button',
                class: `pill-btn${state.planMode ? ' is-on' : ''}`,
                dataset: { test: 'plan-toggle' },
                onClick: () => {
                  state.planMode = !state.planMode;
                  showToast(state.planMode ? dict.planOn : dict.planOff);
                  render();
                },
              },
              `🧭 ${dict.planMode}`
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'pill-btn',
                dataset: { test: 'clear-input' },
                onClick: () => {
                  state.composerText = '';
                  render();
                },
              },
              dict.clearInput
            )
          ),
          h(
            'div',
            { class: 'composer__right' },
            h(
              'select',
              {
                class: 'model-select',
                'aria-label': dict.modelLabel,
                dataset: { test: 'model-select' },
                onChange: (ev) => {
                  state.selectedModel = ev.target.value;
                  setStored('mio_model', state.selectedModel);
                  pushLog(`Model switched to ${state.selectedModel}`);
                },
              },
              ...state.models.map((m) =>
                h('option', { value: m.id, selected: m.id === state.selectedModel }, m.label)
              )
            ),
            conv.running
              ? h(
                  'button',
                  {
                    type: 'button',
                    class: 'send-btn is-stop',
                    dataset: { test: 'stop-btn' },
                    onClick: cancelCurrentTask,
                  },
                  dict.stop
                )
              : h(
                  'button',
                  {
                    type: 'button',
                    class: 'send-btn',
                    dataset: { test: 'send-btn' },
                    disabled: state.composerText.trim().length === 0,
                    onClick: sendMessage,
                  },
                  `${dict.send} ↑`
                )
          )
        )
      )
    );

    return h('div', { class: 'stage' }, h('div', { class: 'scroll-area' }, bodyNode), composer);
  }

  // ---- Subpages ----
  function buildPageHead(pageId, onRefresh) {
    const dict = t();
    const meta = dict.pages[pageId] || { title: pageId, sub: '' };
    return h(
      'div',
      { class: 'page-head' },
      h('div', null, h('h2', null, meta.title), h('p', null, meta.sub)),
      onRefresh
        ? h(
            'button',
            {
              type: 'button',
              class: 'btn',
              dataset: { test: `refresh-${pageId}` },
              onClick: () => {
                onRefresh();
                showToast(dict.refreshed);
              },
            },
            `↻ ${dict.refresh}`
          )
        : null
    );
  }

  function buildSearchPage() {
    const dict = t();
    const q = state.searchQuery.trim().toLowerCase();
    const pageMatches = ALL_PAGES.filter((p) => {
      const label = dict.nav[p.id].toLowerCase();
      return !q || label.includes(q) || p.id.includes(q);
    });
    const convMatches = state.conversations.filter((c) => {
      if (!q) return true;
      return (c.title || '').toLowerCase().includes(q) || c.messages.some((m) => m.text.toLowerCase().includes(q));
    });

    return h(
      'div',
      { class: 'stage' },
      h(
        'div',
        { class: 'scroll-area' },
        h(
          'div',
          { class: 'container' },
          buildPageHead('search'),
          h(
            'div',
            { class: 'card' },
            h('input', {
              class: 'field',
              style: 'width:100%;',
              placeholder: dict.searchPlaceholder,
              value: state.searchQuery,
              dataset: { test: 'search-input' },
              onInput: (ev) => {
                state.searchQuery = ev.target.value;
                render();
                const inp = root.querySelector('[data-test="search-input"]');
                if (inp) {
                  inp.focus();
                  inp.selectionStart = inp.selectionEnd = inp.value.length;
                }
              },
            })
          ),
          h(
            'div',
            { class: 'card' },
            h('div', { class: 'card__title' }, dict.navMore),
            ...pageMatches.map((p) =>
              h(
                'div',
                { class: 'list-row' },
                h('div', { class: 'list-row__main' }, h('div', { class: 'list-row__title' }, `${p.icon} ${dict.nav[p.id]}`)),
                h(
                  'button',
                  { type: 'button', class: 'btn', onClick: () => setPage(p.id) },
                  '→'
                )
              )
            )
          ),
          h(
            'div',
            { class: 'card' },
            h('div', { class: 'card__title' }, dict.recentChats),
            convMatches.length === 0
              ? h('div', { class: 'empty-box' }, dict.emptyList)
              : convMatches.map((c, idx) =>
                  h(
                    'div',
                    { class: 'list-row' },
                    h(
                      'div',
                      { class: 'list-row__main' },
                      h('div', { class: 'list-row__title' }, c.title || `${dict.nav.chat} ${idx + 1}`),
                      h('div', { class: 'list-row__sub' }, `${c.messages.length} messages`)
                    ),
                    h('button', { type: 'button', class: 'btn', onClick: () => selectConversation(c.id) }, '→')
                  )
                )
          )
        )
      )
    );
  }

  function buildCrudListPage(pageId, endpoint, fieldsConfig) {
    const dict = t();
    const loading = state.pageLoading[pageId];
    const items = extractArray(state.pageData[pageId]);
    const inputs = {};

    const formRow = h(
      'div',
      { class: 'form-row' },
      ...fieldsConfig.map((f) => {
        const el = h('input', {
          class: 'field',
          placeholder: f.placeholder,
          dataset: { test: `${pageId}-${f.key}` },
        });
        inputs[f.key] = el;
        return el;
      }),
      h(
        'button',
        {
          type: 'button',
          class: 'btn btn--primary',
          dataset: { test: `${pageId}-add` },
          onClick: async () => {
            const payload = {};
            for (const f of fieldsConfig) {
              payload[f.key] = inputs[f.key].value.trim();
            }
            if (fieldsConfig.some((f) => f.required && !payload[f.key])) {
              showToast(dict.reqField);
              return;
            }
            const res = await apiFetch(endpoint, { method: 'POST', body: JSON.stringify(payload) });
            if (res.ok) {
              showToast(dict.addedOk);
              loadPageData(pageId);
            } else {
              showToast(`HTTP ${res.status || 'ERR'}`);
            }
          },
        },
        dict.add
      )
    );

    return h(
      'div',
      { class: 'stage' },
      h(
        'div',
        { class: 'scroll-area' },
        h(
          'div',
          { class: 'container' },
          buildPageHead(pageId, () => loadPageData(pageId)),
          fieldsConfig.length > 0 ? h('div', { class: 'card' }, h('div', { class: 'card__title' }, dict.add), formRow) : null,
          h(
            'div',
            { class: 'card' },
            h('div', { class: 'card__title' }, `${dict.nav[pageId]} (${items.length})`),
            loading
              ? h('div', { class: 'empty-box' }, dict.loading)
              : items.length === 0
              ? h('div', { class: 'empty-box' }, dict.emptyList)
              : items.map((it, idx) => {
                  const itemId = it.id || it.key || it.name || idx;
                  const title = it.name || it.title || it.filename || it.subject || `#${idx + 1}`;
                  const sub = it.url || it.description || it.cron || it.prompt || it.summary || it.path || '';
                  return h(
                    'div',
                    { class: 'list-row' },
                    h(
                      'div',
                      { class: 'list-row__main' },
                      h('div', { class: 'list-row__title' }, String(title)),
                      sub ? h('div', { class: 'list-row__sub' }, String(sub)) : null
                    ),
                    it.id && !it.system
                      ? h(
                          'button',
                          {
                            type: 'button',
                            class: 'btn btn--danger',
                            onClick: async () => {
                              const res = await apiFetch(`${endpoint}/${encodeURIComponent(itemId)}`, { method: 'DELETE' });
                              if (res.ok) {
                                showToast(dict.deletedOk);
                                loadPageData(pageId);
                              }
                            },
                          },
                          dict.delete
                        )
                      : null
                  );
                })
          )
        )
      )
    );
  }

  function buildUsagePage() {
    const dict = t();
    const u = state.pageData.usage || {};
    const health = state.health || {};
    const stats = [
      { label: state.lang === 'zh' ? '运行模式' : 'Engine Mode', val: health.mode || 'local' },
      { label: state.lang === 'zh' ? '活跃会话' : 'Active Sessions', val: `${health.activeSessions ?? 0}/${health.maxSessions ?? 5}` },
      { label: state.lang === 'zh' ? '浏览器引擎' : 'Browser Engine', val: health.browserAvailable ? 'Online' : 'Offline' },
      { label: state.lang === 'zh' ? '累计任务' : 'Total Tasks', val: u.totalTasks ?? u.tasks ?? 0 },
      { label: state.lang === 'zh' ? '累计 Tokens' : 'Total Tokens', val: u.totalTokens ?? u.tokens ?? 0 },
    ];

    return h(
      'div',
      { class: 'stage' },
      h(
        'div',
        { class: 'scroll-area' },
        h(
          'div',
          { class: 'container' },
          buildPageHead('usage', () => loadPageData('usage')),
          h(
            'div',
            { class: 'stats-grid' },
            ...stats.map((s) =>
              h('div', { class: 'stat-card' }, h('div', { class: 'stat-card__label' }, s.label), h('div', { class: 'stat-card__val' }, String(s.val)))
            )
          ),
          h(
            'div',
            { class: 'card' },
            h('div', { class: 'card__title' }, 'Gateway Telemetry'),
            h('pre', { style: 'margin:0;font-family:var(--font-mono);font-size:12px;color:var(--muted);white-space:pre-wrap;' }, JSON.stringify({ health, usage: u }, null, 2))
          )
        )
      )
    );
  }

  function buildTextEditorPage(pageId, endpoint, placeholder) {
    const dict = t();
    const raw = state.pageData[pageId];
    const initialText =
      typeof raw === 'string'
        ? raw
        : raw && typeof raw === 'object'
        ? raw.content || raw.text || raw.markdown || raw.identity || raw.memory || ''
        : '';

    const ta = h('textarea', {
      class: 'field',
      style: 'width:100%;min-height:220px;',
      placeholder,
      value: initialText,
      dataset: { test: `${pageId}-textarea` },
    });

    return h(
      'div',
      { class: 'stage' },
      h(
        'div',
        { class: 'scroll-area' },
        h(
          'div',
          { class: 'container' },
          buildPageHead(pageId, () => loadPageData(pageId)),
          h(
            'div',
            { class: 'card' },
            ta,
            h(
              'div',
              { style: 'margin-top:12px;display:flex;justify-content:flex-end;' },
              h(
                'button',
                {
                  type: 'button',
                  class: 'btn btn--primary',
                  dataset: { test: `${pageId}-save` },
                  onClick: async () => {
                    const content = ta.value;
                    const res = await apiFetch(endpoint, {
                      method: 'PUT',
                      body: JSON.stringify({ content, text: content }),
                    });
                    if (res.ok) {
                      state.pageData[pageId] = { content };
                      showToast(dict.savedOk);
                    } else {
                      showToast(`HTTP ${res.status || 'ERR'}`);
                    }
                  },
                },
                dict.save
              )
            )
          )
        )
      )
    );
  }

  function buildCurrentStage() {
    const dict = t();
    switch (state.page) {
      case 'chat':
        return buildChatView();
      case 'search':
        return buildSearchPage();
      case 'connectors':
        return buildCrudListPage('connectors', '/api/mirror/connectors', [
          { key: 'name', placeholder: dict.forms.connName, required: true },
          { key: 'url', placeholder: dict.forms.connUrl, required: true },
        ]);
      case 'skills':
        return buildCrudListPage('skills', '/api/mirror/skills', [
          { key: 'name', placeholder: dict.forms.skillName, required: true },
          { key: 'description', placeholder: dict.forms.skillDesc, required: false },
        ]);
      case 'scheduled':
        return buildCrudListPage('scheduled', '/api/mirror/scheduled', [
          { key: 'name', placeholder: dict.forms.schedName, required: true },
          { key: 'cron', placeholder: dict.forms.schedCron, required: false },
          { key: 'prompt', placeholder: dict.forms.schedPrompt, required: true },
        ]);
      case 'library':
        return buildCrudListPage('library', '/api/mirror/library', []);
      case 'goals':
        return buildCrudListPage('goals', '/api/mirror/goals', [
          { key: 'title', placeholder: dict.forms.goalTitle, required: true },
          { key: 'description', placeholder: dict.forms.goalDesc, required: false },
        ]);
      case 'inbox':
        return buildCrudListPage('inbox', '/api/mirror/inbox', []);
      case 'usage':
        return buildUsagePage();
      case 'identity':
        return buildTextEditorPage('identity', '/api/mirror/identity', dict.forms.identityPlaceholder);
      case 'memory':
        return buildTextEditorPage('memory', '/api/mirror/memory', dict.forms.memoryPlaceholder);
      default:
        return buildChatView();
    }
  }

  // ---- Right Inspector ----
  function buildInspector() {
    const dict = t();
    let content;
    if (state.inspectorTab === 'live') {
      content = [
        h(
          'div',
          { class: 'card', style: 'margin-bottom:0;' },
          h(
            'div',
            { class: 'card__title' },
            h('span', null, dict.engineCard),
            h(
              'button',
              {
                type: 'button',
                class: 'pill-btn',
                dataset: { test: 'inspector-refresh' },
                onClick: () => {
                  loadInspectorData();
                  showToast(dict.refreshed);
                },
              },
              dict.refresh
            )
          ),
          h(
            'div',
            { style: 'font-size:12.5px;color:var(--muted);display:flex;flex-direction:column;gap:4px;' },
            h('div', null, `${state.lang === 'zh' ? '状态' : 'Status'}：${statusLabel()}`),
            h('div', null, `${state.lang === 'zh' ? '模型' : 'Model'}：${state.selectedModel}`),
            h('div', null, `${state.lang === 'zh' ? '用户' : 'User'}：${state.userId}`)
          )
        ),
        h('div', { style: 'font-size:11.5px;font-weight:650;color:var(--muted);margin-top:4px;' }, dict.activityLog),
        ...(state.logs.length === 0
          ? [h('div', { class: 'empty-box' }, dict.emptyList)]
          : state.logs.slice(0, 12).map((l) =>
              h('div', { class: 'log-row' }, h('div', { class: 'log-row__time' }, l.time), h('div', null, l.msg))
            )),
      ];
    } else if (state.inspectorTab === 'docs') {
      content =
        state.docs.length === 0
          ? [h('div', { class: 'empty-box' }, dict.emptyDocs)]
          : state.docs.map((d, i) =>
              h('div', { class: 'log-row' }, h('div', { class: 'list-row__title' }, d.title || d.name || `Doc ${i + 1}`))
            );
    } else {
      content =
        state.approvals.length === 0
          ? [h('div', { class: 'empty-box' }, dict.emptyApprovals)]
          : state.approvals.map((a, i) =>
              h('div', { class: 'log-row' }, h('div', { class: 'list-row__title' }, a.action || a.summary || `Approval ${i + 1}`))
            );
    }

    return h(
      'aside',
      { class: 'inspector', 'aria-label': dict.inspector },
      h(
        'div',
        { class: 'inspector__head' },
        h('span', null, dict.inspector),
        h(
          'button',
          {
            type: 'button',
            class: 'icon-btn',
            title: dict.close,
            dataset: { test: 'inspector-close' },
            onClick: () => {
              state.inspectorOpen = false;
              render();
            },
          },
          '×'
        )
      ),
      h(
        'div',
        { class: 'inspector__tabs' },
        ...['live', 'docs', 'approvals'].map((tabId) =>
          h(
            'button',
            {
              type: 'button',
              class: `tab-btn${state.inspectorTab === tabId ? ' is-active' : ''}`,
              dataset: { inspectorTab: tabId },
              onClick: () => {
                state.inspectorTab = tabId;
                render();
                loadInspectorData();
              },
            },
            dict.tabs[tabId]
          )
        )
      ),
      h('div', { class: 'inspector__body' }, ...content)
    );
  }

  // ---- Modals (Cmd+K & Settings) ----
  function buildCmdkModal() {
    if (!state.cmdkOpen) return null;
    const dict = t();
    const q = state.cmdkQuery.trim().toLowerCase();
    const actions = [
      { label: `＋ ${dict.newChat}`, hint: 'Chat', run: () => { state.cmdkOpen = false; createNewChat(); } },
      { label: `${state.appearance === 'night' ? dict.toggleToDay : dict.toggleToNight} · ${dict.appearanceLabel}`, hint: 'Theme', run: () => { state.cmdkOpen = false; toggleAppearance(); } },
      { label: `🌐 ${dict.langLabel}: ${dict.langSwitch}`, hint: 'Lang', run: () => { state.cmdkOpen = false; toggleLang(); } },
      { label: `⚙ ${dict.settings}`, hint: 'Modal', run: () => { state.cmdkOpen = false; state.settingsOpen = true; render(); } },
      ...ALL_PAGES.map((p) => ({
        label: `${p.icon} ${dict.nav[p.id]}`,
        hint: p.id,
        run: () => {
          state.cmdkOpen = false;
          setPage(p.id);
        },
      })),
    ].filter((a) => !q || a.label.toLowerCase().includes(q) || a.hint.toLowerCase().includes(q));

    return h(
      'div',
      {
        class: 'modal-backdrop',
        onClick: (ev) => {
          if (ev.target === ev.currentTarget) {
            state.cmdkOpen = false;
            render();
          }
        },
      },
      h(
        'div',
        { class: 'modal', role: 'dialog', 'aria-label': dict.cmdkTitle },
        h(
          'div',
          { class: 'modal__head' },
          h('span', null, dict.cmdkTitle),
          h(
            'button',
            {
              type: 'button',
              class: 'icon-btn',
              dataset: { test: 'cmdk-close' },
              onClick: () => {
                state.cmdkOpen = false;
                render();
              },
            },
            '×'
          )
        ),
        h(
          'div',
          { class: 'modal__body' },
          h('input', {
            class: 'field',
            style: 'width:100%;',
            placeholder: dict.cmdkPlaceholder,
            value: state.cmdkQuery,
            dataset: { test: 'cmdk-input' },
            onInput: (ev) => {
              state.cmdkQuery = ev.target.value;
              render();
              const inp = root.querySelector('[data-test="cmdk-input"]');
              if (inp) {
                inp.focus();
                inp.selectionStart = inp.selectionEnd = inp.value.length;
              }
            },
          }),
          ...actions.map((a) =>
            h(
              'button',
              { type: 'button', class: 'cmdk-item', onClick: a.run },
              h('span', null, a.label),
              h('span', { style: 'font-size:11px;color:var(--muted);' }, a.hint)
            )
          )
        )
      )
    );
  }

  function buildSettingsModal() {
    if (!state.settingsOpen) return null;
    const dict = t();
    const uidInput = h('input', { class: 'field', value: state.userId, dataset: { test: 'settings-userid' } });
    return h(
      'div',
      {
        class: 'modal-backdrop',
        onClick: (ev) => {
          if (ev.target === ev.currentTarget) {
            state.settingsOpen = false;
            render();
          }
        },
      },
      h(
        'div',
        { class: 'modal', role: 'dialog', 'aria-label': dict.settingsTitle },
        h(
          'div',
          { class: 'modal__head' },
          h('span', null, dict.settingsTitle),
          h(
            'button',
            {
              type: 'button',
              class: 'icon-btn',
              dataset: { test: 'settings-close' },
              onClick: () => {
                state.settingsOpen = false;
                render();
              },
            },
            '×'
          )
        ),
        h(
          'div',
          { class: 'modal__body' },
          h('div', null, h('div', { style: 'font-size:12px;color:var(--muted);margin-bottom:6px;' }, dict.userIdLabel), uidInput),
          h(
            'div',
            { style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;' },
            h('span', { style: 'font-size:13px;' }, dict.appearanceLabel),
            h(
              'button',
              { type: 'button', class: 'btn', dataset: { test: 'settings-theme' }, onClick: toggleAppearance },
              state.appearance === 'night' ? dict.toggleToDay : dict.toggleToNight
            )
          ),
          h(
            'div',
            { style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;' },
            h('span', { style: 'font-size:13px;' }, dict.langLabel),
            h(
              'button',
              { type: 'button', class: 'btn', dataset: { test: 'settings-lang' }, onClick: toggleLang },
              state.lang === 'zh' ? '中文 → English' : 'English → 中文'
            )
          ),
          h(
            'div',
            { style: 'display:flex;align-items:center;justify-content:space-between;gap:10px;padding-top:8px;border-top:1px solid var(--border);' },
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn--danger',
                dataset: { test: 'settings-clear-chats' },
                onClick: () => {
                  state.conversations = [{ id: makeId('conv'), title: '', messages: [] }];
                  state.activeConvId = state.conversations[0].id;
                  saveConvs();
                  showToast(dict.deletedOk);
                  render();
                },
              },
              dict.clearChats
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'btn btn--primary',
                dataset: { test: 'settings-save' },
                onClick: () => {
                  const v = uidInput.value.trim();
                  if (v) {
                    state.userId = v;
                    setStored('mio_user_id', v);
                  }
                  state.settingsOpen = false;
                  showToast(dict.savedOk);
                  render();
                },
              },
              dict.save
            )
          )
        )
      )
    );
  }

  // ---- Main Render ----
  function render() {
    const shellClasses = ['shell'];
    if (state.sidebarCollapsed) shellClasses.push('sidebar-collapsed');
    if (state.mobileSidebarOpen) shellClasses.push('mobile-sidebar-open');
    if (state.inspectorOpen) shellClasses.push('inspector-open');

    const shell = h(
      'div',
      { class: shellClasses.join(' ') },
      LAYOUT === 'bento' ? null : buildSidebar(),
      h(
        'main',
        { class: 'main' },
        LAYOUT === 'bento' ? buildBentoDock() : buildTopbar(),
        buildCurrentStage()
      ),
      buildInspector()
    );

    const frag = document.createDocumentFragment();
    frag.appendChild(shell);
    if (state.mobileSidebarOpen && LAYOUT !== 'bento') {
      frag.appendChild(
        h('div', {
          class: 'mobile-backdrop',
          dataset: { test: 'mobile-backdrop' },
          onClick: () => {
            state.mobileSidebarOpen = false;
            render();
          },
        })
      );
    }
    const cmdk = buildCmdkModal();
    if (cmdk) frag.appendChild(cmdk);
    const settings = buildSettingsModal();
    if (settings) frag.appendChild(settings);

    root.replaceChildren(frag);
  }

  // ---- Keyboard Shortcuts ----
  window.addEventListener('keydown', (ev) => {
    if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === 'k') {
      ev.preventDefault();
      state.cmdkOpen = !state.cmdkOpen;
      state.cmdkQuery = '';
      render();
    } else if (ev.key === 'Escape') {
      if (state.cmdkOpen || state.settingsOpen || state.mobileSidebarOpen || state.bentoMoreOpen) {
        state.cmdkOpen = false;
        state.settingsOpen = false;
        state.mobileSidebarOpen = false;
        state.bentoMoreOpen = false;
        render();
      }
    }
  });

  // ---- Boot ----
  applyAppearance();
  document.documentElement.lang = state.lang === 'zh' ? 'zh-CN' : 'en';
  render();
  loadBootstrap();
})();
