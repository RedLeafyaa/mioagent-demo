function _uiLang() {
  try {
    const l = (typeof document !== 'undefined' && document.documentElement?.lang)
      || (typeof localStorage !== 'undefined' && (localStorage.getItem('mio.lang') || localStorage.getItem('mio_lang')))
      || 'en';
    if (String(l).toLowerCase().startsWith('zh')) return 'zh-CN';
    return 'en';
  } catch { return 'en'; }
}
function _errText(key) {
  const l = _uiLang();
  const dict = {
    invalidResp: { en: 'Service temporarily unavailable. Please try again.', 'zh-CN': '服务响应异常，请稍后重试。', 'zh-TW': '伺服器回應異常，請稍後重試。' },
    opFailed: { en: 'Operation failed. Please try again.', 'zh-CN': '操作失败，请稍后重试。', 'zh-TW': '操作失敗，請稍後重試。' },
    reqFailed: { en: 'Request failed. Please try again.', 'zh-CN': '请求失败，请稍后重试。', 'zh-TW': '請求失敗，請稍後重試。' },
  };
  return (dict[key] && dict[key][l]) || dict[key]?.en || 'Request failed.';
}

/* ==========================================================================
   MioAgent — REST client for /api/cases and /api/mirror/*
   Same-origin only. The optional account login token lives in sessionStorage
   (see state/identity.js) and is attached as X-Session-Token by
   identity.headers(); explicit per-session browser tokens are passed as
   Authorization: Bearer by the session methods below.
   ========================================================================== */

export class ApiError extends Error {
  constructor(message, { status = 0, code = 'REQUEST_FAILED', payload = null, cause = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.code = code;
    this.payload = payload;
    this.cause = cause;
  }
}

function fallbackMessage(status, code) {
  if (status === 401) return '未授权：访问令牌无效或已过期。';
  if (status === 403) return '请求被拒绝（403）。';
  if (status === 404) return '请求的资源不存在（404）。';
  if (status === 409) return '该操作已被处理过（409）。';
  if (status === 400) return '请求参数无效（400）。';
  if (status === 413) return '文件超过上传大小或空间配额限制（413）。';
  if (status === 429) return '请求过于频繁，请稍后再试（429）。';
  if (status === 503) return '服务暂时不可用（503）。';
  if (status >= 500) return '服务暂时开小差了，请稍后重试。';
  return '请求失败，请稍后重试。';
}

async function readResponsePayload(response) {
  let text = '';
  try {
    text = await response.text();
  } catch {
    text = '';
  }
  let payload = null;
  if (text) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = null;
    }
  }
  return { text, payload };
}

/** Build the ApiError for a non-OK response, preserving payload/code. */
function errorFromResponse(response, { text, payload }) {
  const code =
    payload && typeof payload.error === 'string' && payload.error
      ? payload.error
      : `HTTP_${response.status}`;
  const message =
    payload && typeof payload.message === 'string' && payload.message
      ? payload.message
      : fallbackMessage(response.status, code);
  // v3.5d/v87-auth: a password-protected account needs a login, and a
  // REQUIRE_LOGIN account with no password yet needs a password setup. Keep
  // the payload (including hint/setupRequired) so app.js can route to the
  // right sheet and show an actionable message.
  if (response.status === 401 && code === 'LOGIN_REQUIRED') {
    const setupRequired =
      (payload && payload.hint === 'SET_PASSWORD_REQUIRED') ||
      (payload && payload.setupRequired === true);
    const friendly = message && message !== '此账号需要登录'
      ? message
      : setupRequired
        ? '此账号尚未设置密码，请先设置账号密码后再试。'
        : '此账号需要登录，请输入密码后再试。';
    throw new ApiError(friendly, { status: 401, code: 'LOGIN_REQUIRED', payload });
  }
  throw new ApiError(message, {
    status: response.status,
    code,
    payload,
  });
}

/** Extract a filename from Content-Disposition (filename* preferred). */
function filenameFromContentDisposition(value) {
  if (typeof value !== 'string' || !value) return '';
  const extended = /filename\*\s*=\s*([^']*)'[^']*'([^;]+)/i.exec(value);
  if (extended) {
    try {
      return decodeURIComponent(extended[2].trim().replace(/^"|"$/g, ''));
    } catch { /* fall through to filename */ }
  }
  const plain = /filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;]+)/i.exec(value);
  if (plain) return (plain[1] || plain[2] || '').trim();
  return '';
}

function basenameOfPath(relPath) {
  const raw = String(relPath || '').replace(/\\/g, '/');
  const base = raw.slice(raw.lastIndexOf('/') + 1);
  return base && base !== '.' && base !== '..' ? base : '';
}

/**
 * v3.2 sandbox UI bridge (tool-level, agent-decided).
 *
 * Architecture correction: the front-end does NOT request a sandbox for every
 * message. createTask() defaults to sandboxMode:'auto' and the agent decides
 * on its own whether to call browser_session_open. Only when the agent actually
 * needs a browser does the backend broadcast `sandbox.request` over WS; the
 * approval card registers here and renders on that event. WS `sandbox.*`
 * events are forwarded into the generic sandbox event bus below.
 *
 * The legacy `onSandboxRequest` helper is kept only for backwards
 * compatibility with the retired task-level `ask` flow; the default UI path
 * never triggers it.
 */
let sandboxRequestHandler = null;
export function onSandboxRequest(handler) {
  sandboxRequestHandler = typeof handler === 'function' ? handler : null;
  return () => {
    if (sandboxRequestHandler === handler) sandboxRequestHandler = null;
  };
}

// Generic sandbox lifecycle bus (sandbox.request / ready / idle / denied /
// release). The approval card, browser viewport and app orchestrator all
// subscribe here. WS `sandbox.*` messages and the local release hook emit into
// this bus so a tool-level request can be surfaced without changing createTask.
// This also keeps the on-demand browser card in sync with the sandbox TTL.
const sandboxEventHandlers = new Set();
export function onSandboxEvent(handler) {
  if (typeof handler !== 'function') return () => {};
  sandboxEventHandlers.add(handler);
  return () => sandboxEventHandlers.delete(handler);
}
export function emitSandboxEvent(event) {
  for (const handler of [...sandboxEventHandlers]) {
    try { handler(event); } catch { /* a broken listener must not break the flow */ }
  }
}

// Minimal decoupled hook for the app orchestrator (owned by another agent) to
// signal task completion. Calling window.__MUSE_SANDBOX_RELEASE__() on a final
// agent.phase hides/unmounts the on-demand browser viewport.
if (typeof window !== 'undefined') {
  window.__MUSE_SANDBOX_RELEASE__ = function releaseSandbox() {
    emitSandboxEvent({ type: 'sandbox.release' });
  };
}

export function createApiClient({
  baseUrl = '',
  fetchImpl = (...args) => globalThis.fetch(...args),
  timeoutMs = 15000,
  identity = null,
} = {}) {
  async function request(path, { method = 'GET', body, token, signal, timeoutMs: customTimeout } = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    }, Number.isFinite(customTimeout) ? customTimeout : timeoutMs);

    const onAbort = () => {
      try {
        controller.abort();
      } catch {
        /* ignore */
      }
    };
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    try {
      const headers = { Accept: 'application/json', 'X-Accept-Language': _uiLang() };
      if (body !== undefined) headers['Content-Type'] = 'application/json';
      if (token) headers.Authorization = `Bearer ${token}`;
      // v3.0 multi-user isolation: every API call carries the active user id.
      if (identity && typeof identity.headers === 'function') {
        for (const [key, value] of Object.entries(identity.headers())) {
          if (key && value) headers[key] = String(value);
        }
      }

      let response;
      try {
        response = await fetchImpl(`${baseUrl}${path}`, {
          method,
          headers,
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: controller.signal,
          credentials: 'same-origin',
          cache: 'no-store',
        });
      } catch (error) {
        if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
          throw new ApiError('请求超时，请稍后重试。', { code: 'TIMEOUT', cause: error });
        }
        throw new ApiError(
          '网络连接失败，请稍后重试。',
          { code: 'NETWORK_ERROR', cause: error },
        );
      }

      const { text, payload } = await readResponsePayload(response);

      if (!response.ok) {
        errorFromResponse(response, { text, payload });
      }

      if (payload === null) {
        if (text) {
          throw new ApiError(_errText('invalidResp'), {
            status: response.status,
            code: 'INVALID_RESPONSE',
          });
        }
        return {};
      }
      return payload;
    } finally {
      clearTimeout(timeout);
      if (signal) signal.removeEventListener('abort', onAbort);
    }
  }

  const sessionPath = (sessionId, suffix = '') =>
    `/api/mirror/sessions/${encodeURIComponent(sessionId)}${suffix}`;

  function xhrPostJson(path, body, { onProgress, signal, timeoutMs: customTimeout = 120000 } = {}) {
    if (typeof XMLHttpRequest !== 'function' || (typeof onProgress !== 'function' && !signal)) {
      return request(path, { method: 'POST', body, signal, timeoutMs: customTimeout });
    }
    return new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        return reject(new ApiError('已取消上传', { code: 'ABORTED' }));
      }
      const xhr = new XMLHttpRequest();
      let settled = false;
      const cleanup = () => {
        if (signal && onAbort) {
          try { signal.removeEventListener('abort', onAbort); } catch { /* ignore */ }
        }
      };
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn(val);
      };
      const onAbort = () => {
        try { xhr.abort(); } catch { /* ignore */ }
        done(reject, new ApiError('已取消上传', { code: 'ABORTED' }));
      };
      if (signal && typeof signal.addEventListener === 'function') {
        signal.addEventListener('abort', onAbort, { once: true });
      }
      xhr.open('POST', `${baseUrl}${path}`, true);
      xhr.withCredentials = true;
      xhr.timeout = Number.isFinite(customTimeout) ? customTimeout : 120000;
      xhr.setRequestHeader('Accept', 'application/json');
      xhr.setRequestHeader('Content-Type', 'application/json');
      xhr.setRequestHeader('X-Accept-Language', _uiLang());
      if (identity && typeof identity.headers === 'function') {
        for (const [key, value] of Object.entries(identity.headers())) {
          if (key && value) xhr.setRequestHeader(key, String(value));
        }
      }
      if (typeof onProgress === 'function' && xhr.upload && typeof xhr.upload.addEventListener === 'function') {
        xhr.upload.addEventListener('progress', (ev) => {
          const loaded = Number(ev.loaded || 0);
          const total = Number(ev.total || 0);
          const percent = total > 0 ? Math.min(99, Math.round((loaded / total) * 100)) : 50;
          try { onProgress({ loaded, total, percent }); } catch { /* ignore */ }
        });
      }
      xhr.addEventListener('abort', () => done(reject, new ApiError('已取消上传', { code: 'ABORTED' })));
      xhr.addEventListener('load', () => {
        if (typeof onProgress === 'function') {
          try { onProgress({ loaded: 1, total: 1, percent: 100 }); } catch { /* ignore */ }
        }
        const text = typeof xhr.responseText === 'string' ? xhr.responseText : '';
        let payload = null;
        if (text) {
          try { payload = JSON.parse(text); } catch { payload = null; }
        }
        if (xhr.status >= 200 && xhr.status < 300) {
          done(resolve, payload !== null ? payload : {});
        } else {
          const code = payload && typeof payload.error === 'string' && payload.error ? payload.error : `HTTP_${xhr.status}`;
          const message = payload && typeof payload.message === 'string' && payload.message ? payload.message : fallbackMessage(xhr.status, code);
          done(reject, new ApiError(message, { status: xhr.status, code, payload }));
        }
      });
      xhr.addEventListener('timeout', () => done(reject, new ApiError('上传超时，请稍后重试或选择更小的文件。', { code: 'TIMEOUT' })));
      xhr.addEventListener('error', () => done(reject, new ApiError('网络连接失败，请稍后重试。', { code: 'NETWORK_ERROR' })));
      xhr.send(JSON.stringify(body));
    });
  }

  const apiMethods = {
    request,

    // v3.5d — optional account password login. The token is stored by the
    // caller in sessionStorage via identity.setSessionToken() and then sent as
    // X-Session-Token by identity.headers().
    registerAccount(userId, password) {
      return request('/api/auth/register', { method: 'POST', body: { userId, password } });
    },

    loginAccount(userId, password) {
      return request('/api/auth/login', { method: 'POST', body: { userId, password } });
    },

    getHealth() {
      return request('/api/mirror/health');
    },

    getCases() {
      return request('/api/cases');
    },

    getSessions() {
      return request('/api/mirror/sessions');
    },

    createSession(body) {
      return request('/api/mirror/sessions', { method: 'POST', body, timeoutMs: 45000 });
    },

    renewToken(sessionId, token) {
      return request(sessionPath(sessionId, '/token'), { method: 'POST', token });
    },

    navigate(sessionId, url, token) {
      return request(sessionPath(sessionId, '/navigate'), {
        method: 'POST',
        token,
        body: { url },
        timeoutMs: 45000,
      });
    },

    // v42-tabs: whole-browser tab management. list=all open page targets,
    // activate=switch the live view to a tab, new/close=create/destroy tabs.
    listTabs(sessionId, token) {
      return request(sessionPath(sessionId, '/tabs'), { token });
    },

    activateTab(sessionId, targetId, token) {
      return request(sessionPath(sessionId, '/tabs/activate'), {
        method: 'POST',
        token,
        body: { targetId },
      });
    },

    createTab(sessionId, url, token) {
      return request(sessionPath(sessionId, '/tabs'), {
        method: 'POST',
        token,
        body: { url: url || 'about:blank' },
        timeoutMs: 45000,
      });
    },

    closeTab(sessionId, targetId, token) {
      return request(sessionPath(sessionId, '/tabs/' + encodeURIComponent(targetId)), {
        method: 'DELETE',
        token,
      });
    },

    closeSession(sessionId, token) {
      return this.destroySession(sessionId, token);
    },

    destroySession(sessionId, token) {
      return request(sessionPath(sessionId), { method: 'DELETE', token });
    },

    setControl(sessionId, owner, note, token) {
      const body = { owner };
      if (note) body.note = note;
      return request(sessionPath(sessionId, '/control'), { method: 'POST', token, body });
    },

    navAction(sessionId, action, token) {
      return request(sessionPath(sessionId, '/nav'), {
        method: 'POST',
        token,
        body: { action },
      });
    },

    getSessionState(sessionId, token) {
      return request(sessionPath(sessionId, '/state'), { token });
    },

    sendInput(sessionId, payload, token) {
      return request(sessionPath(sessionId, '/input'), {
        method: 'POST',
        token,
        body: payload,
      });
    },

    decideApproval(approvalId, body) {
      return request(`/api/mirror/approvals/${encodeURIComponent(approvalId)}`, {
        method: 'POST',
        body,
      });
    },

    compactConversation(body = {}) {
      return request('/api/mirror/compaction', { method: 'POST', body, timeoutMs: 60000 });
    },

    // v5.3 — context lens preview: what the next task will inject.
    previewContext(body = {}) {
      return request('/api/mirror/context/preview', {
        method: 'POST',
        body: body && typeof body === 'object' ? body : {},
      });
    },

    createTask(body) {
      // v3.2 architecture correction: the AGENT decides whether a browser sandbox
      // is needed. The UI must NOT unconditionally request one. Default to
      // `auto` so a plain chat ("hi") starts the agent directly with no sandbox
      // and no approval card. A tool-level gate is raised only if the agent
      // actually calls browser_session_open (backend emits `sandbox.request`).
      // Direct HTTP callers can still override by passing their own sandboxMode.
      const payload = { sandboxMode: 'auto', ...(body && typeof body === 'object' ? body : {}) };
      // v5.3 — Plan Mode draft is the only supported plan mode; default tasks
      // keep their existing behavior (no planMode field is sent at all).
      if (payload.planMode !== 'draft') delete payload.planMode;
      return request('/api/mirror/tasks', {
        method: 'POST',
        body: payload,
      });
    },

    // v3.2 tool-level sandbox: a dedicated control channel is required because
    // sandbox.request fires mid-task, before any browser session (and therefore
    // before any /ws/mirror/:sessionId socket) exists. Token is short-lived and
    // carried in the WS path; the browser client must never persist it.
    createSandboxControl() {
      return request('/api/mirror/sandbox/control', { method: 'POST', body: {} });
    },

    getSandboxRequest(requestId) {
      return request(`/api/mirror/sandbox/${encodeURIComponent(requestId)}`);
    },

    // v61: pull fallback for the approval card. The pending request is normally
    // pushed over WS; this lists still-pending requests for the active
    // conversation so the UI can recover a card whose broadcast was missed.
    listPendingSandboxRequests(conversationId) {
      const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
      return request(`/api/mirror/sandbox/pending${query}`);
    },

    approveSandbox(requestId, body = {}) {
      return request(`/api/mirror/sandbox/${encodeURIComponent(requestId)}/approve`, {
        method: 'POST',
        body,
      });
    },

    denySandbox(requestId, body = {}) {
      return request(`/api/mirror/sandbox/${encodeURIComponent(requestId)}/deny`, {
        method: 'POST',
        body,
      });
    },

    // v3.4: real stop button + conversation task sync + per-user connectors.
    cancelAgent(taskId, conversationId) {
      return request('/api/mirror/agent/cancel', { method: 'POST', body: { taskId, ...(conversationId ? { conversationId } : {}) } });
    },

    cancelSubagent(subConvId) {
      return request(`/api/mirror/subagents/${encodeURIComponent(String(subConvId || ''))}/cancel`, { method: 'POST', body: {} });
    },

    updateQuotaConfig(body) {
      return request('/api/mirror/quota/config', { method: 'POST', body: body || {} });
    },

    listTasks(conversationId) {
      const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
      return request(`/api/mirror/tasks${query}`);
    },

    // v88-ui-trace — task-level observability (spans + metrics + failure
    // attribution; see OBSERVABILITY.md). All three go through request() so
    // the identity headers and LOGIN_REQUIRED handling apply.
    getTaskTrace(taskId) {
      return request(`/api/mirror/tasks/${encodeURIComponent(String(taskId ?? ''))}/trace`);
    },

    listTraces({ limit } = {}) {
      const params = new URLSearchParams();
      if (limit !== undefined && limit !== null && String(limit) !== '') {
        params.set('limit', String(limit));
      }
      const query = params.toString() ? `?${params.toString()}` : '';
      return request(`/api/mirror/traces${query}`);
    },

    getTraceStats() {
      return request('/api/mirror/traces/stats');
    },

    getConnectors() {
      return request('/api/mirror/connectors');
    },

    addConnector(body) {
      return request('/api/mirror/connectors', { method: 'POST', body, timeoutMs: 35000 });
    },

    updateConnector(id, body) {
      return request(`/api/mirror/connectors/${encodeURIComponent(id)}`, { method: 'PATCH', body });
    },

    probeConnector(id) {
      return request(`/api/mirror/connectors/${encodeURIComponent(id)}/probe`, { method: 'POST', timeoutMs: 35000 });
    },

    removeConnector(id) {
      return request(`/api/mirror/connectors/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // v3.5 — personal memory (tenant + user scoped, structured brief/full + non-vector RAG)
    getMemory() {
      return request('/api/mirror/memory');
    },

    saveMemory(body) {
      return request('/api/mirror/memory', { method: 'PUT', body });
    },

    addMemoryItem(payload) {
      const body = typeof payload === 'string' ? { text: payload } : (payload || {});
      return request('/api/mirror/memory/items', { method: 'POST', body });
    },

    updateMemoryItem(id, body) {
      return request(`/api/mirror/memory/items/${encodeURIComponent(id)}`, { method: 'PUT', body });
    },

    searchMemory(q, limit = 8) {
      return request('/api/mirror/memory/search', { method: 'POST', body: { q: String(q || ''), limit } });
    },

    deleteMemoryItem(id) {
      return request(`/api/mirror/memory/items/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // v3.5 — shared public skills
    listSkills() {
      return request('/api/mirror/skills');
    },

    previewSkillUrl(url) {
      return request('/api/mirror/skills/preview-url', { method: 'POST', body: { url }, timeoutMs: 25000 });
    },

    addSkill(body) {
      return request('/api/mirror/skills', { method: 'POST', body, timeoutMs: 25000 });
    },

    toggleSkill(id, enabled) {
      return request(`/api/mirror/skills/${encodeURIComponent(id)}/toggle`, { method: 'POST', body: { enabled: Boolean(enabled) } });
    },

    updateSkill(id, body) {
      return request(`/api/mirror/skills/${encodeURIComponent(id)}`, { method: 'PUT', body });
    },

    checkSkillUpdate(id, { apply = false } = {}) {
      return request(`/api/mirror/skills/${encodeURIComponent(id)}/check-update`, {
        method: 'POST',
        body: { apply: Boolean(apply) },
        timeoutMs: 25000,
      });
    },

    checkAllSkillUpdates() {
      return request('/api/mirror/skills/check-updates', { method: 'POST', body: {}, timeoutMs: 35000 });
    },

    removeSkill(id) {
      return request(`/api/mirror/skills/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // v3.5 — scheduler
    listScheduled() {
      return request('/api/mirror/scheduled');
    },

    addScheduled(body) {
      return request('/api/mirror/scheduled', { method: 'POST', body });
    },

    updateScheduled(id, body) {
      return request(`/api/mirror/scheduled/${encodeURIComponent(id)}`, { method: 'PUT', body });
    },

    unbindScheduledConversation(conversationId) {
      return request('/api/mirror/scheduled/unbind-conversation', { method: 'POST', body: { conversationId } });
    },

    removeScheduled(id) {
      return request(`/api/mirror/scheduled/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    toggleScheduled(id, enabled) {
      return request(`/api/mirror/scheduled/${encodeURIComponent(id)}/toggle`, {
        method: 'POST',
        body: { enabled },
      });
    },

    runScheduled(id) {
      return request(`/api/mirror/scheduled/${encodeURIComponent(id)}/run`, {
        method: 'POST',
        body: {},
      });
    },

    getPreferences() {
      return request('/api/mirror/preferences');
    },

    savePreferences(body) {
      return request('/api/mirror/preferences', { method: 'PUT', body });
    },

    listBrowserSessions() {
      return request('/api/v4/browser/sessions');
    },

    deleteBrowserSession(sessionId) {
      return request(`/api/v4/browser/sessions/${encodeURIComponent(sessionId)}`, { method: 'DELETE' });
    },

    deleteBrowserSlot(sessionId, convId) {
      return request(`/api/v4/browser/sessions/${encodeURIComponent(sessionId)}/slots/${encodeURIComponent(convId)}`, { method: 'DELETE' });
    },

    // v3.5 — library
    listLibrary(kind) {
      const query = kind ? `?kind=${encodeURIComponent(kind)}` : '';
      return request(`/api/mirror/library${query}`);
    },

    addLibrary(body) {
      return request('/api/mirror/library', { method: 'POST', body });
    },

    updateLibrary(id, body) {
      return request(`/api/mirror/library/${encodeURIComponent(id)}`, { method: 'PUT', body });
    },

    removeLibrary(id) {
      return request(`/api/mirror/library/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // v4.8 — personal knowledge index (cross-conversation search / read)
    searchKnowledge(q, limit = 10) {
      const body = { q: String(q ?? '') };
      if (limit !== undefined && limit !== null) body.limit = limit;
      return request('/api/mirror/knowledge/search', { method: 'POST', body });
    },

    readKnowledge(sourceId, { maxChars = 4000, offset = 0 } = {}) {
      const params = new URLSearchParams();
      params.set('sourceId', String(sourceId ?? ''));
      if (maxChars !== undefined && maxChars !== null) params.set('maxChars', String(maxChars));
      if (offset !== undefined && offset !== null) params.set('offset', String(offset));
      return request(`/api/mirror/knowledge/read?${params.toString()}`);
    },

    // v73: knowledgeStats() removed — no UI caller. The gateway route
    // GET /api/mirror/knowledge/stats remains for scripts/tests and can be
    // reached through request() if the library page later shows index stats.

    // v3.5 — uploads, models, share
    async uploadFile(body) {
      let payload = body && typeof body === 'object' ? { ...body } : {};
      const onProgress = typeof payload.onProgress === 'function' ? payload.onProgress : null;
      const signal = payload.signal || null;
      delete payload.onProgress;
      delete payload.signal;
      const fileObj = payload.file;
      if (fileObj && typeof Blob !== 'undefined' && fileObj instanceof Blob) {
        if (signal && signal.aborted) throw new ApiError('已取消上传', { code: 'ABORTED' });
        const filename = payload.filename || fileObj.name || `upload-${Date.now()}`;
        const ext = String(filename).split('.').pop()?.toLowerCase() || '';
        const extMimeMap = {
          png: 'image/png',
          jpg: 'image/jpeg',
          jpeg: 'image/jpeg',
          webp: 'image/webp',
          gif: 'image/gif',
          pdf: 'application/pdf',
          txt: 'text/plain',
          md: 'text/markdown',
          csv: 'text/csv',
          json: 'application/json',
        };
        const contentType = payload.contentType || fileObj.type || extMimeMap[ext] || 'application/octet-stream';
        const buf = await fileObj.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        const contentBase64 = btoa(binary);
        delete payload.file;
        payload = {
          ...payload,
          filename,
          contentType,
          contentBase64,
        };
      }
      if (onProgress || signal) return xhrPostJson('/api/mirror/uploads', payload, { onProgress, signal, timeoutMs: 120000 });
      return request('/api/mirror/uploads', { method: 'POST', body: payload });
    },

    getConversationActivity(conversationId) {
      return request(`/api/mirror/conversations/${encodeURIComponent(String(conversationId || ''))}/activity`);
    },

    setBrowserQuality(sessionId, quality, token = '') {
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      return request(`/api/mirror/sessions/${encodeURIComponent(sessionId)}/quality`, {
        method: 'POST',
        headers,
        body: { quality },
      });
    },

    setBrowserStreamSettings(sessionId, settings, token = '') {
      const headers = token ? { Authorization: `Bearer ${token}` } : undefined;
      return request(`/api/mirror/sessions/${encodeURIComponent(sessionId)}/stream-settings`, {
        method: 'POST',
        headers,
        body: settings || {},
      });
    },

    getBrowserStreamDefaults() {
      return request('/api/mirror/stream-defaults');
    },

    updateBrowserStreamDefaults(defaults) {
      return request('/api/mirror/stream-defaults', {
        method: 'POST',
        body: defaults || {},
      });
    },

    proposeMemoryWrite(body) {
      return request('/api/mirror/memory/propose', { method: 'POST', body });
    },

    getModels() {
      return request('/api/mirror/models');
    },

    createShare(body) {
      return request('/api/mirror/share', { method: 'POST', body });
    },

    // v3.6 — goals
    listGoals() {
      return request('/api/mirror/goals');
    },

    addGoal(body) {
      return request('/api/mirror/goals', { method: 'POST', body });
    },

    updateGoal(id, body) {
      return request(`/api/mirror/goals/${encodeURIComponent(id)}`, { method: 'PATCH', body });
    },

    removeGoal(id) {
      return request(`/api/mirror/goals/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // v3.7 — usage metering + daily quota
    getUsage(days) {
      const query = Number.isFinite(Number(days)) && Number(days) > 0
        ? `?days=${encodeURIComponent(Math.trunc(Number(days)))}`
        : '';
      return request(`/api/mirror/usage${query}`);
    },

    // v3.7 — identity / soul document + whole-profile transfer
    getIdentity() {
      return request('/api/mirror/identity');
    },

    saveIdentity(body) {
      return request('/api/mirror/identity', { method: 'PUT', body });
    },

    resetIdentity() {
      return request('/api/mirror/identity/reset', { method: 'POST', body: {} });
    },

    exportMirror() {
      return request('/api/mirror/export');
    },

    importMirror(payload) {
      return request('/api/mirror/import', { method: 'POST', body: { payload } });
    },

    // v3.7 — notification inbox
    listInbox({ unreadOnly = false } = {}) {
      const query = unreadOnly ? '?unread=1' : '';
      return request(`/api/mirror/inbox${query}`);
    },

    markInboxRead(id) {
      return request(`/api/mirror/inbox/${encodeURIComponent(id)}/read`, { method: 'POST', body: {} });
    },

    markAllInboxRead() {
      return request('/api/mirror/inbox/read-all', { method: 'POST', body: {} });
    },

    removeInboxItem(id) {
      return request(`/api/mirror/inbox/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    // v3.7 — artifacts (delivery files).
    listArtifacts(conversationId) {
      const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
      return request(`/api/mirror/artifacts${query}`);
    },

    // v87-auth (H2-A): a bare URL cannot carry X-Session-Token, so a
    // password-protected account's download would 401. Fetch with the identity
    // headers, read the response as a Blob, and in a browser trigger a real
    // download using the Content-Disposition filename. The download uses its
    // own 5-minute timeout instead of the 15s JSON timeout (large files).
    // Returns { url:'', filename, size } in a browser so artifact-strip's
    // window.open(url) is a no-op; returns the blob URL string without a DOM.
    async downloadArtifact(idOrPath) {
      const enc = encodeURIComponent(String(idOrPath || ''));
      const downloadPath = `/api/mirror/artifacts/download?id=${enc}&path=${enc}`;
      const headers = { Accept: '*/*' };
      if (identity && typeof identity.headers === 'function') {
        for (const [key, value] of Object.entries(identity.headers())) {
          if (key && value) headers[key] = String(value);
        }
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        try { controller.abort(); } catch { /* ignore */ }
      }, 5 * 60 * 1000);
      let response;
      try {
        response = await fetchImpl(`${baseUrl}${downloadPath}`, {
          method: 'GET',
          headers,
          signal: controller.signal,
          credentials: 'same-origin',
          cache: 'no-store',
        });
      } catch (error) {
        if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
          throw new ApiError('下载超时，网关没有及时响应。', { code: 'TIMEOUT', cause: error });
        }
        throw new ApiError(
          '无法连接网关。请确认 mirror-gateway 已在本机启动（默认 http://127.0.0.1:8790）。',
          { code: 'NETWORK_ERROR', cause: error },
        );
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) {
        const { text, payload } = await readResponsePayload(response);
        errorFromResponse(response, { text, payload });
      }
      const blob = await response.blob();
      const filename =
        filenameFromContentDisposition(response.headers?.get?.('content-disposition')) ||
        basenameOfPath(relPath) ||
        'artifact';
      const canObjectUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
      const objectUrl = canObjectUrl ? URL.createObjectURL(blob) : '';
      const hasDocument =
        typeof document !== 'undefined' &&
        document &&
        typeof document.createElement === 'function' &&
        document.body;
      if (hasDocument && objectUrl) {
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.rel = 'noopener';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        try {
          anchor.click();
        } finally {
          anchor.remove();
        }
        const revokeTimer = setTimeout(() => {
          try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ }
        }, 60_000);
        if (revokeTimer && typeof revokeTimer.unref === 'function') revokeTimer.unref();
        return { url: '', filename, size: blob.size };
      }
      return objectUrl || blob;
    },

    removeArtifact(idOrPath) {
      return request(`/api/mirror/artifacts/${encodeURIComponent(String(idOrPath || ''))}`, {
        method: 'DELETE',
      });
    },

    // Two-tier per-user File Manager (Permanent Vault + 24h Temp Space)
    listFiles({ scope = 'vault', path = '', recursive = false } = {}) {
      const qs = new URLSearchParams();
      qs.set('scope', String(scope || 'vault'));
      if (path) qs.set('path', String(path));
      if (recursive) qs.set('recursive', '1');
      return request(`/api/mirror/files?${qs.toString()}`);
    },

    mkdirFile(scope, path) {
      return request('/api/mirror/files/mkdir', { method: 'POST', body: { scope, path } });
    },

    async uploadUserFile({ scope = 'vault', folder = '', file, filename, content, contentType, onProgress, signal } = {}) {
      const payload = { scope, folder };
      if (file && typeof Blob !== 'undefined' && file instanceof Blob) {
        if (signal && signal.aborted) throw new ApiError('已取消上传', { code: 'ABORTED' });
        const fname = filename || file.name || `upload-${Date.now()}`;
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let binary = '';
        const chunk = 0x8000;
        for (let i = 0; i < bytes.length; i += chunk) {
          binary += String.fromCharCode.apply(null, bytes.subarray(i, i + chunk));
        }
        payload.filename = fname;
        payload.contentType = contentType || file.type || 'application/octet-stream';
        payload.contentBase64 = btoa(binary);
      } else {
        payload.filename = filename || 'note.txt';
        payload.content = content ?? '';
        if (contentType) payload.contentType = contentType;
      }
      if (typeof onProgress === 'function' || signal) {
        return xhrPostJson('/api/mirror/files/upload', payload, { onProgress, signal, timeoutMs: 120000 });
      }
      return request('/api/mirror/files/upload', { method: 'POST', body: payload, timeoutMs: 120000 });
    },

    readUserFile(body) {
      return request('/api/mirror/files/read', { method: 'POST', body });
    },

    searchUserFiles(query, { scope = 'all', searchContent = true, limit = 25 } = {}) {
      return request('/api/mirror/files/search', {
        method: 'POST',
        body: { query: String(query || ''), scope, searchContent, limit },
      });
    },

    renameUserFile(scope, path, newPath) {
      return request('/api/mirror/files/rename', { method: 'POST', body: { scope, path, newPath } });
    },

    promoteTempToVault(tempPath, { vaultFolder = '', newName = '' } = {}) {
      return request('/api/mirror/files/promote', {
        method: 'POST',
        body: { tempPath, vaultFolder, newName },
      });
    },

    deleteUserFile(scope, path) {
      const qs = new URLSearchParams({ scope: String(scope || 'vault'), path: String(path || '') });
      return request(`/api/mirror/files?${qs.toString()}`, { method: 'DELETE' });
    },

    async downloadUserFile(scope, relPath) {
      const qs = new URLSearchParams({ scope: String(scope || 'vault'), path: String(relPath || '') });
      const downloadPath = `/api/mirror/files/download?${qs.toString()}`;
      const headers = { Accept: '*/*' };
      if (identity && typeof identity.headers === 'function') {
        for (const [key, value] of Object.entries(identity.headers())) {
          if (key && value) headers[key] = String(value);
        }
      }
      const response = await fetchImpl(`${baseUrl}${downloadPath}`, {
        method: 'GET',
        headers,
        credentials: 'same-origin',
        cache: 'no-store',
      });
      if (!response.ok) {
        const { text, payload } = await readResponsePayload(response);
        errorFromResponse(response, { text, payload });
      }
      const blob = await response.blob();
      const filename =
        filenameFromContentDisposition(response.headers?.get?.('content-disposition')) ||
        basenameOfPath(relPath) ||
        'file';
      const objectUrl = typeof URL !== 'undefined' && URL.createObjectURL ? URL.createObjectURL(blob) : '';
      if (typeof document !== 'undefined' && document.body && objectUrl) {
        const anchor = document.createElement('a');
        anchor.href = objectUrl;
        anchor.download = filename;
        anchor.rel = 'noopener';
        anchor.style.display = 'none';
        document.body.appendChild(anchor);
        try { anchor.click(); } finally { anchor.remove(); }
        setTimeout(() => { try { URL.revokeObjectURL(objectUrl); } catch { /* ignore */ } }, 60_000);
        return { url: '', filename, size: blob.size };
      }
      return objectUrl || blob;
    },

    // v99 — sidebar documents (COEDIT-DESIGN §5.1). All calls go through
    // request() so the identity headers (X-User-Id / X-Tenant-Id /
    // X-Conversation-Id / X-Session-Token) and LOGIN_REQUIRED handling apply.
    // `docId` is an opaque server handle; when a list item predates docId we
    // fall back to the relPath (encoded as a single path segment).
    listDocs(conversationId, scope) {
      const params = new URLSearchParams();
      if (scope) params.set('scope', String(scope));
      if (conversationId) params.set('conversationId', String(conversationId));
      const qs = params.toString();
      return request(`/api/mirror/docs${qs ? `?${qs}` : ''}`);
    },

    promoteDoc(docId) {
      return request(`/api/mirror/docs/${encodeURIComponent(String(docId ?? ''))}/promote`, {
        method: 'POST',
      });
    },

    readDoc(docId) {
      return request(`/api/mirror/docs/${encodeURIComponent(String(docId ?? ''))}`);
    },

    createDoc(body) {
      return request('/api/mirror/docs', { method: 'POST', body });
    },

    saveDoc(docId, payload = {}) {
      const body = { baseRevision: payload.baseRevision, content: payload.content };
      if (payload.clientEditId) body.clientEditId = String(payload.clientEditId);
      if (payload.summary) body.summary = String(payload.summary);
      return request(`/api/mirror/docs/${encodeURIComponent(String(docId ?? ''))}`, {
        method: 'PUT',
        body,
      });
    },

    deleteDoc(docId) {
      return request(`/api/mirror/docs/${encodeURIComponent(String(docId ?? ''))}`, {
        method: 'DELETE',
      });
    },

    // Revision journal since a local head. Maps to GET .../changes?since=N.
    docDiff(docId, sinceRevision) {
      const params = new URLSearchParams();
      if (sinceRevision !== undefined && sinceRevision !== null && Number.isFinite(Number(sinceRevision))) {
        params.set('since', String(Math.max(0, Math.trunc(Number(sinceRevision)))));
      }
      const query = params.toString() ? `?${params.toString()}` : '';
      return request(`/api/mirror/docs/${encodeURIComponent(String(docId ?? ''))}/changes${query}`);
    },

    // Keep / Undo the pending AI revision. `action` is 'keep' | 'undo' |
    // 'partial'. Partial sends the selected hunk indices to the review route
    // (v101-docs-hunks); empty selection == undo, full selection == keep.
    reviewDoc(docId, revision, action, options = {}) {
      if (action === 'partial') {
        const body = {
          action: 'partial',
          docId: String(docId ?? ''),
          revision,
          hunks: Array.isArray(options && options.hunks) ? options.hunks : [],
        };
        if (options && options.clientEditId) body.clientEditId = String(options.clientEditId);
        return request('/api/mirror/docs/review', {
          method: 'POST',
          body,
        });
      }
      const verb = action === 'keep' ? 'accept' : action === 'undo' ? 'revert' : '';
      if (!verb) {
        return Promise.reject(
          new ApiError('未知的审阅操作。', { code: 'INVALID_ACTION' }),
        );
      }
      return request(`/api/mirror/docs/${encodeURIComponent(String(docId ?? ''))}/${verb}`, {
        method: 'POST',
        body: { revision },
      });
    },

    // PDF / raw bytes. A plain iframe/link cannot carry X-Session-Token (H2-A),
    // so fetch with identity headers and hand back a blob: URL for the viewer.
    // The caller owns the URL and must URL.revokeObjectURL() it when done.
    async rawDocUrl(docId, { timeoutMs: rawTimeout = 120_000 } = {}) {
      const rawPath = `/api/mirror/docs/${encodeURIComponent(String(docId ?? ''))}/raw`;
      const headers = { Accept: 'application/pdf,*/*' };
      if (identity && typeof identity.headers === 'function') {
        for (const [key, value] of Object.entries(identity.headers())) {
          if (key && value) headers[key] = String(value);
        }
      }
      const controller = new AbortController();
      const timeout = setTimeout(() => {
        try { controller.abort(); } catch { /* ignore */ }
      }, Number.isFinite(rawTimeout) ? rawTimeout : 120_000);
      let response;
      try {
        response = await fetchImpl(`${baseUrl}${rawPath}`, {
          method: 'GET',
          headers,
          signal: controller.signal,
          credentials: 'same-origin',
          cache: 'no-store',
        });
      } catch (error) {
        if (error && (error.name === 'AbortError' || error.name === 'TimeoutError')) {
          throw new ApiError('文档加载超时，请稍后重试。', { code: 'TIMEOUT', cause: error });
        }
        throw new ApiError(
          '网络连接失败，请稍后重试。',
          { code: 'NETWORK_ERROR', cause: error },
        );
      } finally {
        clearTimeout(timeout);
      }
      if (!response.ok) {
        let text = '';
        try { text = await response.text(); } catch { text = ''; }
        let payload = null;
        if (text) {
          try { payload = JSON.parse(text); } catch { payload = null; }
        }
        errorFromResponse(response, { text, payload });
      }
      const blob = await response.blob();
      const contentType = response.headers?.get?.('content-type') || blob.type || 'application/octet-stream';
      const filename =
        filenameFromContentDisposition(response.headers?.get?.('content-disposition')) ||
        'document.pdf';
      const canObjectUrl = typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function';
      const url = canObjectUrl ? URL.createObjectURL(blob) : '';
      return { url, blob, contentType, filename, size: blob.size };
    },

    // v3.7 — approval scopes (permission center). Consumed by the settings
    // block and the sandbox approval card wired by the approval agent.
    getApprovalScopes() {
      return request('/api/mirror/approval-scopes');
    },

    setApprovalSite(host, mode) {
      return request('/api/mirror/approval-scopes/site', {
        method: 'POST',
        body: { host, mode },
      });
    },

    setApprovalAuto(on) {
      return request('/api/mirror/approval-scopes/auto', {
        method: 'POST',
        body: { on },
      });
    },

    removeApprovalSite(host) {
      return request(`/api/mirror/approval-scopes/site/${encodeURIComponent(String(host || ''))}`, {
        method: 'DELETE',
      });
    },

    // v3.8 — in-task control (pause / resume / cancel / ask / answer).
    getTaskControl(params = {}) {
      const query = new URLSearchParams();
      for (const [key, value] of Object.entries(params || {})) {
        if (value !== undefined && value !== null && String(value) !== '') {
          query.set(key, String(value));
        }
      }
      const suffix = query.toString() ? `?${query.toString()}` : '';
      return request(`/api/mirror/task-control${suffix}`);
    },

    pauseTask(taskId) {
      return request(`/api/mirror/task-control/${encodeURIComponent(taskId)}/pause`, {
        method: 'POST',
        body: {},
      });
    },

    resumeTask(taskId) {
      return request(`/api/mirror/task-control/${encodeURIComponent(taskId)}/resume`, {
        method: 'POST',
        body: {},
      });
    },

    // v73: cancelTaskV2() and askTaskQuestion() removed — no caller. Cancel
    // goes through cancelAgent(); task questions are server-initiated and the
    // UI only answers them (answerQuestion). Both gateway routes remain.

    answerQuestion(taskId, questionId, answer) {
      return request(`/api/mirror/task-control/${encodeURIComponent(taskId)}/answer`, {
        method: 'POST',
        body: { questionId, answer },
      });
    },

    // v3.8 — Plan Mode draft review (approve optionally with edited text).
    listPlans(conversationId) {
      const query = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
      return request(`/api/mirror/plans${query}`);
    },

    approvePlan(id, editedPlanText) {
      return request(`/api/mirror/plans/${encodeURIComponent(id)}/approve`, {
        method: 'POST',
        body: { editedPlanText },
      });
    },

    rejectPlan(id) {
      return request(`/api/mirror/plans/${encodeURIComponent(id)}/reject`, {
        method: 'POST',
        body: {},
      });
    },

    // v52 — task receipts (run evidence) + answer feedback (tenant+user scoped).
    listReceipts({ conversationId, limit } = {}) {
      const params = new URLSearchParams();
      if (conversationId !== undefined && conversationId !== null && String(conversationId) !== '') {
        params.set('conversationId', String(conversationId));
      }
      if (limit !== undefined && limit !== null && String(limit) !== '') {
        params.set('limit', String(limit));
      }
      const query = params.toString() ? `?${params.toString()}` : '';
      return request(`/api/mirror/receipts${query}`);
    },

    getReceipt(id) {
      return request(`/api/mirror/receipts/${encodeURIComponent(String(id ?? ''))}`);
    },

    // v87-auth: proof endpoints routed through the normal request() path so the
    // account token (X-Session-Token) and the app's LOGIN_REQUIRED handling
    // apply. receipt-card prefers these over its raw-fetch fallback when the
    // host provides them.
    getProof(receiptId) {
      return request(`/api/mirror/receipts/${encodeURIComponent(String(receiptId ?? ''))}/proof`);
    },

    verifyProof(proof) {
      return request('/api/mirror/proof/verify', { method: 'POST', body: { proof } });
    },

    submitFeedback(body) {
      return request('/api/mirror/feedback', { method: 'POST', body });
    },

    // v73: removeReceipt() removed — receipt cards are read-only in the UI
    // and the DELETE route is exercised directly by the gateway tests.
    // v73: listFeedback()/feedbackSummary() removed — feedback is write-only
    // from the UI (submitFeedback); the summary is consumed server-side as
    // the prompt's [偏好参考] hints, never rendered by the client.

    // v55 — independent rubric grader results (outside-sandbox verdicts).
    // v73: listGrades()/runGrader() removed — grading is started server-side
    // (auto-grade after task finish); the client only reads getGrade().
    getGrade(taskId) {
      return request(`/api/mirror/grader/tasks/${encodeURIComponent(String(taskId ?? ''))}`);
    },

    listPersonas() {
      return request('/api/mirror/personas');
    },

    createPersona(body) {
      return request('/api/mirror/personas', { method: 'POST', body });
    },

    updatePersona(id, body) {
      return request(`/api/mirror/personas/${encodeURIComponent(id)}`, { method: 'PUT', body });
    },

    deletePersona(id) {
      return request(`/api/mirror/personas/${encodeURIComponent(id)}`, { method: 'DELETE' });
    },

    setActivePersona(personaId) {
      return request('/api/mirror/personas/active', { method: 'PUT', body: { personaId } });
    },

    listApprovals() {
      return request('/api/mirror/approvals');
    },

    resolveApproval(id, decision) {
      return request(`/api/mirror/approvals/${encodeURIComponent(id)}/resolve`, {
        method: 'POST',
        body: { decision },
      });
    },

    listQuestions(conversationId) {
      const qs = conversationId ? `?conversationId=${encodeURIComponent(conversationId)}` : '';
      return request(`/api/mirror/questions${qs}`);
    },

    answerQuestionCard(id, body) {
      return request(`/api/mirror/questions/${encodeURIComponent(id)}/answer`, {
        method: 'POST',
        body: body && typeof body === 'object' ? body : {},
      });
    },

    dismissQuestion(id) {
      return request(`/api/mirror/questions/${encodeURIComponent(id)}/dismiss`, {
        method: 'POST',
        body: {},
      });
    },

    previewLink(url) {
      return request('/api/links/preview', { method: 'POST', body: { url } });
    },
  };
  bootSandboxUi(apiMethods);
  return apiMethods;
}

// v3.2: lazily boot the on-demand sandbox UI. api-client is the single module
// every app entry already imports, so this wires the card + viewport without
// requiring edits to the central orchestrator (owned by another agent).
let sandboxUiBooted = false;
function bootSandboxUi(api) {
  if (sandboxUiBooted || typeof document === 'undefined' || typeof import.meta.url !== 'string') return;
  sandboxUiBooted = true;
  import('../components/sandbox-card.js?v=20261230v134')
    .then((mod) => {
      if (typeof mod.autoMountSandboxUi === 'function') mod.autoMountSandboxUi(api);
    })
    .catch(() => { /* sandbox UI is optional for non-browser callers */ });
}

/** Human-friendly, honest description of an ApiError. */
export function describeApiError(error) {
  if (!error) return _errText('opFailed');
  return typeof error.message === 'string' && error.message ? error.message : _errText('reqFailed');
}

/** Build display metadata for the activity drawer. */
export function apiErrorMeta(error) {
  if (!error) return null;
  const meta = {};
  if (error.status) meta.status = error.status;
  if (error.code) meta.code = error.code;
  if (error.payload && typeof error.payload === 'object') {
    if (error.payload.reason) meta.reason = error.payload.reason;
    if (error.payload.mode) meta.mode = error.payload.mode;
  }
  return Object.keys(meta).length ? meta : null;
}
