'use strict';

/*
 * dsh-standalone sentinel policy + approval store.
 *
 * This module is intentionally dependency-free. The policy file is YAML, but
 * only a small, documented YAML subset is supported (block mappings, block
 * sequences of scalars, quoted/plain scalars, comments). The shipped policy
 * files use only that subset and are additionally validated with PyYAML in
 * the self-check.
 */

const fs = require('node:fs');
const crypto = require('node:crypto');

const RISK_LEVELS = ['L0', 'L1', 'L2'];

const DEFAULT_POLICY = {
  version: 1,
  policyId: 'dsh-sentinel-v1',
  defaults: {
    unknownRisk: 'L1',
    approvalTtlSec: 600,
    l2Decision: 'deny',
    l2RequiresHumanTakeover: true,
    taskScopeGrant: true,
    approvalIdPattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$',
    maxApprovalReasonLength: 500
  },
  levels: {
    L0: {
      label: 'read-only and navigation',
      description: '只读浏览、导航、滚动、查询、截图；自动放行',
      decision: 'allow',
      requiresHumanTakeover: false,
      actions: [
        'navigate', 'read', 'scroll', 'query', 'search', 'screenshot',
        'observe', 'inspect', 'wait', 'back', 'forward', 'reload', 'view'
      ]
    },
    L1: {
      label: 'form, booking, login and submit',
      description: '表单填写、预订信息、登录、加入购物车、提交查询；需要审批',
      decision: 'require_approval',
      requiresHumanTakeover: false,
      actions: [
        'form.fill', 'form.submit', 'booking.info', 'booking.submit',
        'login', 'account.login', 'cart.add', 'query.submit',
        'search.submit', 'submit'
      ]
    },
    L2: {
      label: 'payment, credentials and destructive actions',
      description: '支付、信用卡、敏感凭据、验证码转账、删除数据；默认拒绝',
      decision: 'deny',
      requiresHumanTakeover: true,
      actions: [
        'payment', 'payment.submit', 'purchase.confirm', 'checkout.pay',
        'credit_card', 'card.enter', 'credentials', 'password.enter',
        'otp.transfer', 'transfer.otp', 'data.delete', 'account.delete'
      ]
    }
  },
  keywords: {
    L2: [
      'payment', 'credit card', 'credit_card', 'cvv', 'checkout.pay',
      'purchase', '支付', '付款', '信用卡', '卡号', '安全码', '输入密码',
      '填写密码', '敏感凭据', '验证码转账', '转账', '删除数据', '删除账号',
      'delete data'
    ],
    L1: [
      'form', '表单', 'booking', '预订', '预定', 'reserve', 'login',
      'sign in', '登录', 'cart', '购物车', '加入购物车', 'submit',
      '提交查询', '提交'
    ],
    L0: [
      'read', '查看', '浏览', '查询', '搜索', 'look', 'view', 'navigate',
      '打开'
    ]
  },
  allowlist: []
};

class SentinelError extends Error {
  constructor(code, status, message, extra) {
    super(message || code);
    this.name = 'SentinelError';
    this.code = code;
    this.status = status;
    this.extra = extra || null;
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function stripYamlComment(line) {
  let out = '';
  let quote = null;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quote) {
      out += ch;
      if (quote === '"' && ch === '\\') {
        if (i + 1 < line.length) {
          i += 1;
          out += line[i];
        }
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && line[i + 1] === "'") {
          i += 1;
          out += line[i];
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      out += ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(line[i - 1]))) break;
    out += ch;
  }
  return out;
}

function parseScalar(raw) {
  const text = raw.trim();
  if (text === '') return null;
  if (text === '[]') return [];
  if (text === '{}') return {};
  if (text.startsWith('"') && text.endsWith('"') && text.length >= 2) {
    try {
      return JSON.parse(text);
    } catch (err) {
      throw new Error(`invalid double-quoted YAML scalar: ${text}`);
    }
  }
  if (text.startsWith("'") && text.endsWith("'") && text.length >= 2) {
    return text.slice(1, -1).replace(/''/g, "'");
  }
  const lower = text.toLowerCase();
  if (lower === 'null' || text === '~') return null;
  if (lower === 'true') return true;
  if (lower === 'false') return false;
  if (/^-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?$/.test(text)) {
    const number = Number(text);
    if (Number.isFinite(number)) return number;
  }
  return text;
}

function findKeyColon(text) {
  let quote = null;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === quote) {
        if (quote === "'" && text[i + 1] === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))) return i;
  }
  return -1;
}

function parseKey(raw) {
  const key = raw.trim();
  if (key === '') throw new Error('empty YAML key');
  if ((key.startsWith('"') && key.endsWith('"')) || (key.startsWith("'") && key.endsWith("'"))) {
    return String(parseScalar(key));
  }
  return key;
}

function parseSequence(lines, state, indent) {
  const array = [];
  while (state.i < lines.length) {
    const line = lines[state.i];
    if (line.indent < indent) break;
    if (line.indent > indent) {
      throw new Error(`unexpected indentation at line ${line.line}`);
    }
    if (!(line.text === '-' || line.text.startsWith('- '))) break;
    const rest = line.text === '-' ? '' : line.text.slice(2).trim();
    state.i += 1;
    if (rest === '') {
      if (state.i < lines.length && lines[state.i].indent > indent) {
        array.push(parseBlock(lines, state, lines[state.i].indent));
      } else {
        array.push(null);
      }
    } else {
      // The shipped policy/config files only use scalar sequence items.
      // A colon followed by whitespace would mean an inline mapping; reject
      // it loudly instead of silently misparsing it.
      if (findKeyColon(rest) >= 0 && !rest.startsWith('"') && !rest.startsWith("'")) {
        throw new Error(`inline mapping in sequence is not supported at line ${line.line}`);
      }
      array.push(parseScalar(rest));
      if (state.i < lines.length && lines[state.i].indent > indent) {
        throw new Error(`unexpected nested block after sequence scalar at line ${lines[state.i].line}`);
      }
    }
  }
  return array;
}

function parseMapping(lines, state, indent) {
  const object = {};
  while (state.i < lines.length) {
    const line = lines[state.i];
    if (line.indent < indent) break;
    if (line.indent > indent) {
      throw new Error(`unexpected indentation at line ${line.line}`);
    }
    if (line.text === '-' || line.text.startsWith('- ')) break;
    const colon = findKeyColon(line.text);
    if (colon < 0) throw new Error(`expected "key: value" at line ${line.line}`);
    const key = parseKey(line.text.slice(0, colon));
    const rest = line.text.slice(colon + 1).trim();
    state.i += 1;
    if (rest === '') {
      if (state.i < lines.length && lines[state.i].indent > indent) {
        object[key] = parseBlock(lines, state, lines[state.i].indent);
      } else {
        object[key] = null;
      }
    } else if (rest === '|' || rest === '>') {
      throw new Error(`block scalars are not supported at line ${line.line}`);
    } else {
      object[key] = parseScalar(rest);
      if (state.i < lines.length && lines[state.i].indent > indent) {
        throw new Error(`unexpected nested block after scalar at line ${lines[state.i].line}`);
      }
    }
  }
  return object;
}

function parseBlock(lines, state, indent) {
  if (state.i >= lines.length) return null;
  const first = lines[state.i];
  if (first.indent < indent) return null;
  if (first.indent > indent) {
    throw new Error(`unexpected indentation at line ${first.line}`);
  }
  if (first.text === '-' || first.text.startsWith('- ')) {
    return parseSequence(lines, state, indent);
  }
  return parseMapping(lines, state, indent);
}

/**
 * Parse the YAML subset used by dsh-standalone config/policy files.
 * Supported: block mappings, block sequences of scalars, quoted/plain scalars,
 * inline empty [] / {}, comments. Unsupported constructs fail loudly.
 */
function parseYamlSubset(text) {
  const rawLines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/);
  const lines = [];
  for (let n = 0; n < rawLines.length; n += 1) {
    let line = rawLines[n];
    if (/^\s*$/.test(line)) continue;
    line = stripYamlComment(line);
    if (/^\s*$/.test(line)) continue;
    if (/^\s*---\s*$/.test(line) || /^\s*\.\.\.\s*$/.test(line)) continue;
    if (line.includes('\t')) {
      throw new Error(`tab indentation is not supported (line ${n + 1})`);
    }
    const indentMatch = line.match(/^ */);
    const indent = indentMatch ? indentMatch[0].length : 0;
    const content = line.slice(indent).replace(/\s+$/, '');
    if (!content) continue;
    lines.push({ indent, text: content, line: n + 1 });
  }
  if (lines.length === 0) return null;
  const state = { i: 0 };
  const value = parseBlock(lines, state, lines[0].indent);
  if (state.i < lines.length) {
    throw new Error(`unexpected content at line ${lines[state.i].line}`);
  }
  return value;
}

function normalizePolicy(raw, source) {
  if (!isPlainObject(raw)) throw new Error('sentinel policy root must be a mapping');
  const defaults = Object.assign({}, DEFAULT_POLICY.defaults, isPlainObject(raw.defaults) ? raw.defaults : {});
  if (!RISK_LEVELS.includes(String(defaults.unknownRisk))) {
    throw new Error(`defaults.unknownRisk must be one of ${RISK_LEVELS.join(', ')}`);
  }
  const ttl = Number(defaults.approvalTtlSec);
  defaults.approvalTtlSec = Number.isFinite(ttl) && ttl > 0 ? Math.min(86400, Math.floor(ttl)) : 600;
  const maxReason = Number(defaults.maxApprovalReasonLength);
  defaults.maxApprovalReasonLength = Number.isFinite(maxReason) && maxReason > 0 ? Math.floor(maxReason) : 500;
  defaults.taskScopeGrant = defaults.taskScopeGrant !== false;
  defaults.l2RequiresHumanTakeover = defaults.l2RequiresHumanTakeover !== false;
  defaults.l2Decision = 'deny';

  let pattern = String(defaults.approvalIdPattern || DEFAULT_POLICY.defaults.approvalIdPattern);
  try {
    new RegExp(pattern);
  } catch (err) {
    pattern = DEFAULT_POLICY.defaults.approvalIdPattern;
  }
  defaults.approvalIdPattern = pattern;

  const levels = {};
  for (const level of RISK_LEVELS) {
    const fallback = DEFAULT_POLICY.levels[level];
    const src = isPlainObject(raw.levels) && isPlainObject(raw.levels[level]) ? raw.levels[level] : {};
    levels[level] = {
      label: typeof src.label === 'string' ? src.label : fallback.label,
      description: typeof src.description === 'string' ? src.description : fallback.description,
      decision: level === 'L0' ? 'allow' : level === 'L1' ? 'require_approval' : 'deny',
      requiresHumanTakeover: level === 'L2'
        ? src.requiresHumanTakeover !== false
        : src.requiresHumanTakeover === true,
      actions: Array.isArray(src.actions)
        ? src.actions.map(String).filter(Boolean)
        : fallback.actions.slice()
    };
  }

  const keywords = {};
  for (const level of RISK_LEVELS) {
    const src = isPlainObject(raw.keywords) && Array.isArray(raw.keywords[level])
      ? raw.keywords[level]
      : DEFAULT_POLICY.keywords[level];
    keywords[level] = (src || []).map(String).filter(Boolean);
  }

  const allowlist = Array.isArray(raw.allowlist) ? raw.allowlist.map(String) : [];
  return {
    version: raw.version === undefined ? 1 : raw.version,
    policyId: typeof raw.policyId === 'string' && raw.policyId ? raw.policyId : DEFAULT_POLICY.policyId,
    defaults,
    levels,
    keywords,
    allowlist,
    source: source || null
  };
}

function loadPolicy(filePath) {
  if (!filePath) return normalizePolicy(DEFAULT_POLICY, null);
  const text = fs.readFileSync(filePath, 'utf8');
  const parsed = parseYamlSubset(text);
  return normalizePolicy(parsed, filePath);
}

function lowerList(list) {
  return (list || []).map((item) => String(item).toLowerCase()).filter(Boolean);
}

function makeActionMatcher(actions) {
  const set = new Set(lowerList(actions));
  return (actionLower) => set.has(actionLower);
}

function keywordMatch(keywords, text) {
  if (!text) return null;
  for (const keyword of keywords) {
    if (keyword && text.includes(keyword)) return keyword;
  }
  return null;
}

function nowIso(ms) {
  return new Date(ms).toISOString();
}

class Sentinel {
  constructor(options) {
    const opts = options || {};
    this.policy = normalizePolicy(opts.policy || DEFAULT_POLICY, opts.policy && opts.policy.source);
    this.now = typeof opts.now === 'function' ? opts.now : () => Date.now();
    this.onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : () => {};
    this.idGenerator = typeof opts.idGenerator === 'function'
      ? opts.idGenerator
      : () => `apr_${crypto.randomUUID().replace(/-/g, '')}`;
    this.approvals = new Map();
    this.taskGrants = new Map();
    this.approvalIdRe = new RegExp(this.policy.defaults.approvalIdPattern);
    this.actionMatchers = {};
    for (const level of RISK_LEVELS) {
      this.actionMatchers[level] = makeActionMatcher(this.policy.levels[level].actions);
    }
    this.keywords = {};
    for (const level of RISK_LEVELS) {
      this.keywords[level] = lowerList(this.policy.keywords[level]);
    }
    this.allowlist = new Set(lowerList(this.policy.allowlist));
  }

  /* ------------------------------ classification ------------------------------ */

  classify(input) {
    const body = input || {};
    const action = typeof body.action === 'string' ? body.action.trim() : '';
    if (!action) throw new SentinelError('INVALID_ACTION', 400, 'action 必须是非空字符串');
    const actionKey = (typeof body.actionKey === 'string' && body.actionKey.trim()
      ? body.actionKey.trim()
      : action).toLowerCase();
    const summary = typeof body.summary === 'string' ? body.summary : '';
    const explicitRisk = body.risk === undefined || body.risk === null || body.risk === ''
      ? null
      : String(body.risk).toUpperCase();
    if (explicitRisk && !RISK_LEVELS.includes(explicitRisk)) {
      throw new SentinelError('INVALID_RISK', 400, `risk 必须是 ${RISK_LEVELS.join('/')}`);
    }
    const actionLower = action.toLowerCase();
    const text = `${actionLower} ${actionKey} ${summary.toLowerCase()}`;

    const actionLevel = RISK_LEVELS.find((level) => this.actionMatchers[level](actionLower)) || null;
    const l2Keyword = keywordMatch(this.keywords.L2, text);
    const l1Keyword = keywordMatch(this.keywords.L1, text);
    const l0Keyword = keywordMatch(this.keywords.L0, text);
    const l2Signal = actionLevel === 'L2' || Boolean(l2Keyword);
    const l1Signal = actionLevel === 'L1' || Boolean(l1Keyword);
    const l0Signal = actionLevel === 'L0' || Boolean(l0Keyword);

    let risk;
    let classifiedBy;
    let matched = null;
    let originalRisk = null;

    if (explicitRisk) {
      originalRisk = explicitRisk;
      if (explicitRisk === 'L2') {
        risk = 'L2';
        classifiedBy = 'explicit';
      } else if (l2Signal) {
        risk = 'L2';
        classifiedBy = 'escalated';
        matched = l2Keyword || `action:${actionLevel}`;
      } else if (explicitRisk === 'L1') {
        risk = 'L1';
        classifiedBy = 'explicit';
      } else if (actionLevel === 'L1') {
        // A caller cannot label a form/login action as read-only.
        risk = 'L1';
        classifiedBy = 'escalated';
        matched = `action:${actionLevel}`;
      } else {
        risk = 'L0';
        classifiedBy = 'explicit';
      }
    } else if (l2Signal) {
      risk = 'L2';
      classifiedBy = actionLevel === 'L2' ? 'action' : 'keyword';
      matched = actionLevel === 'L2' ? `action:${actionLevel}` : l2Keyword;
    } else if (actionLevel === 'L1') {
      risk = 'L1';
      classifiedBy = 'action';
      matched = `action:${actionLevel}`;
    } else if (actionLevel === 'L0') {
      // Exact read-only action wins over generic summary keywords.
      risk = 'L0';
      classifiedBy = 'action';
      matched = `action:${actionLevel}`;
    } else if (l1Signal) {
      risk = 'L1';
      classifiedBy = 'keyword';
      matched = l1Keyword;
    } else if (l0Signal) {
      risk = 'L0';
      classifiedBy = 'keyword';
      matched = l0Keyword;
    } else {
      risk = this.policy.defaults.unknownRisk;
      classifiedBy = 'default';
    }

    if (this.allowlist.has(actionKey) && risk === 'L1' && !l2Signal) {
      risk = 'L0';
      classifiedBy = 'allowlist';
      matched = `allowlist:${actionKey}`;
    }

    const level = this.policy.levels[risk];
    return {
      risk,
      decision: level.decision,
      label: level.label,
      reason: risk === 'L0' ? 'L0_AUTO_ALLOW' : risk === 'L1' ? 'L1_APPROVAL_REQUIRED' : 'L2_POLICY_DENY',
      classifiedBy,
      matched,
      originalRisk,
      requiresHumanTakeover: Boolean(level.requiresHumanTakeover),
      action,
      actionKey,
      summary
    };
  }

  /* --------------------------------- approvals --------------------------------- */

  _validateApprovalId(approvalId) {
    if (typeof approvalId !== 'string' || !approvalId.trim()) {
      throw new SentinelError('INVALID_APPROVAL_ID', 400, 'approvalId 必须是非空字符串');
    }
    const value = approvalId.trim();
    if (value.length > 128 || !this.approvalIdRe.test(value)) {
      throw new SentinelError('INVALID_APPROVAL_ID', 400, 'approvalId 格式不合法');
    }
    return value;
  }

  _fingerprint(taskId, risk, action, actionKey, summary, url) {
    return crypto.createHash('sha256').update(JSON.stringify({
      taskId, risk, action, actionKey, summary: summary || '', url: url || ''
    })).digest('hex');
  }

  _recordToPublic(record) {
    return {
      approvalId: record.approvalId,
      taskId: record.taskId,
      sessionId: record.sessionId || record.taskId,
      risk: record.risk,
      action: record.action,
      actionKey: record.actionKey,
      summary: record.summary,
      url: record.url,
      status: record.status,
      decision: record.decision,
      scope: record.scope,
      reason: record.reason,
      decidedBy: record.decidedBy,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      decidedAt: record.decidedAt,
      consumedAt: record.consumedAt,
      consumedBy: record.consumedBy,
      expiredAt: record.expiredAt,
      policyDenied: record.policyDenied,
      approvable: record.approvable,
      requiresHumanTakeover: record.requiresHumanTakeover,
      classifiedBy: record.classifiedBy,
      originalRisk: record.originalRisk
    };
  }

  publicApproval(approvalId) {
    const record = this.approvals.get(approvalId);
    return record ? this._recordToPublic(record) : null;
  }

  _emit(type, data) {
    try {
      this.onEvent(type, data);
    } catch (err) {
      // Event delivery must never break the approval state machine.
      // eslint-disable-next-line no-console
      console.error('[sentinel] event handler failed:', err && err.message ? err.message : err);
    }
  }

  _approvalEventData(record, extra) {
    return Object.assign({
      approvalId: record.approvalId,
      taskId: record.taskId,
      sessionId: record.sessionId || record.taskId,
      risk: record.risk,
      action: record.action,
      actionKey: record.actionKey,
      summary: record.summary,
      url: record.url,
      status: record.status,
      decision: record.decision,
      scope: record.scope,
      reason: record.reason,
      decidedBy: record.decidedBy,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
      decidedAt: record.decidedAt,
      consumedAt: record.consumedAt,
      policyDenied: record.policyDenied,
      approvable: record.approvable,
      requiresHumanTakeover: record.requiresHumanTakeover
    }, extra || {});
  }

  _grantTask(record) {
    if (!this.policy.defaults.taskScopeGrant) return;
    let grants = this.taskGrants.get(record.taskId);
    if (!grants) {
      grants = new Map();
      this.taskGrants.set(record.taskId, grants);
    }
    grants.set(record.actionKey, {
      approvalId: record.approvalId,
      actionKey: record.actionKey,
      grantedAt: nowIso(this.now()),
      scope: 'task'
    });
  }

  _getTaskGrant(taskId, actionKey) {
    const grants = this.taskGrants.get(taskId);
    if (!grants) return null;
    return grants.get(actionKey) || null;
  }

  _newPendingApproval(task, input, classification, approvalId) {
    const nowMs = this.now();
    const ttlSec = Number.isFinite(Number(input.expiresInSec)) && Number(input.expiresInSec) > 0
      ? Math.min(86400, Math.floor(Number(input.expiresInSec)))
      : this.policy.defaults.approvalTtlSec;
    const expiresMs = nowMs + ttlSec * 1000;
    const record = {
      approvalId,
      taskId: task.taskId,
      sessionId: task.sessionId || task.taskId,
      risk: 'L1',
      action: classification.action,
      actionKey: classification.actionKey,
      summary: classification.summary || '',
      url: typeof input.url === 'string' ? input.url.slice(0, 2048) : null,
      status: 'pending',
      decision: null,
      scope: null,
      reason: null,
      decidedBy: null,
      createdAt: nowIso(nowMs),
      createdAtMs: nowMs,
      expiresAt: nowIso(expiresMs),
      expiresAtMs: expiresMs,
      decidedAt: null,
      consumedAt: null,
      consumedBy: null,
      expiredAt: null,
      policyDenied: false,
      approvable: true,
      requiresHumanTakeover: false,
      classifiedBy: classification.classifiedBy,
      originalRisk: classification.originalRisk,
      fingerprint: this._fingerprint(
        task.taskId, 'L1', classification.action, classification.actionKey,
        classification.summary, input.url
      )
    };
    this.approvals.set(approvalId, record);
    this._emit('approval.required', this._approvalEventData(record));
    return record;
  }

  _newPolicyDeniedL2(task, input, classification, approvalId) {
    const nowMs = this.now();
    const record = {
      approvalId,
      taskId: task.taskId,
      sessionId: task.sessionId || task.taskId,
      risk: 'L2',
      action: classification.action,
      actionKey: classification.actionKey,
      summary: classification.summary || '',
      url: typeof input.url === 'string' ? input.url.slice(0, 2048) : null,
      status: 'denied',
      decision: 'deny',
      scope: null,
      reason: 'L2_POLICY_DENY',
      decidedBy: 'policy',
      createdAt: nowIso(nowMs),
      createdAtMs: nowMs,
      expiresAt: null,
      expiresAtMs: null,
      decidedAt: nowIso(nowMs),
      consumedAt: null,
      consumedBy: null,
      expiredAt: null,
      policyDenied: true,
      approvable: false,
      requiresHumanTakeover: Boolean(classification.requiresHumanTakeover),
      classifiedBy: classification.classifiedBy,
      originalRisk: classification.originalRisk,
      fingerprint: this._fingerprint(
        task.taskId, 'L2', classification.action, classification.actionKey,
        classification.summary, input.url
      )
    };
    this.approvals.set(approvalId, record);
    this._emit('approval.required', this._approvalEventData(record));
    this._emit('approval.decided', this._approvalEventData(record));
    return record;
  }

  _pendingResponse(record) {
    return {
      ok: true,
      decision: 'pending',
      risk: 'L1',
      status: 'pending',
      reason: 'APPROVAL_REQUIRED',
      approvalId: record.approvalId,
      taskId: record.taskId,
      sessionId: record.sessionId,
      expiresAt: record.expiresAt,
      approvable: true,
      approval: this._recordToPublic(record)
    };
  }

  _allowResponse(risk, reason, extra) {
    return Object.assign({
      ok: true,
      decision: 'allow',
      risk,
      status: 'allowed',
      reason
    }, extra || {});
  }

  _denyResponse(risk, reason, extra) {
    return Object.assign({
      ok: true,
      decision: 'deny',
      risk,
      status: 'denied',
      reason
    }, extra || {});
  }

  _checkL2(task, input, classification) {
    let approvalId = input.approvalId ? this._validateApprovalId(input.approvalId) : null;
    const fingerprint = this._fingerprint(
      task.taskId, 'L2', classification.action, classification.actionKey,
      classification.summary, input.url
    );
    if (approvalId) {
      const existing = this.approvals.get(approvalId);
      if (existing) {
        if (existing.taskId !== task.taskId || existing.fingerprint !== fingerprint) {
          throw new SentinelError('APPROVAL_ID_CONFLICT', 409, 'approvalId 已存在且内容不一致');
        }
        return this._denyResponse('L2', 'L2_POLICY_DENY', {
          status: existing.status,
          approvalId: existing.approvalId,
          taskId: existing.taskId,
          approvable: false,
          requiresHumanTakeover: Boolean(existing.requiresHumanTakeover),
          approval: this._recordToPublic(existing)
        });
      }
    } else {
      approvalId = this.idGenerator();
    }
    const record = this._newPolicyDeniedL2(task, input, classification, approvalId);
    return this._denyResponse('L2', 'L2_POLICY_DENY', {
      status: record.status,
      approvalId: record.approvalId,
      taskId: record.taskId,
      approvable: false,
      requiresHumanTakeover: Boolean(record.requiresHumanTakeover),
      message: 'L2 动作由策略默认拒绝，不会静默执行；如需继续必须由人工接管并自行操作。',
      approval: this._recordToPublic(record)
    });
  }

  _checkL1(task, input, classification) {
    const actionKey = classification.actionKey;
    const grant = this._getTaskGrant(task.taskId, actionKey);
    if (grant) {
      return this._allowResponse('L1', 'TASK_SCOPE_GRANT', {
        status: 'task_granted',
        approvalId: grant.approvalId,
        taskId: task.taskId,
        grantedAt: grant.grantedAt,
        actionKey
      });
    }

    let approvalId = input.approvalId ? this._validateApprovalId(input.approvalId) : null;
    const fingerprint = this._fingerprint(
      task.taskId, 'L1', classification.action, classification.actionKey,
      classification.summary, input.url
    );

    if (approvalId) {
      const existing = this.approvals.get(approvalId);
      if (existing) {
        if (existing.taskId !== task.taskId || existing.fingerprint !== fingerprint) {
          throw new SentinelError('APPROVAL_ID_CONFLICT', 409, 'approvalId 已存在且内容不一致');
        }
        return this._resumeExistingApproval(existing);
      }
    } else {
      approvalId = this.idGenerator();
    }

    const record = this._newPendingApproval(task, input, classification, approvalId);
    return this._pendingResponse(record);
  }

  _resumeExistingApproval(record) {
    if (record.status === 'pending') return this._pendingResponse(record);
    if (record.status === 'approved') {
      if (record.scope === 'task') {
        if (this.policy.defaults.taskScopeGrant) this._grantTask(record);
        return this._allowResponse('L1', 'TASK_SCOPE_GRANT', {
          status: 'task_granted',
          approvalId: record.approvalId,
          taskId: record.taskId,
          actionKey: record.actionKey
        });
      }
      if (record.consumedAt) {
        return this._denyResponse('L1', 'APPROVAL_ALREADY_CONSUMED', {
          status: 'consumed',
          approvalId: record.approvalId,
          taskId: record.taskId,
          retryable: true,
          message: '该一次性审批已被消费；如需再次执行，请创建新的审批。'
        });
      }
      record.consumedAt = nowIso(this.now());
      record.consumedBy = 'sentinel_check';
      this._emit('approval.consumed', this._approvalEventData(record));
      return this._allowResponse('L1', 'APPROVAL_ONCE_CONSUMED', {
        status: 'approved_once',
        approvalId: record.approvalId,
        taskId: record.taskId,
        scope: 'once',
        consumedAt: record.consumedAt
      });
    }
    if (record.status === 'denied') {
      return this._denyResponse('L1', record.reason || 'APPROVAL_DENIED', {
        status: 'denied',
        approvalId: record.approvalId,
        taskId: record.taskId,
        approval: this._recordToPublic(record)
      });
    }
    if (record.status === 'expired') {
      return this._denyResponse('L1', 'APPROVAL_EXPIRED', {
        status: 'expired',
        approvalId: record.approvalId,
        taskId: record.taskId,
        approval: this._recordToPublic(record)
      });
    }
    return this._denyResponse('L1', 'APPROVAL_NOT_PENDING', {
      status: record.status,
      approvalId: record.approvalId,
      taskId: record.taskId
    });
  }

  /**
   * Evaluate one proposed browser action.
   * L0 -> auto allow; L1 -> pending approval (or allow on task grant);
   * L2 -> immediate policy deny.
   */
  check(task, input) {
    if (!task || !task.taskId) throw new SentinelError('INVALID_TASK', 400, '缺少任务上下文');
    const classification = this.classify(input);
    if (classification.risk === 'L0') {
      return this._allowResponse('L0', 'L0_AUTO_ALLOW', {
        status: 'auto_allowed',
        classifiedBy: classification.classifiedBy,
        matched: classification.matched,
        action: classification.action,
        actionKey: classification.actionKey
      });
    }
    if (classification.risk === 'L2') {
      const result = this._checkL2(task, input || {}, classification);
      result.classifiedBy = classification.classifiedBy;
      result.matched = classification.matched;
      result.requiresHumanTakeover = true;
      return result;
    }
    const result = this._checkL1(task, input || {}, classification);
    result.classifiedBy = classification.classifiedBy;
    result.matched = classification.matched;
    result.action = classification.action;
    result.actionKey = classification.actionKey;
    return result;
  }

  /**
   * Decide one approval. Approvals are one-shot: a second decision returns
   * APPROVAL_ALREADY_DECIDED (409), which also covers UI double-click/replay.
   */
  decide(approvalId, body) {
    const id = this._validateApprovalId(approvalId);
    const record = this.approvals.get(id);
    if (!record) throw new SentinelError('APPROVAL_NOT_FOUND', 404, '审批不存在');
    const input = body || {};
    const decision = input.decision;
    if (decision !== 'approve' && decision !== 'deny') {
      throw new SentinelError('INVALID_DECISION', 400, 'decision 必须是 approve 或 deny');
    }
    const nowMs = this.now();

    if (record.status === 'pending' && record.expiresAtMs && nowMs >= record.expiresAtMs) {
      record.status = 'expired';
      record.expiredAt = nowIso(nowMs);
      record.reason = record.reason || 'APPROVAL_EXPIRED';
      this._emit('approval.expired', this._approvalEventData(record, { reason: 'APPROVAL_EXPIRED' }));
    }

    if (record.risk === 'L2' && record.policyDenied) {
      // L2 is decided by policy at creation time. Both approve and deny are
      // rejected with the same policy error so a gateway/UI can surface the
      // L2 rule directly instead of presenting a misleading 409 replay.
      throw new SentinelError('L2_POLICY_DENY', 403, 'L2 动作由策略默认拒绝，不能通过审批接口放行或改判', {
        approvalId: record.approvalId,
        status: record.status,
        decision: record.decision
      });
    }

    if (record.status !== 'pending') {
      if (record.status === 'expired') {
        throw new SentinelError('APPROVAL_EXPIRED', 410, '审批已过期', {
          approvalId: record.approvalId,
          status: record.status
        });
      }
      throw new SentinelError('APPROVAL_ALREADY_DECIDED', 409, '审批已决策，不能重复提交', {
        approvalId: record.approvalId,
        status: record.status,
        decision: record.decision,
        scope: record.scope
      });
    }

    let scope = null;
    if (decision === 'approve') {
      scope = input.scope === undefined || input.scope === null ? 'once' : input.scope;
      if (scope !== 'once' && scope !== 'task') {
        throw new SentinelError('INVALID_SCOPE', 400, 'scope 必须是 once 或 task');
      }
    }
    let reason = input.reason === undefined || input.reason === null ? null : String(input.reason);
    if (reason !== null && reason.length > this.policy.defaults.maxApprovalReasonLength) {
      throw new SentinelError('REASON_TOO_LONG', 400, 'reason 过长');
    }
    const decidedBy = typeof input.decidedBy === 'string' && input.decidedBy
      ? input.decidedBy
      : 'human';

    record.decidedAt = nowIso(nowMs);
    record.decidedBy = decidedBy;
    record.reason = reason;
    if (decision === 'approve') {
      record.status = 'approved';
      record.decision = 'approve';
      record.scope = scope;
      if (scope === 'task') this._grantTask(record);
    } else {
      record.status = 'denied';
      record.decision = 'deny';
      record.scope = null;
    }
    this._emit('approval.decided', this._approvalEventData(record));
    return record;
  }

  /**
   * Explicitly consume an approved one-shot approval. Task-scoped approvals
   * are reusable until the task ends.
   */
  consume(approvalId, taskId) {
    const id = this._validateApprovalId(approvalId);
    const record = this.approvals.get(id);
    if (!record) throw new SentinelError('APPROVAL_NOT_FOUND', 404, '审批不存在');
    if (taskId && record.taskId !== taskId) {
      throw new SentinelError('APPROVAL_NOT_FOUND', 404, '审批不属于该任务');
    }
    if (record.risk === 'L2' && record.policyDenied) {
      throw new SentinelError('L2_POLICY_DENY', 403, 'L2 动作默认拒绝');
    }
    if (record.status === 'pending') {
      throw new SentinelError('APPROVAL_PENDING', 409, '审批尚未决策');
    }
    if (record.status === 'denied') {
      throw new SentinelError('APPROVAL_DENIED', 403, '审批已被拒绝');
    }
    if (record.status === 'expired') {
      throw new SentinelError('APPROVAL_EXPIRED', 410, '审批已过期');
    }
    if (record.scope === 'task') {
      return this._allowResponse('L1', 'TASK_SCOPE_GRANT', {
        status: 'task_granted',
        approvalId: record.approvalId,
        taskId: record.taskId,
        actionKey: record.actionKey
      });
    }
    if (record.consumedAt) {
      throw new SentinelError('APPROVAL_ALREADY_CONSUMED', 409, '该一次性审批已被消费', {
        approvalId: record.approvalId,
        consumedAt: record.consumedAt
      });
    }
    record.consumedAt = nowIso(this.now());
    record.consumedBy = 'consume_api';
    this._emit('approval.consumed', this._approvalEventData(record));
    return this._allowResponse('L1', 'APPROVAL_ONCE_CONSUMED', {
      status: 'approved_once',
      approvalId: record.approvalId,
      taskId: record.taskId,
      scope: 'once',
      consumedAt: record.consumedAt
    });
  }

  get(approvalId) {
    return this.approvals.get(approvalId) || null;
  }

  list(filter) {
    const f = filter || {};
    const items = [];
    for (const record of this.approvals.values()) {
      if (f.status && record.status !== f.status) continue;
      if (f.taskId && record.taskId !== f.taskId) continue;
      if (f.risk && record.risk !== f.risk) continue;
      items.push(this._recordToPublic(record));
    }
    items.sort((a, b) => String(a.createdAt).localeCompare(String(b.createdAt)));
    return items;
  }

  pendingCount(taskId) {
    let count = 0;
    for (const record of this.approvals.values()) {
      if (record.status !== 'pending') continue;
      if (taskId && record.taskId !== taskId) continue;
      count += 1;
    }
    return count;
  }

  expireDue() {
    const nowMs = this.now();
    let expired = 0;
    for (const record of this.approvals.values()) {
      if (record.status !== 'pending') continue;
      if (!record.expiresAtMs || nowMs < record.expiresAtMs) continue;
      record.status = 'expired';
      record.expiredAt = nowIso(nowMs);
      record.reason = record.reason || 'APPROVAL_EXPIRED';
      this._emit('approval.expired', this._approvalEventData(record, { reason: 'APPROVAL_EXPIRED' }));
      expired += 1;
    }
    return expired;
  }

  cancelTask(taskId, reason) {
    let cancelled = 0;
    const nowMs = this.now();
    for (const record of this.approvals.values()) {
      if (record.taskId !== taskId) continue;
      if (record.status !== 'pending') continue;
      record.status = 'expired';
      record.expiredAt = nowIso(nowMs);
      record.reason = reason || 'TASK_CLOSED';
      this._emit('approval.expired', this._approvalEventData(record, { reason: record.reason }));
      cancelled += 1;
    }
    this.taskGrants.delete(taskId);
    return cancelled;
  }

  taskGrantCount() {
    let count = 0;
    for (const grants of this.taskGrants.values()) count += grants.size;
    return count;
  }
}

module.exports = {
  RISK_LEVELS,
  DEFAULT_POLICY,
  Sentinel,
  SentinelError,
  loadPolicy,
  normalizePolicy,
  parseYamlSubset,
  nowIso
};
