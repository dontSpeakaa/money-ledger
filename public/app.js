/* 我的账本 - 前端逻辑（原生 JS，无依赖） */

import {
  AI_TOOLS,
  buildReview,
  buildSystemPrompt,
  daysInMonth,
  listTrips,
  monthKeyOf,
  runTool,
  setTripStore,
} from './ai-tools.js?v=14';
import { AI_PROVIDERS } from './ai-providers.js?v=14';
import { parseSwVersion, versionState } from './version.js?v=14';

// 版本号来自页面上的 ?v=，和 sw.js 的缓存名是同一个数字。
const ASSET_VERSION = Number(new URL(import.meta.url).searchParams.get('v')) || 0;

// MONEY_MODE 由构建脚本注入：'local' 表示纯手机模式（数据存本机 IndexedDB），
// 'server' 或未定义表示连后端。也支持 ?local=1 临时切换，方便在服务器上试本地模式。
const LOCAL_MODE =
  window.MONEY_MODE === 'local' ||
  new URLSearchParams(location.search).get('local') === '1';
let localApi = null;

// 行程（旅游 / 出差）只有名字和起止日期，存在本机就够了，不占账本接口。
const TRIP_KEY = LOCAL_MODE ? 'money_trips_v1_local' : 'money_trips_v1';
setTripStore({
  load: () => JSON.parse(localStorage.getItem(TRIP_KEY) || '[]'),
  save: (list) => localStorage.setItem(TRIP_KEY, JSON.stringify(list)),
});

// 刷新时不要让浏览器恢复上次的滚动位置，对话页自己决定停在哪（最下面）。
try {
  history.scrollRestoration = 'manual';
} catch {
  /* 老浏览器不支持就算了 */
}

const $ = (sel, root = document) => root.querySelector(sel);
const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

// 本地模式的后端要等用到才 import，但那次 import 是一次网络往返。
// 这里在脚本一加载就把它启动起来，和后面的启动流程并行，省掉一段串行等待。
const localApiReady = LOCAL_MODE
  ? import('./local-api.js?v=14').then((m) => m.createLocalApi(m.idbDriver()))
  : null;

const state = {
  month: new Date().toISOString().slice(0, 7),
  view: 'chat',
  accounts: [],
  categories: [],
  summary: null,
  transactions: [],
  total: 0,
  offset: 0,
  filters: { q: '', accountId: null, category: null },
  token: null,
  ai: null,
  local: LOCAL_MODE,
};

// ------------------------------------------------------------------- helpers

const ACCOUNT_TYPES = {
  bank: { label: '储蓄卡', icon: '🏦' },
  cash: { label: '现金', icon: '💵' },
  credit: { label: '信用卡', icon: '💳' },
  alipay: { label: '支付宝', icon: '🅰️' },
  wechat: { label: '微信', icon: '💬' },
  investment: { label: '投资', icon: '📈' },
  loan: { label: '贷款/欠款', icon: '📉' },
  other: { label: '其他', icon: '🧩' },
};

const esc = (s) =>
  String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

function money(n, { sign = false } = {}) {
  const v = Number(n) || 0;
  const abs = Math.abs(v).toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const prefix = sign && v > 0 ? '+' : v < 0 ? '-' : '';
  return `${prefix}¥${abs}`;
}

const todayStr = () => new Date().toISOString().slice(0, 10);

function monthLabel(month) {
  const [y, m] = month.split('-');
  return `${y}年${Number(m)}月`;
}

function shiftMonth(month, delta) {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
}

function weekday(dateStr) {
  const [y, m, d] = dateStr.split('-').map(Number);
  return '日一二三四五六'[new Date(Date.UTC(y, m - 1, d)).getUTCDay()];
}

function relDate(dateStr) {
  const t = todayStr();
  if (dateStr === t) return '今天';
  const y = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  if (dateStr === y) return '昨天';
  return `${Number(dateStr.slice(5, 7))}月${Number(dateStr.slice(8, 10))}日 周${weekday(dateStr)}`;
}

function toast(msg, ms = 2200) {
  const el = $('#toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => el.classList.add('hidden'), ms);
}

async function api(path, { method = 'GET', body, raw } = {}) {
  // 纯手机模式：不经过网络，直接调本地实现。
  if (LOCAL_MODE) {
    if (!localApi) localApi = await localApiReady;
    try {
      const data = await localApi.handle(path, { method, body });
      if (data && data.__csv) {
        const blob = new Blob([`\uFEFF${data.__csv}`], { type: 'text/csv;charset=utf-8' });
        return raw ? new Response(blob) : data;
      }
      return data;
    } catch (err) {
      if (err.status === 401 && state.view) showAuth();
      const e = new Error(err.message || '本地操作失败');
      e.status = err.status;
      throw e;
    }
  }

  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
  });
  if (raw) return res;
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    if (res.status === 401 && state.view) showAuth();
    const err = new Error(data.error || `请求失败 (${res.status})`);
    err.status = res.status;
    throw err;
  }
  return data;
}

/** 下载一份数据（本地模式造 blob，服务端模式走接口）。 */
async function downloadFile(path, filename, { body, method = 'GET' } = {}) {
  let blob;
  if (LOCAL_MODE) {
    const data = await api(path, { method, body });
    const text = data.__csv ?? JSON.stringify(data, null, 2);
    blob = new Blob([data.__csv ? `\uFEFF${text}` : text], {
      type: data.__csv ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8',
    });
  } else {
    const res = await fetch(path, {
      method,
      credentials: 'same-origin',
      headers: body ? { 'Content-Type': 'application/json' } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!res.ok) throw new Error(`导出失败 (${res.status})`);
    blob = await res.blob();
  }
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

const categoryIcon = (name) => state.categories.find((c) => c.name === name)?.icon || '🏷️';
const accountById = (id) => state.accounts.find((a) => a.id === Number(id));

// -------------------------------------------------------------- auth screen

function showAuth(setupRequired = false) {
  $('#app').classList.add('hidden');
  $('#auth-screen').classList.remove('hidden');
  $('#auth-title').textContent = setupRequired ? '欢迎使用' : '我的账本';
  $('#auth-hint').textContent = setupRequired ? '先设置一个只有你知道的密码' : '输入密码登录';
  $('#username-label').classList.toggle('hidden', !setupRequired);
  $('#confirm-label').classList.toggle('hidden', !setupRequired);
  $('#auth-submit').textContent = setupRequired ? '创建账本' : '登录';
  $('#auth-error').classList.add('hidden');
  $('#auth-password').value = '';
  $('#auth-confirm').value = '';
  state.setupRequired = setupRequired;
}

async function boot() {
  // 告诉 index.html 里的兜底脚本：JS 跑起来了，不用显示「加载失败」。
  window.__booted = true;
  // 本地模式的界面文案/入口与服务器模式不同，登录前就先调整好，
  // 否则设置页会先闪一下「存在服务器上」的字样。
  if (LOCAL_MODE) {
    applyLocalUi();
    requestPersistentStorage();
  }
  // 先决定去登录页还是主界面，这一步只依赖 /api/me；令牌等主界面的事
  // 放到后台做，不阻塞首屏。
  const me = await api('/api/me');
  hideSplash();
  if (me.setup_required) return showAuth(true);
  if (!me.authenticated) return showAuth(false);
  await enterApp();
}

/** 启动失败时把错误显示出来，别让用户对着空白页猜。 */
function showBootError(err) {
  window.__booted = true;
  hideSplash();
  const box = document.createElement('div');
  box.className = 'boot-error';
  box.innerHTML = `<div class="card stack-sm">
      <h3>打开失败</h3>
      <p class="muted small">${esc(err?.message || String(err))}</p>
      <button class="btn primary block" id="boot-retry">重新加载</button>
    </div>`;
  document.body.appendChild(box);
  box.querySelector('#boot-retry').onclick = () => location.reload();
}

function hideSplash() {
  $('#splash')?.classList.add('hidden');
}

async function enterApp() {
  $('#auth-screen').classList.add('hidden');
  $('#app').classList.remove('hidden');
  // 账户/分类/汇总与交易明细互不依赖，并发拉取，省掉一段串行等待。
  await Promise.all([refreshAll(), loadTransactions(true)]);
  navigate('chat');
  render();
  hideSplash();
  maybeAutoReview(); // 不 await：复盘卡晚一点出现就行，不能拖慢首屏
  loadToken(); // 不 await：只有设置页用到，不该拖慢首屏
  loadAiConfig().then(fillAiForm).catch(() => {});
}

/**
 * 纯手机模式下数据只有手机这一份，尽量争取「持久存储」，
 * 降低系统在空间紧张时清理掉账本的可能。
 */
async function requestPersistentStorage() {
  try {
    if (!navigator.storage?.persist) return;
    if (await navigator.storage.persisted()) return;
    await navigator.storage.persist();
  } catch {
    /* 拿不到持久化也不影响使用 */
  }
}

/** 纯手机模式下调整界面：隐藏用不上的自动化，换成备份/恢复。 */
function applyLocalUi() {
  $('#set-automation')?.classList.add('hidden');
  $('#set-backup')?.classList.remove('hidden');
  $('#btn-wipe')?.classList.remove('hidden');
  $('#ai-local-note')?.classList.remove('hidden');
  $('#storage-note').textContent = '我的账本 · 数据存在这台手机的浏览器里';
  $('#auth-note').textContent = '数据只保存在这台手机上，只有你能看到。';
}

$('#auth-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const err = $('#auth-error');
  err.classList.add('hidden');
  const password = $('#auth-password').value;
  const username = $('#auth-username').value.trim() || 'me';
  try {
    if (state.setupRequired) {
      if (password.length < 6) throw new Error('密码至少 6 位');
      if (password !== $('#auth-confirm').value) throw new Error('两次输入的密码不一致');
      await api('/api/setup', { method: 'POST', body: { username, password } });
    } else {
      await api('/api/login', { method: 'POST', body: { username, password } });
    }
    await enterApp();
  } catch (e2) {
    err.textContent = e2.message;
    err.classList.remove('hidden');
  }
});

// ------------------------------------------------------------------- refresh

async function refreshAll() {
  const [accounts, categories, summary] = await Promise.all([
    api('/api/accounts?all=1'),
    api('/api/categories'),
    api(`/api/summary?month=${state.month}`),
  ]);
  state.accounts = accounts.accounts;
  state.categories = categories.categories;
  state.summary = summary;
}

async function reloadMonth() {
  const [summary] = await Promise.all([api(`/api/summary?month=${state.month}`)]);
  state.summary = summary;
  state.offset = 0;
  await loadTransactions(true);
  render();
}

async function loadTransactions(reset = false) {
  if (reset) state.offset = 0;
  const p = new URLSearchParams({ month: state.month, limit: '100', offset: String(state.offset) });
  if (state.filters.accountId) p.set('account_id', state.filters.accountId);
  if (state.filters.category) p.set('category', state.filters.category);
  if (state.filters.q) p.set('q', state.filters.q);
  const data = await api(`/api/transactions?${p}`);
  state.transactions = reset ? data.transactions : [...state.transactions, ...data.transactions];
  state.total = data.total;
  state.offset = state.transactions.length;
}

// -------------------------------------------------------------------- render

function render() {
  $('#month-label').textContent = monthLabel(state.month);
  renderOverview();
  renderList();
  renderStats();
  renderSettings();
}

function renderOverview() {
  const s = state.summary;
  if (!s) return;
  $('#net-worth').textContent = money(s.net_worth);
  $('#month-income').textContent = money(s.month_summary.income);
  $('#month-expense').textContent = money(s.month_summary.expense);
  const net = s.month_summary.income - s.month_summary.expense;
  const netEl = $('#month-net');
  netEl.textContent = money(net, { sign: true });
  netEl.className = net >= 0 ? 'pos' : 'neg';

  $('#account-list').innerHTML = s.accounts.length
    ? s.accounts
        .map((a) => {
          const t = ACCOUNT_TYPES[a.type] || ACCOUNT_TYPES.other;
          return `<div class="account-row">
            <div class="name"><span class="acct-icon">${t.icon}</span>
              <span>${esc(a.name)}<br><span class="badge">${t.label} · ${a.tx_count} 笔</span></span></div>
            <div class="balance ${a.balance < 0 ? 'neg' : ''}">${money(a.balance)}</div>
          </div>`;
        })
        .join('')
    : `<div class="empty">还没有账户。<br>去「对话」里说一句：我有一张招商银行卡，余额 12000。</div>`;

  const cats = s.by_category.filter((c) => c.total < 0);
  const max = Math.max(...cats.map((c) => -c.total), 1);
  $('#category-chart').innerHTML = cats.length
    ? cats
        .slice(0, 8)
        .map((c) => {
          const pct = Math.round((-c.total / max) * 100);
          return `<div class="bar-row">
            <span>${categoryIcon(c.category)} ${esc(c.category)}</span>
            <span class="muted small">${money(-c.total)}</span>
            <div class="bar-track"><div class="bar-fill" style="width:${pct}%"></div></div>
          </div>`;
        })
        .join('')
    : `<p class="muted small" style="margin:0">本月还没有支出记录。</p>`;

  const recent = state.transactions.slice(0, 6);
  $('#recent-list').innerHTML = recent.length ? recent.map(txRow).join('') : emptyMonth();
}

function txRow(t) {
  const isTransfer = t.category === '转账';
  const icon = isTransfer ? '🔁' : categoryIcon(t.category);
  const title = t.category || (t.amount > 0 ? '收入' : '支出');
  const sub = [t.note, t.account_name].filter(Boolean).join(' · ');
  return `<div class="tx-row" data-tx="${t.id}">
    <div class="tx-icon">${icon}</div>
    <div class="tx-main">
      <div class="tx-title">${esc(title)}</div>
      <div class="tx-sub">${esc(sub) || relDate(t.date)}</div>
    </div>
    <div class="tx-amount ${t.amount < 0 ? 'neg' : 'pos'}">${money(t.amount, { sign: true })}</div>
  </div>`;
}

const emptyMonth = () => `<div class="empty">本月还没有记录。<br>去「对话」里说一句，我来记账。</div>`;

function renderList() {
  const meta = $('#list-meta');
  meta.textContent = state.transactions.length
    ? `共 ${state.total} 笔 · 已显示 ${state.transactions.length} 笔`
    : '';
  $('#btn-more').classList.toggle('hidden', state.transactions.length >= state.total);

  if (!state.transactions.length) {
    $('#tx-list').innerHTML = state.filters.q || state.filters.accountId || state.filters.category
      ? '<div class="empty">没有符合条件的记录。</div>'
      : emptyMonth();
    return;
  }

  let html = '';
  let lastDate = null;
  for (const t of state.transactions) {
    if (t.date !== lastDate) {
      html += `<div class="date-sep">${relDate(t.date)}</div>`;
      lastDate = t.date;
    }
    html += txRow(t);
  }
  $('#tx-list').innerHTML = html;

  $('#filter-accounts').innerHTML = [
    `<button class="chip ${state.filters.accountId ? '' : 'active'}" data-filter-account="">全部账户</button>`,
    ...state.accounts
      .filter((a) => !a.archived)
      .map(
        (a) =>
          `<button class="chip ${Number(state.filters.accountId) === a.id ? 'active' : ''}" data-filter-account="${a.id}">${esc(a.name)}</button>`,
      ),
  ].join('');

  const used = new Set(state.transactions.map((t) => t.category));
  $('#filter-categories').innerHTML = [
    `<button class="chip ${state.filters.category ? '' : 'active'}" data-filter-category="">全部分类</button>`,
    ...[...used].sort().map(
      (c) =>
        `<button class="chip ${state.filters.category === c ? 'active' : ''}" data-filter-category="${esc(c)}">${categoryIcon(c)} ${esc(c)}</button>`,
    ),
  ].join('');
}

function renderStats() {
  const s = state.summary;
  if (!s) return;

  const trend = s.trend;
  const max = Math.max(...trend.flatMap((t) => [t.income, t.expense]), 1);
  $('#trend-chart').innerHTML = trend.length
    ? `<div class="bar-chart">${trend
        .map(
          (t) => `<div class="bar-col">
            <div class="bar-pair">
              <i class="bar-in" style="height:${Math.round((t.income / max) * 100)}%"></i>
              <i class="bar-out" style="height:${Math.round((t.expense / max) * 100)}%"></i>
            </div>
            <small>${Number(t.month.slice(5))}月</small>
          </div>`,
        )
        .join('')}</div>
      <p class="muted small" style="margin:10px 0 0">
        <span style="color:var(--pos)">■</span> 收入
        <span style="color:var(--neg);margin-left:10px">■</span> 支出
      </p>`
    : '<p class="muted small" style="margin:0">还没有足够的数据。</p>';

  const budgets = s.budgets;
  $('#budget-list').innerHTML = budgets.length
    ? budgets
        .map((b) => {
          const pct = Math.min(Math.round(b.ratio * 100), 100);
          const cls = b.ratio > 1 ? 'over' : b.ratio > 0.8 ? 'warn' : '';
          const left = b.monthly_limit - b.spent;
          return `<div class="account-row" style="flex-direction:column;align-items:stretch;gap:8px">
            <div style="display:flex;justify-content:space-between">
              <span>${categoryIcon(b.category)} ${esc(b.category)}</span>
              <span class="small ${left < 0 ? 'neg' : 'muted'}">${money(b.spent)} / ${money(b.monthly_limit)}</span>
            </div>
            <div class="bar-track"><div class="bar-fill ${cls}" style="width:${pct}%"></div></div>
            <div class="small muted">${left < 0 ? `已超支 ${money(-left)}` : `还可花 ${money(left)}`}</div>
          </div>`;
        })
        .join('')
    : '<div class="empty">还没有设置预算。<br>点右上角「设置」为餐饮、购物等分类加上月度上限。</div>';

  const cats = s.by_category.filter((c) => c.total < 0);
  const totalExpense = s.month_summary.expense || 1;
  $('#rank-list').innerHTML = cats.length
    ? cats
        .map((c) => {
          const pct = (( -c.total / totalExpense) * 100).toFixed(1);
          return `<div class="account-row">
            <div class="name"><span class="acct-icon">${categoryIcon(c.category)}</span>
              <span>${esc(c.category)}<br><span class="badge">${c.n} 笔 · 占比 ${pct}%</span></span></div>
            <div class="balance neg">${money(-c.total)}</div>
          </div>`;
        })
        .join('')
    : '<div class="empty">本月还没有支出。</div>';
}

function renderSettings() {
  const active = state.accounts.filter((a) => !a.archived);

  $('#import-account').innerHTML = active
    .map((a) => `<option value="${a.id}">${esc(a.name)}</option>`)
    .join('');

  renderAiMeta();
}

// ------------------------------------------------------------------ 设置页折叠

const SET_OPEN_KEY = LOCAL_MODE ? 'money_settings_open_v1_local' : 'money_settings_open_v1';

/** 只展开一栏；传 null 全部收起。 */
function openSettingsSection(name, { remember = true } = {}) {
  $$('#view-settings .set-item').forEach((item) => {
    const open = Boolean(name) && item.dataset.set === name;
    item.classList.toggle('open', open);
    item.querySelector('.set-head')?.setAttribute('aria-expanded', String(open));
    item.querySelector('.set-body')?.classList.toggle('hidden', !open);
  });
  if (!remember) return;
  try {
    if (name) localStorage.setItem(SET_OPEN_KEY, name);
    else localStorage.removeItem(SET_OPEN_KEY);
  } catch {
    /* 隐私模式下写不了，不影响使用 */
  }
}

function restoreSettingsSection() {
  let name = null;
  try {
    name = localStorage.getItem(SET_OPEN_KEY);
  } catch {
    /* 同上 */
  }
  openSettingsSection(name, { remember: false });
}

// -------------------------------------------------------------------- 视图切换

function navigate(view) {
  state.view = view;
  $$('.view').forEach((v) => v.classList.toggle('hidden', v.id !== `view-${view}`));
  $$('.tab').forEach((t) => t.classList.toggle('active', t.dataset.view === view));
  const isChat = view === 'chat';
  document.body.classList.toggle('chat-active', isChat);
  $('#chat-composer')?.classList.toggle('hidden', !isChat);
  if (view === 'settings') {
    restoreSettingsSection();
    checkVersion();
  }
  if (isChat) {
    renderChat();
  } else {
    window.scrollTo({ top: 0 });
  }
}

$$('.tab[data-view]').forEach((t) => t.addEventListener('click', () => navigate(t.dataset.view)));
document.addEventListener('click', (e) => {
  const goto = e.target.closest('[data-goto]');
  if (goto) navigate(goto.dataset.goto);
});

$('#btn-prev-month').onclick = () => {
  state.month = shiftMonth(state.month, -1);
  reloadMonth();
};
$('#btn-next-month').onclick = () => {
  state.month = shiftMonth(state.month, 1);
  reloadMonth();
};
$('#month-label').onclick = () => {
  const d = new Date();
  state.month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;
  reloadMonth();
};
$('#btn-refresh').onclick = async () => {
  await refreshAll();
  await reloadMonth();
  toast('已刷新');
};

// ------------------------------------------------------------------- AI 对话

// 两种模式的账本是两套数据，对话记录也分开存，避免串台。
const CHAT_KEY = LOCAL_MODE ? 'money_chat_v1_local' : 'money_chat_v1';
const MAX_CONTEXT = 20;      // 每次带给模型的历史条数
const MAX_TOOL_ROUNDS = 6;   // 一轮对话里最多让模型连续调几次工具

// 服务商清单在 ai-providers.js，设置页的小窗口照着渲染。
const PROVIDER_GROUPS = [
  ['free', '🆓 免费（注册就能用，有额度限制）'],
  ['paid', '💳 收费（更稳、更聪明）'],
];

function providerRowHtml(group, p, index) {
  return `<div class="prov-row" data-provider="${group}:${index}">
    <div class="prov-main">
      <strong>${esc(p.name)}</strong>
      <span class="prov-note">${esc(p.note)}</span>
    </div>
    <div class="prov-side">
      <span class="prov-model">${esc(p.model)}</span>
      <a class="prov-key" href="${esc(p.key_url)}" target="_blank" rel="noreferrer">拿 Key</a>
    </div>
  </div>`;
}

function openProviderSheet() {
  openSheet(`
    <h3 class="sheet-title">选服务商</h3>
    <p class="sheet-sub">点一个自动填好地址和模型，你只要贴自己的 Key。</p>
    ${PROVIDER_GROUPS.map(
      ([group, title]) => `<div class="prov-group">
        <div class="prov-head">${title}</div>
        ${AI_PROVIDERS[group].map((p, i) => providerRowHtml(group, p, i)).join('')}
      </div>`,
    ).join('')}
    <p class="muted small" style="margin-top:14px">
      免费额度和模型名由服务商随时调整；哪天用不了，就在上面「模型」那一栏改成官网现在写的名字。
    </p>
    <button class="btn ghost block" data-sheet-close style="margin-top:10px">关闭</button>
  `);
}

const normBase = (u) => String(u || '').trim().replace(/\/+$/, '');

/** 已保存的 Key 属于哪家：同一地址就直接复用，不要求重填。 */
function savedKeyFor(p) {
  const cfg = state.ai;
  if (!cfg || !cfg.has_key) return false;
  return normBase(cfg.base_url) === normBase(p.base_url);
}

function applyProvider(p) {
  const reuse = savedKeyFor(p);
  $('#ai-base').value = p.base_url;
  $('#ai-model').value = p.model;
  $('#ai-provider-note').textContent = `当前：${p.name}（${p.model}）`;
  closeSheet();
  renderAiMeta();

  if (reuse) {
    $('#ai-key-state').textContent = '这家服务商的 Key 已经存好了，不用重填，直接点「保存」或「测试连接」。';
    $('#ai-hint').textContent = '地址和模型填好了，Key 沿用已保存的那个。';
    $('#ai-hint').className = 'muted small pos';
    toast(`${p.name}：Key 已存过，直接保存就行`);
    return;
  }

  const other = state.ai?.has_key;
  $('#ai-hint').textContent = '';
  $('#ai-hint').className = 'muted small';
  $('#ai-key-state').textContent = other
    ? '现在存的是另一家的 Key，换服务商要填这家的 Key。'
    : '尚未填写 Key';
  $('#ai-key').focus();
  toast(`已填好 ${p.name}，贴上 Key 再点保存`);
}

/** 折叠状态下也能看出 AI 配好没有。 */
function renderAiMeta() {
  const el = $('#ai-set-meta');
  if (!el) return;
  const cfg = state.ai;
  if (!cfg || !cfg.base_url || !cfg.model) {
    el.textContent = '未配置';
    return;
  }
  const all = [...AI_PROVIDERS.free, ...AI_PROVIDERS.paid];
  const hit = all.find((p) => normBase(p.base_url) === normBase(cfg.base_url));
  const label = hit ? hit.name : cfg.model;
  el.textContent = cfg.has_key ? label : `${label} · 缺 Key`;
}

const CHAT_SUGGESTIONS = [
  '午饭 38，地铁 6 块',
  '今天花了多少？',
  '这个月怎么花多了？',
  '我周六去旅游了',
  '工资到账 12000',
  '我有一张招行卡，余额 12000',
];

let chatLog = loadChat();
let chatBusy = false;

function loadChat() {
  try {
    const raw = JSON.parse(localStorage.getItem(CHAT_KEY) || '[]');
    return Array.isArray(raw) ? raw : [];
  } catch {
    return [];
  }
}

function saveChat() {
  try {
    localStorage.setItem(CHAT_KEY, JSON.stringify(chatLog.slice(-120)));
  } catch {
    /* 隐私模式下写不进去也不影响本次使用 */
  }
}

const inlineMd = (s) =>
  esc(s)
    .replace(/\*\*(.+?)\*\*/g, '<strong>$1</strong>')
    .replace(/`([^`]+)`/g, '<code>$1</code>');

/** 模型偶尔会用 **加粗** 和列表，做个最小渲染，其余一律转义。 */
function markdownLite(text) {
  const lines = String(text ?? '').split('\n');
  let html = '';
  let inList = false;
  for (const line of lines) {
    const bullet = line.match(/^\s*[-*]\s+(.*)$/);
    if (bullet) {
      if (!inList) {
        html += '<ul>';
        inList = true;
      }
      html += `<li>${inlineMd(bullet[1])}</li>`;
    } else {
      if (inList) {
        html += '</ul>';
        inList = false;
      }
      if (line.trim()) html += `${inlineMd(line)}<br>`;
    }
  }
  if (inList) html += '</ul>';
  return html.replace(/<br>$/, '');
}

const typingHtml = () =>
  '<div class="msg ai"><div class="bubble typing"><i></i><i></i><i></i></div></div>';

function chatMessageHtml(m) {
  if (m.role === 'user') {
    return `<div class="msg me"><div class="bubble">${esc(m.content)}</div></div>`;
  }
  const receipts = (m.actions || [])
    .filter((a) => a.show !== false)
    .map(
      (a) =>
        `<div class="receipt ${a.ok === false ? 'bad' : ''}"><span class="rc-icon">${a.ok === false ? '⚠️' : '✅'}</span><span>${esc(a.summary)}</span></div>`,
    )
    .join('');
  const cards = (m.cards || []).map(insightCardHtml).join('');
  const cta =
    m.cta === 'settings'
      ? '<button class="btn ghost block" data-goto="settings" style="margin-top:8px">去设置 AI 接口</button>'
      : m.retryable
        ? '<button class="btn ghost block" data-retry-turn style="margin-top:8px">再试一次</button>'
        : '';
  return `<div class="msg ai"><div class="bubble">${markdownLite(m.content)}${cta}</div>${receipts}${cards}</div>`;
}

// ------------------------------------------------------------- 消费侦探卡片

function monthShort(month) {
  const year = String(month).slice(0, 4);
  const m = Number(String(month).slice(5, 7));
  return year === todayStr().slice(0, 4) ? `${m} 月` : `${year} 年 ${m} 月`;
}

const barWidth = (value, max) => Math.max(6, Math.round((Math.abs(value) / (max || 1)) * 100));

function insightCardHtml(card) {
  if (!card) return '';
  if (card.type === 'trip') return tripCardHtml(card);
  return card.type === 'review' ? reviewCardHtml(card) : compareCardHtml(card);
}

function compareCardHtml(c) {
  const up = c.delta > 0;
  const headline = c.first_month
    ? `${monthShort(c.month)}到 ${c.through_day} 号花了 ${money(c.current.expense)}`
    : c.delta === 0
      ? '和上月同期基本持平'
      : `比上月同期${up ? '多' : '少'}花 ${money(Math.abs(c.delta))}`;
  const sub = c.first_month
    ? '上月同期还没有记账，没得比'
    : c.top
      ? `其中 ${c.top} 多了 ${money(c.top_delta)}`
      : '各分类有增有减，总额差不多';
  const max = Math.max(...c.categories.map((x) => Math.abs(x.delta)), 1);
  const rows = c.categories
    .slice(0, 4)
    .map(
      (x) => `<button class="insight-row" data-compare-month="${esc(c.month)}" data-compare-category="${esc(x.category)}">
        <span class="ir-name">${categoryIcon(x.category)} ${esc(x.category)}</span>
        <span class="ir-bar"><i class="${x.delta > 0 ? '' : 'down'}" style="width:${barWidth(x.delta, max)}%"></i></span>
        <span class="ir-val ${x.delta > 0 ? 'neg' : 'pos'}">${x.delta > 0 ? '+' : '-'}${money(Math.abs(x.delta))}</span>
      </button>`,
    )
    .join('');
  return `<div class="insight">
    <div class="insight-top">
      <span class="insight-tag">🔍 消费侦探</span>
      <span class="insight-when">${esc(monthShort(c.month))} 1–${c.through_day} 日 vs 上月同期</span>
    </div>
    <div class="insight-headline${up && !c.first_month ? ' up' : ''}">${esc(headline)}</div>
    <p class="insight-sub">${esc(sub)}</p>
    ${rows ? `<div class="insight-rows">${rows}</div>` : ''}
    <button class="btn ghost block insight-more" data-compare-month="${esc(c.month)}">看两期流水</button>
  </div>`;
}

function reviewCardHtml(r) {
  const vs = r.vs_previous;
  const bits = [];
  if (vs) {
    bits.push(
      vs.delta > 0
        ? `比 ${monthShort(vs.month)} 多 ${money(vs.delta)}`
        : vs.delta < 0
          ? `比 ${monthShort(vs.month)} 少 ${money(-vs.delta)}`
          : `和 ${monthShort(vs.month)} 持平`,
    );
  }
  bits.push(`日均 ${money(r.avg_per_day)}`);
  if (r.biggest) bits.push(`最大一笔 ${r.biggest.category} ${money(r.biggest.amount)}`);
  const max = Math.max(...r.top_categories.map((c) => c.share), 1);
  const rows = r.top_categories
    .map(
      (c) => `<button class="insight-row" data-review-month="${esc(r.month)}" data-review-category="${esc(c.category)}">
        <span class="ir-name">${categoryIcon(c.category)} ${esc(c.category)}</span>
        <span class="ir-bar"><i style="width:${barWidth(c.share, max)}%"></i></span>
        <span class="ir-val">${money(c.spent)}</span>
      </button>`,
    )
    .join('');
  return `<div class="insight review">
    <div class="insight-top">
      <span class="insight-tag">📅 ${esc(monthShort(r.month))}复盘</span>
      <span class="insight-when">${r.active_days} 天有支出 · ${r.count} 笔</span>
    </div>
    <div class="insight-headline">${esc(monthShort(r.month))}花了 ${money(r.total_expense)}</div>
    <p class="insight-sub">${esc(bits.join(' · '))}</p>
    ${rows ? `<div class="insight-rows">${rows}</div>` : ''}
    <button class="btn ghost block insight-more" data-review-month="${esc(r.month)}">看整月流水</button>
  </div>`;
}

// ------------------------------------------------------------- 行程卡片

const shortDate = (date) => {
  const d = String(date || '');
  return `${Number(d.slice(5, 7))}/${Number(d.slice(8, 10))}`;
};

function tripCardHtml(t) {
  const when = t.ongoing
    ? `${shortDate(t.start)} 起 · 第 ${t.days} 天`
    : `${shortDate(t.start)}–${shortDate(t.end)} · ${t.days} 天`;
  const bits = [`日均 ${money(t.avg_per_day)}`];
  if (t.biggest) bits.push(`最大一笔 ${t.biggest.category} ${money(t.biggest.amount)}`);
  if (t.active_days) bits.push(`${t.active_days} 天有支出`);
  const max = Math.max(...t.categories.map((c) => c.share), 1);
  const rows = t.categories
    .slice(0, 4)
    .map(
      (c) => `<button class="insight-row" data-trip-id="${esc(t.id)}" data-trip-category="${esc(c.category)}">
        <span class="ir-name">${categoryIcon(c.category)} ${esc(c.category)}</span>
        <span class="ir-bar"><i style="width:${barWidth(c.share, max)}%"></i></span>
        <span class="ir-val">${money(c.spent)}</span>
      </button>`,
    )
    .join('');
  return `<div class="insight trip">
    <div class="insight-top">
      <span class="insight-tag">✈️ ${esc(t.name)}之旅${t.ongoing ? ' · 进行中' : ''}</span>
      <span class="insight-when">${esc(when)}</span>
    </div>
    <div class="insight-headline">一共花了 ${money(t.total)}</div>
    <p class="insight-sub">${esc(bits.join(' · '))}</p>
    ${rows ? `<div class="insight-rows">${rows}</div>` : '<p class="insight-sub">这趟还没有支出记录</p>'}
    <button class="btn ghost block insight-more" data-trip-id="${esc(t.id)}">看这趟的流水</button>
  </div>`;
}

// --------------------------------------------------- 消费侦探：流水弹层

function openSheet(html) {
  const el = $('#sheet');
  if (!el) return;
  $('#sheet-body').innerHTML = html;
  el.classList.remove('hidden');
}

function closeSheet() {
  $('#sheet')?.classList.add('hidden');
}

async function monthRows(month) {
  const data = await api(`/api/transactions?month=${month}&limit=2000`);
  return data.transactions || [];
}

/**
 * compare=true：本月 1 号到今天 对 上月同期，分两组列出来；
 * compare=false：只看某个月的整月流水。
 */
async function openTxSheet({ month, category = null, compare = false }) {
  const previousMonth = shiftMonth(month, -1);
  const today = todayStr();
  const throughDay = month === today.slice(0, 7) ? Number(today.slice(8, 10)) : daysInMonth(month);
  const title = category || '全部支出';
  openSheet(`<h3 class="sheet-title">${esc(title)}</h3><p class="sheet-sub">正在算…</p>`);

  const [curRows, prevRows] = await Promise.all([
    monthRows(month),
    compare ? monthRows(previousMonth) : Promise.resolve([]),
  ]);

  const pick = (rows, m) => {
    const cutoff = compare ? Math.min(throughDay, daysInMonth(m)) : daysInMonth(m);
    return rows
      .filter(
        (t) =>
          Number(t.amount) < 0 &&
          Number(t.date.slice(8, 10)) <= cutoff &&
          (!category || t.category === category),
      )
      .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  };
  const total = (rows) => rows.reduce((s, t) => s - t.amount, 0);
  const group = (m, rows) => {
    const end = compare ? Math.min(throughDay, daysInMonth(m)) : daysInMonth(m);
    return `<div class="cmp-group">
      <div class="cmp-head"><span>${esc(monthShort(m))} 1–${end} 日</span><span>${money(total(rows))} · ${rows.length} 笔</span></div>
      <div class="cmp-list">${rows.length ? rows.slice(0, 80).map(txRow).join('') : '<div class="empty">没有记录</div>'}</div>
      ${rows.length > 80 ? `<p class="sheet-sub">还有 ${rows.length - 80} 笔没列出</p>` : ''}
    </div>`;
  };

  openSheet(`
    <h3 class="sheet-title">${esc(title)}</h3>
    <p class="sheet-sub">${
      compare
        ? `${esc(monthShort(month))} 对 ${esc(monthShort(previousMonth))} 同期（1 号到 ${throughDay} 号）`
        : `${esc(monthShort(month))}整月`
    }</p>
    ${group(month, pick(curRows, month))}
    ${compare ? group(previousMonth, pick(prevRows, previousMonth)) : ''}
    <button class="btn ghost block" data-sheet-close style="margin-top:14px">关闭</button>
  `);
}

/** 一趟行程的流水：按起止日期取，转账不算。 */
async function openTripSheet({ tripId, category = null }) {
  const trip = listTrips().find((t) => t.id === tripId);
  if (!trip) return;
  const start = trip.start;
  const end = trip.end || todayStr();
  const title = category || `${trip.name}之旅`;
  openSheet(`<h3 class="sheet-title">${esc(title)}</h3><p class="sheet-sub">正在算…</p>`);

  const months = [];
  for (let m = monthKeyOf(start); m <= monthKeyOf(end) && months.length < 24; m = shiftMonth(m, 1)) {
    months.push(m);
  }
  const lists = await Promise.all(months.map((m) => monthRows(m)));
  const rows = lists
    .flat()
    .filter(
      (t) =>
        t.date >= start &&
        t.date <= end &&
        Number(t.amount) < 0 &&
        t.category !== '转账' &&
        (!category || t.category === category),
    )
    .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  const total = rows.reduce((s, t) => s - t.amount, 0);

  openSheet(`
    <h3 class="sheet-title">${esc(title)}</h3>
    <p class="sheet-sub">${esc(trip.name)}之旅 · ${esc(shortDate(start))}${trip.end ? `–${esc(shortDate(end))}` : ' 起至今'}</p>
    <div class="cmp-group">
      <div class="cmp-head"><span>${category ? esc(category) : '全部支出'}</span><span>${money(total)} · ${rows.length} 笔</span></div>
      <div class="cmp-list">${rows.length ? rows.slice(0, 100).map(txRow).join('') : '<div class="empty">这趟还没有记录</div>'}</div>
      ${rows.length > 100 ? `<p class="sheet-sub">还有 ${rows.length - 100} 笔没列出</p>` : ''}
    </div>
    <button class="btn ghost block" data-sheet-close style="margin-top:14px">关闭</button>
  `);
}

function gotoMonth(month) {
  state.month = month;
  state.filters = { q: '', accountId: null, category: null };
  navigate('list');
  reloadMonth();
}

// ------------------------------------------------- 消费侦探：月底自动复盘

const REVIEW_KEY = LOCAL_MODE ? 'money_review_v1_local' : 'money_review_v1';
let reviewChecked = false;

/**
 * 上个月结束后的第一次打开，自动把上个月的复盘卡放进对话（每月一次）。
 * 上个月没花钱就不打扰，也不记「已复盘」，免得白占一次。
 */
async function maybeAutoReview() {
  if (reviewChecked) return;
  reviewChecked = true;
  try {
    const target = shiftMonth(monthKeyOf(todayStr()), -1);
    if (localStorage.getItem(REVIEW_KEY) === target) return;
    const rows = await monthRows(target);
    if (!rows.some((t) => Number(t.amount) < 0)) return;
    const previous = await monthRows(shiftMonth(target, -1));
    const review = buildReview({
      month: target,
      transactions: rows,
      previous,
      throughDay: daysInMonth(target),
    });
    chatLog.push({
      role: 'assistant',
      content: `${monthShort(target)}结束了，帮你复盘一下：`,
      cards: [{ type: 'review', ...review }],
    });
    saveChat();
    localStorage.setItem(REVIEW_KEY, target);
    if (state.view === 'chat') renderChat();
  } catch {
    /* 复盘失败不影响记账 */
  }
}

function renderChat() {
  const box = $('#chat-log');
  if (!box) return;
  if (!chatLog.length && !chatBusy) {
    box.innerHTML = `<div class="chat-empty">
      <span class="big">💬</span>
      跟我说一句就行，比如「午饭 38」，我来记好分类和账户。
      <div class="suggest">${CHAT_SUGGESTIONS.map(
        (t) => `<button class="chip" data-suggest="${esc(t)}">${esc(t)}</button>`,
      ).join('')}</div>
    </div>`;
    return;
  }
  box.innerHTML = chatLog.map(chatMessageHtml).join('') + (chatBusy ? typingHtml() : '');
  scrollChatToBottom();
}

/**
 * 对话页是整页滚动的，最新一条在页面最下面，所以直接滚窗口。
 * 分几拍滚：消息渲染完、字体和头像撑开高度、输入框回缩之后各来一次，
 * 否则手机上会差一截，停在倒数第二条。
 */
function scrollChatToBottom() {
  const toBottom = () => window.scrollTo(0, document.documentElement.scrollHeight);
  toBottom();
  requestAnimationFrame(toBottom);
  setTimeout(toBottom, 80);
}

async function loadAiConfig() {
  state.ai = await api('/api/ai/config');
  return state.ai;
}

function fillAiForm(cfg) {
  if (!cfg) return;
  $('#ai-base').value = cfg.base_url || '';
  $('#ai-model').value = cfg.model || '';
  $('#ai-transcribe-model').value = cfg.transcribe_model || '';
  $('#ai-transcribe-base').value = cfg.transcribe_base_url || '';
  $('#ai-key').value = '';
  $('#ai-key-state').textContent = cfg.has_key
    ? '已保存 Key（留空表示不修改）'
    : '尚未填写 Key';
  const hint = $('#ai-hint');
  hint.textContent = cfg.ready
    ? '已就绪，去「对话」记账吧。'
    : 'Key 只保存在这台设备上，不会出现在对话里。';
  hint.className = cfg.ready ? 'muted small pos' : 'muted small';
  renderAiMeta();
}

async function saveAiConfig() {
  const body = {
    base_url: $('#ai-base').value.trim(),
    model: $('#ai-model').value.trim(),
    transcribe_model: $('#ai-transcribe-model').value.trim(),
    transcribe_base_url: $('#ai-transcribe-base').value.trim(),
  };
  const key = $('#ai-key').value.trim();
  if (key) body.api_key = key;
  const cfg = await api('/api/ai/config', { method: 'POST', body });
  state.ai = cfg;
  fillAiForm(cfg);
  return cfg;
}

/** 一次对话：模型说要调工具就执行，再把结果喂回去，直到它给出最终回复。 */
async function runChatTurn() {
  const today = todayStr();
  const messages = [
    {
      role: 'system',
      content: buildSystemPrompt({ accounts: state.accounts, categories: state.categories, today }),
    },
    ...chatLog
      .slice(-MAX_CONTEXT)
      .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: m.content })),
  ];
  const actions = [];
  const cards = [];
  let mutated = false;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const data = await api('/api/ai/chat', { method: 'POST', body: { messages, tools: AI_TOOLS } });
    const msg = data?.choices?.[0]?.message;
    if (!msg) throw new Error('AI 接口返回格式不对（缺少 choices[0].message）');
    const calls = Array.isArray(msg.tool_calls) ? msg.tool_calls : [];

    if (!calls.length) {
      return {
        role: 'assistant',
        content: withFailureNotice(msg.content || '（没有回复）', actions, mutated),
        actions,
        cards,
        mutated,
      };
    }

    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: calls });
    for (const call of calls) {
      let args = {};
      try {
        args = JSON.parse(call.function?.arguments || '{}');
      } catch {
        args = {};
      }
      const result = await runTool(call.function?.name, args, api, { today });
      actions.push({
        ok: result.ok !== false,
        summary: result.summary || call.function?.name,
        show: result.receipt !== false,
      });
      if (result.card) cards.push(result.card);
      if (result.mutated) mutated = true;
      messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result) });
      if (result.mutated) await refreshAll();
    }
  }

  return {
    role: 'assistant',
    content: withFailureNotice(
      '这一步有点绕，我先停一下。可以分几次跟我说，我会一笔一笔记。',
      actions,
      mutated,
    ),
    actions,
    cards,
    mutated,
  };
}

/**
 * 模型经常在工具失败时照样回「记好了」。这里不指望它自觉：
 * 只要这一轮一笔都没写进去，又出现了「记好了」这类话，就在回复后面补一行，
 * 免得用户以为记上了、明细里却什么都没有。
 */
const CLAIMED_DONE = /记好了|已记|记上了|记下了|记进|入账成功|记录成功|加进去了/;

function withFailureNotice(content, actions, mutated) {
  if (mutated) return content;
  const text = String(content);
  if (text.includes('⚠️')) return content;
  const failed = (actions || []).filter((a) => a.ok === false);
  if (failed.length) {
    return `${text}\n\n⚠️ 这次没有写进账本：${failed.map((a) => a.summary).join('；')}`;
  }
  if (CLAIMED_DONE.test(text)) {
    return `${text}\n\n⚠️ 我这边没查到刚写进去的记录，明细里可能看不到这笔。要是没记上，把金额再说一遍，我重记。`;
  }
  return content;
}

async function sendChat(text) {
  const content = String(text || '').trim();
  if (!content || chatBusy) return;
  chatLog.push({ role: 'user', content });
  chatBusy = true;
  saveChat();
  renderChat();
  const input = $('#chat-input');
  input.value = '';
  autoGrow(input);

  try {
    const cfg = state.ai && state.ai.ready ? state.ai : await loadAiConfig();
    if (!cfg.ready) {
      chatLog.push({
        role: 'assistant',
        content: '还没配置 AI 接口。去「设置 → AI 接口」填上地址、模型和 Key，我就能帮你记账了。',
        cta: 'settings',
      });
      return;
    }
    await performTurn();
  } finally {
    chatBusy = false;
    saveChat();
    renderChat();
    render();
  }
}

/** 跑一轮对话并把结果写进 chatLog；限流时留一个「再试一次」按钮。 */
async function performTurn() {
  try {
    const reply = await runChatTurn();
    chatLog.push(reply);
    if (reply.mutated) {
      await refreshAll();
      await reloadMonth();
    }
  } catch (err) {
    const limited = err.status === 429;
    chatLog.push({
      role: 'assistant',
      content: limited ? err.message : `出错了：${err.message}`,
      retryable: limited,
    });
  }
}

/** 点「再试一次」：去掉那条限流提示，重发上一句（用户的原话还在 chatLog 里）。 */
async function retryChatTurn() {
  if (chatBusy) return;
  while (chatLog.length && chatLog[chatLog.length - 1].retryable) chatLog.pop();
  chatBusy = true;
  saveChat();
  renderChat();
  try {
    await performTurn();
  } finally {
    chatBusy = false;
    saveChat();
    renderChat();
    render();
  }
}

function autoGrow(el) {
  if (!el) return;
  el.style.height = 'auto';
  el.style.height = `${Math.min(el.scrollHeight || 44, 120)}px`;
}

$('#chat-input').addEventListener('input', (e) => autoGrow(e.target));
$('#chat-input').addEventListener('keydown', (e) => {
  // 输入法组合中的回车是选词，不是发送。
  if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
    e.preventDefault();
    sendChat(e.target.value);
  }
});
$('#btn-chat-send').onclick = () => sendChat($('#chat-input').value);
$('#chat-log').addEventListener('click', (e) => {
  const suggest = e.target.closest('[data-suggest]');
  if (suggest) return sendChat(suggest.dataset.suggest);
  if (e.target.closest('[data-retry-turn]')) return retryChatTurn();
  const cmp = e.target.closest('[data-compare-month]');
  if (cmp) {
    return openTxSheet({
      month: cmp.dataset.compareMonth,
      category: cmp.dataset.compareCategory || null,
      compare: true,
    });
  }
  const trip = e.target.closest('[data-trip-id]');
  if (trip) {
    return openTripSheet({
      tripId: trip.dataset.tripId,
      category: trip.dataset.tripCategory || null,
    });
  }
  const rev = e.target.closest('[data-review-month]');
  if (rev) {
    const category = rev.dataset.reviewCategory || null;
    return category
      ? openTxSheet({ month: rev.dataset.reviewMonth, category })
      : gotoMonth(rev.dataset.reviewMonth);
  }
});

$('#sheet')?.addEventListener('click', (e) => {
  if (e.target.id === 'sheet' || e.target.closest('[data-sheet-close]')) closeSheet();
});
$('#btn-chat-clear').onclick = () => {
  if (!chatLog.length) return toast('还没有对话');
  if (!confirm('清空对话记录？账本数据不受影响。')) return;
  chatLog = [];
  saveChat();
  renderChat();
};

// --------------------------------------------------------------------- 语音输入

// 录音走浏览器的 MediaRecorder，转文字复用同一个 AI 接口的
// /audio/transcriptions（OpenAI Whisper 兼容）。不引第三方 SDK。
const MIC_MAX_MS = 60000;
let recorder = null;
let recChunks = [];
let recTimer = null;

const micSupported = () => !!(navigator.mediaDevices?.getUserMedia && window.MediaRecorder);

function micSetRecording(on) {
  const btn = $('#btn-chat-mic');
  if (btn) {
    btn.classList.toggle('recording', on);
    btn.querySelector('.mic-icon').textContent = on ? '⏹' : '🎙️';
  }
  const input = $('#chat-input');
  if (input) input.placeholder = on ? '正在听… 说完点一下 ■ 停止' : '例如：午饭 38，地铁 6 块';
}

/** Safari 只认 audio/mp4，Chrome 认 webm，挑一个能用的。 */
function pickAudioMime() {
  const candidates = ['audio/webm;codecs=opus', 'audio/webm', 'audio/mp4', 'audio/ogg'];
  for (const type of candidates) {
    if (window.MediaRecorder?.isTypeSupported?.(type)) return type;
  }
  return '';
}

async function transcribeBlob(blob) {
  const mime = blob.type || 'audio/webm';
  if (LOCAL_MODE) {
    if (!localApi) localApi = await localApiReady;
    try {
      const data = await localApi.handle('/api/ai/transcribe', {
        method: 'POST',
        body: { audio: blob, mime },
      });
      return data.text;
    } catch (err) {
      throw new Error(err.message || '语音转写失败');
    }
  }
  const res = await fetch('/api/ai/transcribe', {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': mime },
    body: blob,
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { error: text };
  }
  if (!res.ok) {
    if (res.status === 401 && state.view) showAuth();
    throw new Error(data.error || `语音转写失败 (${res.status})`);
  }
  return data.text;
}

function stopRecording() {
  clearTimeout(recTimer);
  recTimer = null;
  if (recorder && recorder.state !== 'inactive') recorder.stop();
}

async function startRecording() {
  if (!micSupported()) {
    toast('这个浏览器不支持录音，可以用键盘上的语音键', 5000);
    return;
  }
  const cfg = state.ai?.ready ? state.ai : await loadAiConfig().catch(() => null);
  if (!cfg?.ready) {
    toast('先到「设置 → AI 接口」填好地址和 Key');
    navigate('settings');
    return;
  }

  let stream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    toast(
      err.name === 'NotAllowedError'
        ? '没有麦克风权限，请在浏览器设置里允许后再试'
        : `打不开麦克风：${err.message}`,
      6000,
    );
    return;
  }

  const mime = pickAudioMime();
  recorder = new MediaRecorder(stream, mime ? { mimeType: mime } : undefined);
  recChunks = [];
  recorder.ondataavailable = (e) => {
    if (e.data && e.data.size) recChunks.push(e.data);
  };
  recorder.onstop = async () => {
    stream.getTracks().forEach((t) => t.stop());
    const blob = new Blob(recChunks, { type: recorder?.mimeType || mime || 'audio/webm' });
    recorder = null;
    recChunks = [];
    micSetRecording(false);
    if (blob.size < 1000) {
      toast('没录到声音，再说一次');
      return;
    }
    toast('正在转成文字…', 8000);
    try {
      const text = (await transcribeBlob(blob)).trim();
      if (!text) {
        toast('没听清，再说一次');
        return;
      }
      const input = $('#chat-input');
      input.value = text;
      autoGrow(input);
      sendChat(text);
    } catch (err) {
      toast(err.message, 6000);
    }
  };

  recorder.start();
  micSetRecording(true);
  clearTimeout(recTimer);
  recTimer = setTimeout(stopRecording, MIC_MAX_MS);
}

$('#btn-chat-mic').onclick = () => {
  if (recorder) return stopRecording();
  startRecording().catch((err) => {
    micSetRecording(false);
    toast(err.message, 6000);
  });
};

// 不支持录音的浏览器（例如老版 iOS）干脆不显示麦克风，免得点了没反应。
if (!micSupported()) $('#btn-chat-mic')?.classList.add('hidden');

// ------------------------------------------------------------------ 版本信息

/** 当前页面版本（来自 ?v=）对 仓库里 sw.js 的版本，判断手机端是不是最新。 */
async function checkVersion() {
  $('#ver-current').textContent = ASSET_VERSION ? `v${ASSET_VERSION}` : '未知';
  let latest = 0;
  try {
    // 带时间戳绕开缓存，问一次线上真正的 sw.js。
    const res = await fetch(`sw.js?ts=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) latest = parseSwVersion(await res.text());
  } catch {
    /* 离线：latest 留 0，界面提示查不到 */
  }
  const s = versionState({ current: ASSET_VERSION, latest });
  $('#ver-latest').textContent = latest ? `v${latest}` : '查不到';
  const hint = $('#ver-hint');
  hint.textContent = s.hint;
  hint.className = `muted small ${s.status === 'stale' ? 'neg' : s.status === 'current' ? 'pos' : ''}`;
  $('#btn-force-update').classList.toggle('hidden', s.status !== 'stale');
  $('#ver-set-meta').textContent = ASSET_VERSION ? `v${ASSET_VERSION}` : '—';
  return s;
}

/** 清掉 Service Worker 的缓存再刷新，手机上就会拿到新版本。 */
async function forceUpdate() {
  const btn = $('#btn-force-update');
  btn.disabled = true;
  btn.textContent = '更新中…';
  try {
    const reg = await navigator.serviceWorker?.getRegistration();
    await reg?.update();
    if (window.caches) {
      const keys = await caches.keys();
      await Promise.all(keys.map((k) => caches.delete(k)));
    }
  } catch {
    /* 清不掉也照样刷新一次 */
  }
  location.reload();
}

// ------------------------------------------------------------- 设置页折叠

$('#view-settings').addEventListener('click', (e) => {
  const head = e.target.closest('.set-head');
  if (!head) return;
  const item = head.closest('.set-item');
  const wasOpen = item.classList.contains('open');
  openSettingsSection(wasOpen ? null : item.dataset.set);
});

$('#btn-check-version').onclick = async () => {
  const s = await checkVersion();
  if (s.status === 'current') toast('已是最新');
  if (s.status === 'stale') toast('有新版本，点「立即更新」', 4000);
};
$('#btn-force-update').onclick = () => forceUpdate();

// --------------------------------------------------------------- AI 接口配置

$('#btn-ai-providers').onclick = () => openProviderSheet();

document.addEventListener('click', (e) => {
  // 「拿 Key」是外链，别让整行点击把它吞掉。
  if (e.target.closest('.prov-key')) return;
  const row = e.target.closest('[data-provider]');
  if (!row) return;
  const [group, index] = row.dataset.provider.split(':');
  const p = AI_PROVIDERS[group]?.[Number(index)];
  if (p) applyProvider(p);
});

$('#btn-ai-save').onclick = async () => {
  try {
    await saveAiConfig();
    toast('AI 接口已保存');
  } catch (e) {
    toast(e.message);
  }
};

// 测试连接会先保存当前填写的配置，再发一句最短的请求。
$('#btn-ai-test').onclick = async () => {
  const btn = $('#btn-ai-test');
  btn.disabled = true;
  btn.textContent = '测试中…';
  try {
    await saveAiConfig();
    const data = await api('/api/ai/chat', {
      method: 'POST',
      body: { messages: [{ role: 'user', content: '只回复两个字：正常' }] },
    });
    const reply = data?.choices?.[0]?.message?.content || '正常';
    toast(`连接正常：${String(reply).slice(0, 24)}`, 4000);
  } catch (e) {
    toast(`连接失败：${e.message}`, 6000);
  } finally {
    btn.disabled = false;
    btn.textContent = '测试连接';
  }
};

// 交易点击 -> 编辑 / 删除
document.addEventListener('click', async (e) => {
  const row = e.target.closest('[data-tx]');
  if (!row) return;
  const tx = state.transactions.find((t) => t.id === Number(row.dataset.tx));
  if (!tx) return;
  openModal(
    '编辑记录',
    `<label class="field"><span>金额</span><input id="m-amount" type="text" inputmode="decimal" value="${Math.abs(tx.amount)}"></label>
     <label class="field"><span>分类</span><select id="m-category">${state.categories
       .map((c) => `<option ${c.name === tx.category ? 'selected' : ''}>${esc(c.name)}</option>`)
       .join('')}</select></label>
     <label class="field"><span>备注</span><input id="m-note" type="text" value="${esc(tx.note)}"></label>
     <label class="field"><span>日期</span><input id="m-date" type="date" value="${tx.date}"></label>
     <button class="btn danger-ghost block" id="m-delete">删除这笔记录</button>`,
    async () => {
      const v = Number($('#m-amount').value.replace(/[^\d.-]/g, ''));
      if (!v) throw new Error('请输入金额');
      await api(`/api/transactions/${tx.id}`, {
        method: 'PATCH',
        body: {
          amount: tx.amount < 0 ? -Math.abs(v) : Math.abs(v),
          category: $('#m-category').value,
          note: $('#m-note').value.trim(),
          date: $('#m-date').value,
        },
      });
      toast('已更新');
    },
  );
  $('#m-delete').onclick = async () => {
    const isTransfer = tx.category === '转账' && tx.transfer_id;
    if (!confirm(isTransfer ? '这是转账记录，将同时删除另一条。确认删除？' : '确认删除这笔记录？')) return;
    await api(`/api/transactions/${tx.id}?transfer=1`, { method: 'DELETE' });
    closeModal();
    await refreshAll();
    await reloadMonth();
    toast('已删除');
  };
});

// -------------------------------------------------------------------- 弹窗

function openModal(title, bodyHtml, onOk, okLabel = '保存') {
  $('#modal-title').textContent = title;
  $('#modal-body').innerHTML = bodyHtml;
  $('#btn-modal-ok').textContent = okLabel;
  $('#modal').classList.remove('hidden');
  $('#btn-modal-ok').onclick = async () => {
    try {
      await onOk();
      closeModal();
    } catch (e) {
      toast(e.message);
    }
  };
}
function closeModal() {
  $('#modal').classList.add('hidden');
}
$('#btn-modal-cancel').onclick = closeModal;
$('#modal').addEventListener('click', (e) => {
  if (e.target.id === 'modal') closeModal();
});

// --------------------------------------------------------------------- 预算

$('#btn-edit-budget').onclick = () => {
  const expenseCats = state.categories.filter((c) => c.kind === 'expense');
  const cur = Object.fromEntries((state.summary?.budgets || []).map((b) => [b.category, b.monthly_limit]));
  openModal(
    '设置月度预算',
    `<p class="muted small">填 0 表示不限制。</p>` +
      expenseCats
        .map(
          (c) =>
            `<label class="field"><span>${c.icon} ${esc(c.name)}</span><input data-budget="${esc(c.name)}" type="text" inputmode="decimal" value="${cur[c.name] ?? ''}" placeholder="0"></label>`,
        )
        .join(''),
    async () => {
      const inputs = $$('[data-budget]');
      for (const el of inputs) {
        const val = Number(el.value.replace(/[^\d.-]/g, '')) || 0;
        await api('/api/budgets', {
          method: 'POST',
          body: { category: el.dataset.budget, monthly_limit: val },
        });
      }
      await refreshAll();
      render();
      toast('预算已更新');
    },
  );
};

// ------------------------------------------------------------ 明细筛选 / 分页

let searchTimer;
$('#filter-q').addEventListener('input', (e) => {
  state.filters.q = e.target.value.trim();
  clearTimeout(searchTimer);
  searchTimer = setTimeout(async () => {
    await loadTransactions(true);
    renderList();
  }, 280);
});

$('#filter-accounts').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-filter-account]');
  if (!btn) return;
  state.filters.accountId = btn.dataset.filterAccount || null;
  await loadTransactions(true);
  renderList();
});

$('#filter-categories').addEventListener('click', async (e) => {
  const btn = e.target.closest('[data-filter-category]');
  if (!btn) return;
  state.filters.category = btn.dataset.filterCategory || null;
  await loadTransactions(true);
  renderList();
});

$('#btn-more').onclick = async () => {
  await loadTransactions(false);
  renderList();
};

// ---------------------------------------------------------------- 导入 / 导出

let pendingImport = null;

function readFileAsText(file) {
  return new Promise((resolve, reject) => {
    const fr = new FileReader();
    fr.onload = () => resolve(String(fr.result));
    fr.onerror = () => reject(new Error('读取文件失败'));
    fr.readAsText(file, 'utf-8');
  });
}

$('#import-file').addEventListener('change', async (e) => {
  const file = e.target.files[0];
  if (!file) return;
  pendingImport = { name: file.name, text: await readFileAsText(file) };
  $('#import-file-name').textContent = `已选择：${file.name}`;
  $('#import-file-name').className = 'file-name';
  $('#btn-import-preview').textContent = `预览「${file.name}」`;
});

async function doImport(dryRun) {
  if (!pendingImport) return toast('请先选择 CSV 或 JSON 文件');
  const accountId = $('#import-account').value;
  const isJson = /\.json$/i.test(pendingImport.name) || pendingImport.text.trim().startsWith('[');
  let result;
  if (isJson) {
    let rows;
    try {
      const parsed = JSON.parse(pendingImport.text);
      rows = Array.isArray(parsed) ? parsed : parsed.transactions;
    } catch {
      throw new Error('JSON 解析失败');
    }
    if (!Array.isArray(rows)) throw new Error('JSON 里没有找到交易数组');
    result = await api('/api/import', {
      method: 'POST',
      body: { rows, default_account_id: accountId, dry_run: dryRun },
    });
  } else {
    result = await api('/api/import/csv', {
      method: 'POST',
      body: { csv: pendingImport.text, default_account_id: accountId, dry_run: dryRun },
    });
  }

  const box = $('#import-report');
  box.classList.remove('hidden');
  box.innerHTML = `
    <p class="${result.imported ? 'ok' : 'muted'}"><strong>${dryRun ? '预览结果' : '导入完成'}：</strong>
      成功 ${result.imported} 条，跳过 ${result.skipped} 条</p>
    ${
      result.errors.length
        ? `<p class="bad">问题明细（最多 50 条）：</p><ul>${result.errors
            .map((x) => `<li>第 ${x.line} 行：${esc(x.message)}</li>`)
            .join('')}</ul>`
        : ''
    }
    ${
      result.preview.length
        ? `<details><summary>查看明细</summary><ul>${result.preview
            .map((p) => `<li>第 ${p.line} 行 · ${p.status} · ${p.date} · ${money(p.amount)} · ${esc(p.category || '')} ${esc(p.note || '')}</li>`)
            .join('')}</ul></details>`
        : ''
    }`;
  if (!dryRun && result.imported) {
    await refreshAll();
    await reloadMonth();
    toast(`已导入 ${result.imported} 条记录`);
  }
}

$('#btn-import-preview').onclick = async () => {
  try {
    await doImport(true);
    const box = $('#import-report');
    box.insertAdjacentHTML(
      'beforeend',
      `<button class="btn primary block" id="btn-import-run" style="margin-top:10px">确认导入</button>`,
    );
    $('#btn-import-run').onclick = async () => {
      try {
        await doImport(false);
      } catch (e) {
        toast(e.message);
      }
    };
  } catch (e) {
    toast(e.message);
  }
};

// ------------------------------------------------------------------ 自动化令牌

async function loadToken() {
  if (LOCAL_MODE) return; // 纯手机模式没有公网地址，快捷指令不适用
  const me = await api('/api/me');
  const box = $('#token-box');
  if (!me.has_api_token) {
    state.token = null;
    box.textContent = '尚未生成令牌';
    $('#btn-token-revoke').classList.add('hidden');
    return;
  }
  box.textContent = '令牌已生成（出于安全考虑不在这里显示，重置后会展示新的令牌）';
  $('#btn-token-revoke').classList.remove('hidden');
}

$('#btn-token').onclick = async () => {
  const { token } = await api('/api/token', { method: 'POST' });
  state.token = token;
  $('#token-box').textContent = token;
  $('#btn-token-revoke').classList.remove('hidden');
  await navigator.clipboard?.writeText(token).catch(() => {});
  toast('令牌已生成并复制');
};

$('#btn-token-revoke').onclick = async () => {
  if (!confirm('撤销后，快捷指令将无法再记账。确认撤销？')) return;
  await api('/api/token', { method: 'DELETE' });
  state.token = null;
  await loadToken();
  toast('令牌已撤销');
};

$('#btn-copy-cmd').onclick = async () => {
  const origin = location.origin;
  const t = state.token || 'YOUR_TOKEN';
  const text = `curl -X POST "${origin}/api/quick?token=${t}" -H "Content-Type: application/json" -d '{"amount":38.5,"category":"餐饮","note":"午饭"}'`;
  await navigator.clipboard?.writeText(text).catch(() => {});
  toast('示例已复制，可粘到快捷指令的「获取 URL 内容」');
};

// --------------------------------------------------------------------- 退出

$('#btn-change-password').onclick = () =>
  openModal(
    '修改密码',
    `<label class="field"><span>当前密码</span><input id="p-old" type="password" autocomplete="current-password"></label>
     <label class="field"><span>新密码（至少 6 位）</span><input id="p-new" type="password" autocomplete="new-password"></label>
     <p class="muted small">修改后所有设备都需要重新登录。</p>`,
    async () => {
      await api('/api/password', {
        method: 'POST',
        body: { current_password: $('#p-old').value, new_password: $('#p-new').value },
      });
      toast('密码已修改，请重新登录');
      showAuth(false);
    },
  );

$('#btn-logout').onclick = async () => {
  if (!confirm('退出登录？')) return;
  await api('/api/logout', { method: 'POST' });
  showAuth(false);
};

// ---------------------------------------------------------- 备份 / 恢复（纯手机模式）

$('#btn-export-csv')?.addEventListener('click', async () => {
  try {
    await downloadFile('/api/export.csv', `账本-${todayStr()}.csv`);
    toast('已导出 CSV');
  } catch (e) {
    toast(e.message);
  }
});

$('#btn-export-json')?.addEventListener('click', async () => {
  try {
    await downloadFile('/api/export.json', `账本-${todayStr()}.json`);
    toast('已导出 JSON');
  } catch (e) {
    toast(e.message);
  }
});

$('#btn-backup')?.addEventListener('click', async () => {
  try {
    await downloadFile('/api/backup', `账本备份-${todayStr()}.json`);
    localStorage.setItem('money_last_backup', new Date().toISOString());
    toast('备份已导出，请存到「文件」App 或 iCloud');
  } catch (e) {
    toast(e.message);
  }
});

$('#btn-restore')?.addEventListener('click', () => $('#restore-file')?.click());

$('#restore-file')?.addEventListener('change', async (e) => {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const text = await file.text();
    let data;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error('不是有效的 JSON 文件');
    }
    if (!Array.isArray(data.accounts) || !Array.isArray(data.transactions)) {
      throw new Error('这不是本应用导出的备份文件');
    }
    if (!confirm(`将用备份覆盖当前数据（${data.accounts.length} 个账户、${data.transactions.length} 笔记录）。\n当前数据会被替换，确定继续？`)) {
      return;
    }
    const r = await api('/api/restore', { method: 'POST', body: { data } });
    await refreshAll();
    await loadTransactions(true);
    render();
    toast(`已恢复 ${r.accounts} 个账户、${r.transactions} 笔记录`);
  } catch (err) {
    toast(err.message);
  }
});

$('#btn-wipe')?.addEventListener('click', async () => {
  if (!confirm('清空所有账户和流水？此操作无法撤销，建议先导出备份。')) return;
  if (!confirm('再确认一次：真的要清空全部账目吗？')) return;
  try {
    await api('/api/wipe', { method: 'POST' });
    await refreshAll();
    await loadTransactions(true);
    render();
    toast('已清空');
  } catch (e) {
    toast(e.message);
  }
});

// ---------------------------------------------------------------- 启动 & PWA

// 出问题时把错误显示出来，避免只看到界面没反应。
window.addEventListener('error', (e) => {
  const msg = e.error?.message || e.message || '未知错误';
  console.error(e.error || e);
  if (typeof toast === 'function') toast(`出错了：${msg}`, 5000);
});
window.addEventListener('unhandledrejection', (e) => {
  const msg = e.reason?.message || String(e.reason);
  console.error(e.reason);
  if (typeof toast === 'function') toast(`出错了：${msg}`, 5000);
});

if ('serviceWorker' in navigator) {
  // 首次访问时 Service Worker 会立刻接管（clients.claim），这会触发
  // controllerchange；此时页面本来就是新的，再 reload 一次纯属白等一整个加载。
  // 只有「本来就有旧版本在控制」时才需要重载去换新代码。
  const hadController = !!navigator.serviceWorker.controller;

  window.addEventListener('load', async () => {
    try {
      // updateViaCache:'none' 保证 sw.js 本身永远从网络取，避免旧版本被长期钉住。
      const reg = await navigator.serviceWorker.register('/sw.js', { updateViaCache: 'none' });
      reg.update();
    } catch {
      /* 离线缓存不可用不影响正常使用 */
    }
  });

  // 新版本接管后自动重载一次，确保页面跑的是最新代码。
  let reloaded = false;
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (reloaded || !hadController) return;
    reloaded = true;
    location.reload();
  });
}

boot().catch((e) => {
  console.error(e);
  showBootError(e);
});
