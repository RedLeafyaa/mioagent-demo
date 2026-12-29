import { icon } from './editorial-icons.js?v=20261229v107';

const THEME_KEY = 'mio.editorial.theme.v1';
const LANG_KEY = 'mio.editorial.lang.v1';

const COPY = {
  'zh-CN': {
    title: '欢迎使用 MioAgent',
    tabLogin: '登录',
    tabRegister: '注册',
    username: '账号',
    password: '密码（至少 6 位）',
    submitLogin: '登录',
    submitRegister: '创建账号',
    submitting: '请稍候…',
    or: '或',
    trial: '试用',
    emptyInput: '请输入账号和密码',
    shortPw: '密码至少需要 6 位',
    toggleTheme: '切换主题',
    toggleLang: 'Switch to English',
  },
  en: {
    title: 'Welcome to MioAgent',
    tabLogin: 'Sign in',
    tabRegister: 'Sign up',
    username: 'Username',
    password: 'Password (min 6 chars)',
    submitLogin: 'Sign in',
    submitRegister: 'Create account',
    submitting: 'Please wait…',
    or: 'or',
    trial: 'Try',
    emptyInput: 'Please enter username and password',
    shortPw: 'Password must be at least 6 characters',
    toggleTheme: 'Toggle theme',
    toggleLang: '切换到简体中文',
  },
};

function readLS(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function writeLS(key, val) {
  try {
    localStorage.setItem(key, String(val));
  } catch {
    /* ignore */
  }
}

function detectLang() {
  const saved = readLS(LANG_KEY, '');
  if (saved === 'en') return 'en';
  if (saved === 'zh-CN' || saved === 'zh-TW') return 'zh-CN';
  const nav = String(navigator.language || '').toLowerCase();
  return nav.startsWith('zh') ? 'zh-CN' : 'en';
}

let theme = readLS(THEME_KEY, 'light') === 'dark' ? 'dark' : 'light';
let lang = detectLang();
let mode = 'login';
let busy = false;
let errMsg = '';

function h(tag, props = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props || {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k === 'text') el.textContent = String(v);
    else if (k === 'class') el.className = String(v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else el.setAttribute(k, String(v));
  }
  for (const c of children.flat()) {
    if (c === undefined || c === null || c === false) continue;
    el.append(typeof c === 'string' ? document.createTextNode(c) : c);
  }
  return el;
}

function t(key) {
  return (COPY[lang] && COPY[lang][key]) || COPY['zh-CN'][key] || key;
}

function applyTheme() {
  document.documentElement.dataset.theme = theme;
  document.documentElement.lang = lang;
  writeLS(THEME_KEY, theme);
}

function syncIdentityAfterAuth(data) {
  try {
    if (data?.userId) localStorage.setItem('muse.mirror.userId.v3', String(data.userId));
    if (data?.token) {
      sessionStorage.setItem('muse.mirror.sessionToken.v3', String(data.token));
      localStorage.setItem('muse.mirror.sessionToken.v3', String(data.token));
    }
  } catch {
    /* ignore */
  }
}

async function submitAccount(userInput, pwInput) {
  if (busy) return;
  const userId = String(userInput.value || '').trim();
  const password = String(pwInput.value || '');
  if (!userId || !password) {
    errMsg = t('emptyInput');
    render();
    return;
  }
  if (mode === 'register' && password.length < 6) {
    errMsg = t('shortPw');
    render();
    return;
  }
  busy = true;
  errMsg = '';
  render();
  try {
    const endpoint = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const resp = await fetch(endpoint, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId, password }),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      errMsg = data.message || (lang === 'en' ? 'Sign in failed' : '登录失败，请检查账号和密码');
      busy = false;
      render();
      return;
    }
    syncIdentityAfterAuth(data);
    window.location.replace('/');
  } catch {
    errMsg = lang === 'en' ? 'Network error, please try again' : '网络连接异常，请稍后重试';
    busy = false;
    render();
  }
}

async function startTrial() {
  if (busy) return;
  busy = true;
  errMsg = '';
  render();
  try {
    const resp = await fetch('/api/auth/guest', {
      method: 'POST',
      credentials: 'same-origin',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data.ok) {
      errMsg = data.message || (lang === 'en' ? 'Unable to start trial right now' : '暂时无法开启试用，请稍后重试');
      busy = false;
      render();
      return;
    }
    syncIdentityAfterAuth(data);
    window.location.replace('/');
  } catch {
    errMsg = lang === 'en' ? 'Network error, please try again' : '网络连接异常，请稍后重试';
    busy = false;
    render();
  }
}

function render() {
  applyTheme();
  const root = document.getElementById('login-root');
  if (!root) return;
  root.textContent = '';

  const userInput = h('input', {
    class: 'login-input',
    type: 'text',
    name: 'username',
    autocomplete: 'username',
    placeholder: t('username'),
    disabled: busy,
  });
  const pwInput = h('input', {
    class: 'login-input',
    type: 'password',
    name: 'password',
    autocomplete: mode === 'register' ? 'new-password' : 'current-password',
    placeholder: t('password'),
    disabled: busy,
  });

  const form = h(
    'form',
    {
      class: 'login-form',
      onSubmit: (e) => {
        e.preventDefault();
        void submitAccount(userInput, pwInput);
      },
    },
    userInput,
    pwInput,
    h('div', { class: 'login-error', text: errMsg }),
    h(
      'button',
      { class: 'login-submit', type: 'submit', disabled: busy },
      busy ? t('submitting') : mode === 'register' ? t('submitRegister') : t('submitLogin'),
    ),
  );

  const isUpgrade = new URLSearchParams(window.location.search).get('upgrade') === '1';

  const card = h(
    'div',
    { class: 'login-card' },
    h('h1', { class: 'login-heading', text: t('title') }),
    h(
      'div',
      { class: 'login-tabs' },
      h(
        'button',
        {
          class: `login-tab ${mode === 'login' ? 'active' : ''}`,
          type: 'button',
          onClick: () => {
            mode = 'login';
            errMsg = '';
            render();
          },
        },
        t('tabLogin'),
      ),
      h(
        'button',
        {
          class: `login-tab ${mode === 'register' ? 'active' : ''}`,
          type: 'button',
          onClick: () => {
            mode = 'register';
            errMsg = '';
            render();
          },
        },
        t('tabRegister'),
      ),
    ),
    form,
    !isUpgrade ? h('div', { class: 'login-divider', text: t('or') }) : null,
    !isUpgrade
      ? h(
          'button',
          {
            class: 'login-trial-btn',
            type: 'button',
            disabled: busy,
            onClick: () => void startTrial(),
          },
          t('trial'),
        )
      : null,
  );

  const backBtn = isUpgrade
    ? h(
        'a',
        {
          class: 'login-back-btn',
          href: '/',
          onClick: (e) => {
            e.preventDefault();
            if (window.history.length > 1 && document.referrer && document.referrer.startsWith(window.location.origin)) {
              window.history.back();
            } else {
              window.location.assign('/');
            }
          },
        },
        h('span', { text: lang === 'en' ? '← Back' : '< 返回' }),
      )
    : null;

  const topbar = h(
    'header',
    { class: 'login-topbar' },
    h(
      'div',
      { class: 'login-topbar-left' },
      backBtn,
      h(
        'a',
        { class: 'login-brand', href: '/' },
        h('img', { src: './assets/mio-avatar.svg', alt: 'MioAgent', width: '28', height: '28', decoding: 'sync' }),
        h('span', { text: 'MioAgent' }),
      ),
    ),
    h(
      'div',
      { class: 'login-top-actions' },
      h(
        'button',
        {
          class: 'login-icon-btn',
          type: 'button',
          title: t('toggleTheme'),
          'aria-label': t('toggleTheme'),
          onClick: () => {
            theme = theme === 'dark' ? 'light' : 'dark';
            render();
          },
        },
        icon(theme === 'dark' ? 'sun' : 'moon', 16),
      ),
      h(
        'button',
        {
          class: 'login-icon-btn',
          type: 'button',
          title: t('toggleLang'),
          'aria-label': t('toggleLang'),
          onClick: () => {
            lang = lang === 'en' ? 'zh-CN' : 'en';
            writeLS(LANG_KEY, lang);
            render();
          },
        },
        icon('globe', 16),
      ),
    ),
  );

  root.append(topbar, h('main', { class: 'login-center' }, card));
}

// If already authenticated (and not explicitly upgrading from guest), go straight to app
const params = new URLSearchParams(window.location.search);
if (params.get('upgrade') !== '1') {
  fetch('/api/auth/me', { credentials: 'same-origin' })
    .then((r) => r.json())
    .then((data) => {
      if (data && data.ok && data.authenticated) {
        window.location.replace('/');
      } else {
        render();
      }
    })
    .catch(() => render());
} else {
  render();
}
