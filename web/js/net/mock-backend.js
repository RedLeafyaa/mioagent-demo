/* ==========================================================================
   MioAgent v2 — explicit-only UI self-check backend (?mock=fallback)
   NEVER used by default. It reports an honest local-fallback runtime and
   never fabricates a session, browser frame, preview task, or web result.
   ========================================================================== */

import { ApiError } from './api-client.js';

const CASES = [
  {
    id: 'macau-avengers5',
    title: '澳门《复仇者联盟5》电影票',
    icon: '🎬',
    prompt: '帮我看看澳门境外还有没有看复仇者联盟5的票',
    note: '只做信息查询，不下单、不支付。',
  },
  {
    id: 'hk-kids-dining',
    title: '香港亲子餐厅',
    icon: '🍜',
    prompt: '帮我看看可以预定的香港的亲子餐厅',
    note: '查询可预订信息；预订动作需审批。',
  },
  {
    id: 'ny-marriott-xmas',
    title: '纽约万豪圣诞房态',
    icon: '🏨',
    prompt: '帮我看看纽约万豪酒店在圣诞节当天还有没有房间,价格怎么样',
    note: '入住日锚定 2026-12-25，退房 2026-12-26。',
  },
];

function wait(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function unavailable(message, extra = {}) {
  return new ApiError(message, {
    status: 503,
    code: 'BROWSER_UNAVAILABLE',
    payload: {
      ok: false,
      error: 'BROWSER_UNAVAILABLE',
      mode: 'local-fallback',
      reason: 'UI 自检模式：?mock=fallback 未启动真实 Chromium。',
      message,
      ...extra,
    },
  });
}

export function createMockBackend() {
  return {
    async getHealth() {
      await wait(100);
      return {
        ok: true,
        dockerAvailable: false,
        mode: 'local-fallback',
        browserAvailable: false,
        chromePath: null,
        reason: 'UI 自检模式：没有连接真实 gateway，也未启动 Chromium。',
        activeSessions: 0,
        maxSessions: 3,
        dshReady: false,
        timestamp: new Date().toISOString(),
      };
    },

    async getCases() {
      await wait(70);
      return { cases: CASES.map((item) => ({ ...item })) };
    },

    async getSessions() {
      await wait(50);
      return { sessions: [] };
    },

    async createSession() {
      await wait(120);
      throw unavailable('UI 自检模式不启动真实 Chromium，无法建立会话。');
    },

    async renewToken() {
      await wait(60);
      throw new ApiError('UI 自检模式没有可续期的真实会话。', {
        status: 404,
        code: 'SESSION_NOT_FOUND',
      });
    },

    async navigate() {
      await wait(60);
      throw new ApiError('UI 自检模式没有可导航的真实会话。', {
        status: 404,
        code: 'SESSION_NOT_FOUND',
      });
    },

    async destroySession() {
      await wait(60);
      throw new ApiError('UI 自检模式没有可销毁的真实会话。', {
        status: 404,
        code: 'SESSION_NOT_FOUND',
      });
    },

    async setControl() {
      await wait(60);
      throw new ApiError('UI 自检模式没有可控的真实浏览器。', {
        status: 404,
        code: 'SESSION_NOT_FOUND',
      });
    },

    async decideApproval(approvalId) {
      await wait(60);
      throw new ApiError('UI 自检模式没有可处理的审批。', {
        status: 404,
        code: 'APPROVAL_NOT_FOUND',
        payload: { approvalId },
      });
    },

    async createTask(body = {}) {
      await wait(120);
      const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
      if (!prompt) {
        throw new ApiError('prompt 不能为空。', {
          status: 400,
          code: 'INVALID_PROMPT',
        });
      }
      if (prompt.length > 2000) {
        throw new ApiError('prompt 不能超过 2000 字符。', {
          status: 400,
          code: 'INVALID_PROMPT',
        });
      }
      throw unavailable('UI 自检模式不建立工作在真实 Chromium 的任务，也不产生任何模拟结果。');
    },
  };
}
