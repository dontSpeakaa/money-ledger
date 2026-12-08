/*
 * AI 记账助手测试：工具执行 + AI 接口配置 + 转发给服务商的那一层。
 *
 * 工具跑的是真实业务逻辑（public/local-api.js 的完整实现，内存 driver），
 * 只有「服务商返回的 HTTP 响应」是假的 —— 那一步必须联网，不能真调。
 *
 * 用法：node scripts/ai-test.mjs
 */
import { readFileSync } from 'node:fs';
import { AI_PROVIDERS } from '../public/ai-providers.js';
import { createLocalApi, memoryDriver } from '../public/local-api.js';
import { withFailureNotice } from '../public/chat-guard.js';
import { parseSwVersion, versionState } from '../public/version.js';
import {
  MAX_ATTEMPTS,
  describeAiError,
  fetchProvider,
  nextRetryDelay,
  parseRetryAfter,
} from '../public/ai-retry.js';
import {
  AI_TOOLS,
  buildReview,
  buildSystemPrompt,
  buildTripReport,
  compareSpending,
  listTrips,
  normalizeDate,
  normalizeDirection,
  pickAccount,
  runTool,
  setTripStore,
  tripDays,
} from '../public/ai-tools.js';

let pass = 0;
let fail = 0;
const check = (desc, actual, expected) => {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a === e) {
    console.log(`  ✓ ${desc}`);
    pass += 1;
  } else {
    console.log(`  ✗ ${desc}\n      得到 ${a}\n      期望 ${e}`);
    fail += 1;
  }
};
const ok = (desc, cond) => check(desc, !!cond, true);

async function expectError(desc, fn, status) {
  try {
    await fn();
    check(desc, '没有报错', `错误 ${status}`);
  } catch (err) {
    check(desc, err.status, status);
  }
}

/** 假的 OpenAI 兼容接口：记录请求，按 handler 返回。 */
function stubProvider(handler) {
  const calls = [];
  globalThis.fetch = async (url, opts) => {
    const body = JSON.parse(opts.body);
    calls.push({ url, headers: opts.headers, body });
    const out = (await handler(body, calls.length)) || {};
    return {
      ok: (out.status || 200) < 400,
      status: out.status || 200,
      text: async () => JSON.stringify(out.json ?? {}),
    };
  };
  return calls;
}

const TODAY = '2026-11-27';

const api = createLocalApi(memoryDriver());
const call = (path, opts) => api.handle(path, opts);

console.log('== 1. 工具定义与提示词 ==');

const toolNames = AI_TOOLS.map((t) => t.function.name);
for (const n of [
  'record_transaction',
  'get_daily_summary',
  'get_month_summary',
  'list_transactions',
  'list_accounts',
  'create_account',
  'update_account',
  'delete_account',
  'transfer_money',
  'delete_transaction',
]) {
  ok(`工具 ${n} 已注册`, toolNames.includes(n));
}
ok('每个工具都有 JSON Schema', AI_TOOLS.every((t) => t.function.parameters?.type === 'object'));
check('日期「今天」归一化', normalizeDate('今天', TODAY), TODAY);
check('日期「昨天」归一化', normalizeDate('昨天', TODAY), '2026-11-26');
check('日期斜杠归一化', normalizeDate('2026/1/5', TODAY), '2026-01-05');
check('按名字挑账户', pickAccount([{ name: '招商银行' }, { name: '微信' }], '招行')?.name, '招商银行');
check('挑不到返回 null', pickAccount([{ name: '微信' }], '支付宝'), null);

await call('/api/setup', { method: 'POST', body: { username: 'me', password: 'secret123' } });
const bank = (await call('/api/accounts', { method: 'POST', body: { name: '招商银行', initial_balance: 10000 } })).id;
await call('/api/accounts', { method: 'POST', body: { name: '微信', type: 'wechat', initial_balance: 200 } });
await call('/api/accounts', { method: 'POST', body: { name: '信用卡', type: 'credit', initial_balance: -1500 } });

const prompt = buildSystemPrompt({
  accounts: (await call('/api/accounts')).accounts,
  categories: (await call('/api/categories')).categories,
  today: TODAY,
});
ok('提示词带今天日期', prompt.includes(TODAY));
ok('提示词带账户余额', prompt.includes('招商银行'));
ok('提示词带支出分类', prompt.includes('餐饮'));
ok('提示词带收入分类', prompt.includes('工资'));

console.log('== 2. 记账工具（自动归类） ==');

const recorded = await runTool(
  'record_transaction',
  {
    items: [
      { amount: 38, direction: 'expense', category: '餐饮', note: '午饭' },
      { amount: 6, direction: 'expense', category: '交通', note: '地铁', account: '微信' },
      { amount: 12000, direction: 'income', category: '工资', note: '月薪', date: TODAY },
    ],
  },
  call,
  { today: TODAY },
);
check('三笔都记上', recorded.items.length, 3);
check('支出为负、收入为正', recorded.items.map((i) => i.amount), [-38, -6, 12000]);
ok('回执可读', recorded.summary.includes('餐饮') && recorded.summary.includes('交通'));

const listed = await call(`/api/transactions?month=2026-11`);
check('流水条数', listed.total, 3);
check(
  '账户名正确落库',
  listed.transactions.map((t) => t.account_name).sort(),
  ['微信', '招商银行', '招商银行'],
);

const noAmount = await runTool(
  'record_transaction',
  { items: [{ amount: 0, direction: 'expense' }] },
  call,
  { today: TODAY },
);
check('金额为 0 被拒', noAmount.ok, false);

console.log('== 3. 查今天收支 ==');

const daily = await runTool('get_daily_summary', {}, call, { today: TODAY });
check('今天收入', daily.income, 12000);
check('今天支出', daily.expense, 44);
check('今天结余', daily.net, 11956);
check('今天笔数', daily.count, 3);
ok('回执含分类小计', daily.summary.includes('餐饮'));

const emptyDay = await runTool('get_daily_summary', { date: '2026-11-01' }, call, { today: TODAY });
check('没记账的日期笔数为 0', emptyDay.count, 0);

const month = await runTool('get_month_summary', { month: '2026-11' }, call);
check('本月支出', month.expense, 44);
check('净资产', month.net_worth, 10000 + 200 - 1500 + 11956);

const found = await runTool('list_transactions', { month: '2026-11', keyword: '地铁' }, call);
check('关键词搜索命中 1 条', found.total, 1);

console.log('== 4. 账户由 AI 配置 ==');

const created = await runTool(
  'create_account',
  { name: '支付宝', type: 'alipay', balance: 520.5 },
  call,
);
ok('新建账户成功', created.ok && created.mutated);
check('重复新建被拦下', (await runTool('create_account', { name: '支付宝' }, call)).ok, false);

const calibrated = await runTool(
  'update_account',
  { account: '招行', balance: 8888 },
  call,
);
check('按名字模糊校准余额', calibrated.balance, 8888);
ok('回执说明是校准', calibrated.summary.includes('校准'));

const renamed = await runTool('update_account', { account: '支付宝', name: '支付宝余额' }, call);
ok('改名成功', renamed.ok);
check(
  '改名后账户列表可见',
  (await runTool('list_accounts', {}, call)).accounts.some((a) => a.name === '支付宝余额'),
  true,
);

const transfer = await runTool(
  'transfer_money',
  { from: '招商银行', to: '信用卡', amount: 1000 },
  call,
  { today: TODAY },
);
ok('转账成功', transfer.ok);
check(
  '转账后信用卡余额',
  (await call('/api/accounts')).accounts.find((a) => a.name === '信用卡').balance,
  -500,
);

const removedAccount = await runTool('delete_account', { account: '支付宝余额' }, call);
ok('删除账户成功', removedAccount.ok);
check(
  '删除后账户数',
  (await call('/api/accounts?all=1')).accounts.length,
  3,
);

console.log('== 5. 删除流水 ==');

const target = (await call('/api/transactions?month=2026-11')).transactions.find(
  (t) => t.note === '地铁',
);
const del = await runTool('delete_transaction', { id: target.id }, call);
ok('删除流水成功', del.ok);
// 今天原有 3 笔，转账又加了转出 / 转入 2 笔，删掉地铁那笔后剩 4 笔。
check(
  '删除后今天笔数',
  (await runTool('get_daily_summary', {}, call, { today: TODAY })).count,
  4,
);

console.log('== 6. AI 接口配置 ==');

const initial = await call('/api/ai/config');
check('初始未配置', initial.ready, false);
check('初始无 Key', initial.has_key, false);
await expectError(
  '地址必须是 http(s)',
  () => call('/api/ai/config', { method: 'POST', body: { base_url: 'ftp://x', model: 'm' } }),
  400,
);
await expectError(
  '有地址没模型被拒',
  () => call('/api/ai/config', { method: 'POST', body: { base_url: 'https://api.x.com/v1' } }),
  400,
);

const saved = await call('/api/ai/config', {
  method: 'POST',
  body: { base_url: 'https://api.deepseek.com/v1/', model: 'deepseek-chat', api_key: 'sk-secret' },
});
check('保存后就绪', saved.ready, true);
check('末尾斜杠被去掉', saved.base_url, 'https://api.deepseek.com/v1');
check('不回传 Key', JSON.stringify(saved).includes('sk-secret'), false);

const kept = await call('/api/ai/config', {
  method: 'POST',
  body: { base_url: 'https://api.deepseek.com/v1', model: 'deepseek-reasoner' },
});
check('只改模型时保留 Key', kept.has_key, true);
check('模型已更新', kept.model, 'deepseek-reasoner');

console.log('== 7. 转发给服务商（假接口） ==');

await expectError(
  '空对话被拒',
  () => call('/api/ai/chat', { method: 'POST', body: { messages: [] } }),
  400,
);

const calls = stubProvider((body) => ({
  json: {
    id: 'chatcmpl-1',
    choices: [{ index: 0, message: { role: 'assistant', content: '好' }, finish_reason: 'stop' }],
  },
}));

const reply = await call('/api/ai/chat', {
  method: 'POST',
  body: { messages: [{ role: 'user', content: '你好' }], tools: AI_TOOLS },
});
check('透传模型回复', reply.choices[0].message.content, '好');
check('请求打到 /chat/completions', calls[0].url, 'https://api.deepseek.com/v1/chat/completions');
check('带上 Bearer Key', calls[0].headers.Authorization, 'Bearer sk-secret');
check('模型名取自配置', calls[0].body.model, 'deepseek-reasoner');
check('工具一起转发', calls[0].body.tools.length, AI_TOOLS.length);
check('默认不开流式', calls[0].body.stream, false);

const errorCalls = stubProvider(() => ({
  status: 401,
  json: { error: { message: 'Invalid API key' } },
}));
await expectError(
  '服务商报错转成 502',
  () => call('/api/ai/chat', { method: 'POST', body: { messages: [{ role: 'user', content: 'hi' }] } }),
  502,
);
check('错误只发一次', errorCalls.length, 1);

console.log('== 8. 一轮完整对话（模型调工具 → 回填 → 再回答） ==');

let step = 0;
stubProvider((body) => {
  step += 1;
  if (step === 1) {
    return {
      json: {
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_1',
                  type: 'function',
                  function: {
                    name: 'record_transaction',
                    arguments: JSON.stringify({
                      items: [
                        { amount: 25.5, direction: 'expense', category: '餐饮', note: '咖啡' },
                      ],
                    }),
                  },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
    };
  }
  // 第二次请求里必须带着 tool 结果，否则模型无法接上下文。
  const toolMsg = body.messages.find((m) => m.role === 'tool');
  return {
    json: {
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: toolMsg ? '记好了：餐饮 25.50' : '缺少工具结果',
          },
          finish_reason: 'stop',
        },
      ],
    },
  };
});

async function chatTurn(userText, callFn = call) {
  const messages = [
    { role: 'system', content: buildSystemPrompt({ today: TODAY }) },
    { role: 'user', content: userText },
  ];
  const actions = [];
  const cards = [];
  for (let i = 0; i < 4; i += 1) {
    const data = await callFn('/api/ai/chat', {
      method: 'POST',
      body: { messages, tools: AI_TOOLS },
    });
    const msg = data.choices[0].message;
    if (!msg.tool_calls?.length) return { content: msg.content, actions, cards };
    messages.push({ role: 'assistant', content: msg.content || '', tool_calls: msg.tool_calls });
    for (const c of msg.tool_calls) {
      const result = await runTool(c.function.name, JSON.parse(c.function.arguments), callFn, {
        today: TODAY,
      });
      actions.push({ ok: result.ok !== false, summary: result.summary });
      if (result.card) cards.push(result.card);
      messages.push({ role: 'tool', tool_call_id: c.id, content: JSON.stringify(result) });
    }
  }
  return { content: '超时', actions, cards };
}

const turn = await chatTurn('刚买了杯咖啡 25.5');
ok('模型最终回复带工具结果', turn.content.includes('餐饮 25.50'));
check('产生一条工具回执', turn.actions.length, 1);
const afterChat = await call(`/api/transactions?month=2026-11`);
check(
  '对话里记的账真的落库',
  afterChat.transactions.some((t) => t.note === '咖啡' && t.amount === -25.5),
  true,
);

console.log('== 9. 语音转文字（纯手机模式） ==');

const api2 = createLocalApi(memoryDriver());
const call2 = (path, opts) => api2.handle(path, opts);
await call2('/api/setup', { method: 'POST', body: { username: 'me', password: 'demo123456' } });

const clip = (type = 'audio/webm', text = 'fakeaudio') => new Blob([text], { type });

await expectError(
  '没配置接口时拒绝转写',
  () => call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip() } }),
  400,
);

await call2('/api/ai/config', {
  method: 'POST',
  body: { base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', api_key: 'sk-audio' },
});
check('转写模型默认 whisper-1', (await call2('/api/ai/config')).transcribe_model, 'whisper-1');
await expectError(
  '没有录音时拒绝',
  () => call2('/api/ai/transcribe', { method: 'POST', body: {} }),
  400,
);
await expectError(
  '不支持的音频格式被拒',
  () => call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip('audio/x-weird') } }),
  400,
);

let audioCall = null;
globalThis.fetch = async (url, opts) => {
  audioCall = { url, opts };
  return { ok: true, status: 200, text: async () => JSON.stringify({ text: ' 午饭 38 ' }) };
};

const heard = await call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip() } });
check('返回识别文字', heard.text, '午饭 38');
check('请求打到 /audio/transcriptions', audioCall.url, 'https://api.openai.com/v1/audio/transcriptions');
check('带上 Bearer Key', audioCall.opts.headers.Authorization, 'Bearer sk-audio');
check('默认模型 whisper-1', audioCall.opts.body.get('model'), 'whisper-1');
check('文件名带扩展名', audioCall.opts.body.get('file').name, 'audio.webm');
check('录音原样上传', await audioCall.opts.body.get('file').text(), 'fakeaudio');

await call2('/api/ai/config', {
  method: 'POST',
  body: { transcribe_model: 'gpt-4o-mini-transcribe' },
});
await call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip() } });
check('可换成别的转写模型', audioCall.opts.body.get('model'), 'gpt-4o-mini-transcribe');
check('聊天模型不受影响', (await call2('/api/ai/config')).model, 'gpt-4o-mini');

// 聊天和语音可以分开配置：DeepSeek 聊天 + OpenAI 转写
await call2('/api/ai/config', {
  method: 'POST',
  body: { base_url: 'https://api.deepseek.com/v1', transcribe_base_url: 'https://api.openai.com/v1/' },
});
await call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip() } });
check('转写走单独的地址', audioCall.url, 'https://api.openai.com/v1/audio/transcriptions');
check('单独地址末尾斜杠去掉', (await call2('/api/ai/config')).transcribe_base_url, 'https://api.openai.com/v1');
await call2('/api/ai/config', { method: 'POST', body: { transcribe_base_url: '' } });
await call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip() } });
check('清空后回落到聊天地址', audioCall.url, 'https://api.deepseek.com/v1/audio/transcriptions');

globalThis.fetch = async () => ({
  ok: false,
  status: 400,
  text: async () => JSON.stringify({ error: { message: 'Audio file could not be read' } }),
});
await expectError(
  '服务商报错转成 502',
  () => call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip() } }),
  502,
);

globalThis.fetch = async () => ({ ok: true, status: 200, text: async () => JSON.stringify({ text: '   ' }) });
await expectError(
  '识别结果为空时报错',
  () => call2('/api/ai/transcribe', { method: 'POST', body: { audio: clip() } }),
  502,
);

console.log('== 10. 消费侦探：同期对比 / 复盘 / 卡片 ==');

const cmp = compareSpending({
  month: '2026-11',
  throughDay: 27,
  current: [
    { date: '2026-11-02', category: '打车', amount: -80 },
    { date: '2026-11-10', category: '打车', amount: -200 },
    { date: '2026-11-12', category: '餐饮', amount: -100 },
    { date: '2026-11-29', category: '打车', amount: -999 },
  ],
  previous: [
    { date: '2026-10-05', category: '打车', amount: -100 },
    { date: '2026-10-09', category: '餐饮', amount: -150 },
    { date: '2026-10-28', category: '打车', amount: -500 },
  ],
});
check('本月只算到同期那天', cmp.current.expense, 380);
check('上月也只算到同一天', cmp.previous.expense, 250);
check('差额', cmp.delta, 130);
check('多花最多的分类', cmp.top, '打车');
check('该分类的差额', cmp.top_delta, 180);
check('分类按差额降序', cmp.categories.map((c) => c.category), ['打车', '餐饮']);
check('少花的分类是负数', cmp.categories[1].delta, -50);

const leap = compareSpending({
  month: '2026-03',
  throughDay: 31,
  current: [{ date: '2026-03-31', category: '餐饮', amount: -10 }],
  previous: [
    { date: '2026-02-27', category: '餐饮', amount: -3 },
    { date: '2026-02-28', category: '餐饮', amount: -7 },
  ],
});
check('上月天数不够时对齐月末', leap.previous_through_day, 28);
check('月末那天的账也算进同期', leap.previous.expense, 10);

const review = buildReview({
  month: '2026-10',
  transactions: [
    { date: '2026-10-01', category: '工资', amount: 12000 },
    { date: '2026-10-05', category: '打车', amount: -100 },
    { date: '2026-10-28', category: '打车', amount: -500 },
    { date: '2026-10-09', category: '餐饮', amount: -150 },
  ],
  previous: [{ date: '2026-09-10', category: '餐饮', amount: -600 }],
});
check('复盘总支出', review.total_expense, 750);
check('复盘总收入', review.total_income, 12000);
check('日均按整月天数', review.avg_per_day, 24.19);
check('最大一笔', [review.biggest.category, review.biggest.amount], ['打车', 500]);
check(
  '分类占比',
  review.top_categories.map((c) => [c.category, c.share]),
  [
    ['打车', 80],
    ['餐饮', 20],
  ],
);
check('和上月比', review.vs_previous.delta, 150);

// 工具层：真的走 /api/transactions 取数，不另开后门
const api3 = createLocalApi(memoryDriver());
const call3 = (path, opts) => api3.handle(path, opts);
await call3('/api/setup', { method: 'POST', body: { username: 'me', password: 'demo123456' } });
const cash = (await call3('/api/accounts', { method: 'POST', body: { name: '现金', initial_balance: 5000 } }))
  .id;
const spend = (date, category, amount) =>
  call3('/api/transactions', {
    method: 'POST',
    body: { account_id: cash, date, category, amount: -amount },
  });
await spend('2026-10-05', '打车', 100);
await spend('2026-10-09', '餐饮', 150);
await spend('2026-11-03', '打车', 380);
await spend('2026-11-12', '餐饮', 100);

const detective = await runTool('analyze_spending', {}, call3, { today: TODAY });
check('卡片类型', detective.card.type, 'compare');
check('两期合计', [detective.card.current.expense, detective.card.previous.expense], [480, 250]);
check('多花金额', detective.card.delta, 230);
check('指出多花最多的分类', detective.card.top, '打车');
ok('摘要点出打车', detective.summary.includes('打车'));
ok('摘要带金额', detective.summary.includes('230.00'));

const reviewTool = await runTool('month_review', { month: '2026-10' }, call3, { today: TODAY });
check('复盘卡类型', reviewTool.card.type, 'review');
check('复盘总支出', reviewTool.card.total_expense, 250);
ok('复盘摘要含日均', reviewTool.summary.includes('日均'));
check('没有支出的月份不出卡', (await runTool('month_review', { month: '2026-08' }, call3, { today: TODAY })).card, null);

// 卡片要能跟着这一轮对话回到前端
await call3('/api/ai/config', {
  method: 'POST',
  body: { base_url: 'https://api.openai.com/v1', model: 'gpt-4o-mini', api_key: 'sk-detective' },
});
let step2 = 0;
stubProvider((body) => {
  step2 += 1;
  if (step2 === 1) {
    return {
      json: {
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: '',
              tool_calls: [
                {
                  id: 'call_detective',
                  type: 'function',
                  function: { name: 'analyze_spending', arguments: '{}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      },
    };
  }
  const toolMsg = body.messages.find((m) => m.role === 'tool');
  return {
    json: {
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: toolMsg ? '比上月同期多花 ¥230.00，主要是打车。' : '缺少工具结果',
          },
          finish_reason: 'stop',
        },
      ],
    },
  };
});

const turn2 = await chatTurn('这个月怎么花多了？', call3);
check('卡片跟着消息回到前端', turn2.cards.length, 1);
check('前端拿到的是对比卡', turn2.cards[0].type, 'compare');
ok('模型看得到工具算出来的数', turn2.content.includes('230'));
check('查询类工具不发回执', detective.receipt, false);
check('记账工具照旧发回执', turn.actions[0].ok, true);

console.log('== 11. 行程账本：旅游花了多少 ==');

const tripCalc = buildTripReport({
  trip: { id: 't1', name: '云南', start: '2026-11-21', end: '2026-11-24' },
  today: TODAY,
  transactions: [
    { date: '2026-11-20', category: '餐饮', amount: -999 },
    { date: '2026-11-21', category: '旅行', amount: -1200 },
    { date: '2026-11-22', category: '住宿', amount: -800 },
    { date: '2026-11-22', category: '餐饮', amount: -200 },
    { date: '2026-11-23', category: '转账', amount: -500 },
    { date: '2026-11-23', category: '工资', amount: 3000 },
    { date: '2026-11-24', category: '打车', amount: -100 },
    { date: '2026-11-25', category: '餐饮', amount: -50 },
  ],
});
check('只算起止区间内的支出', tripCalc.total, 2300);
check('笔数', tripCalc.count, 4);
check('天数含首尾', tripCalc.days, 4);
check('日均按天数摊', tripCalc.avg_per_day, 575);
check('最大一笔', [tripCalc.biggest.category, tripCalc.biggest.amount], ['旅行', 1200]);
check('分类按金额降序', tripCalc.categories.map((c) => c.category), ['旅行', '住宿', '餐饮', '打车']);
check('占比', tripCalc.categories[0].share, 52.17);
check('转账和收入不算', tripCalc.categories.some((c) => c.category === '转账' || c.category === '工资'), false);
check('行程天数（进行中算到今天）', tripDays({ start: '2026-11-21' }, TODAY), 7);

// 行程存在注入的存储里（浏览器是 localStorage），测试用内存版
const tripData = [];
setTripStore({
  load: () => tripData,
  save: (list) => {
    tripData.length = 0;
    tripData.push(...list);
  },
});
check('一开始没有行程', listTrips().length, 0);

const api4 = createLocalApi(memoryDriver());
const call4 = (path, opts) => api4.handle(path, opts);
await call4('/api/setup', { method: 'POST', body: { username: 'me', password: 'demo123456' } });
const cash4 = (await call4('/api/accounts', { method: 'POST', body: { name: '现金', initial_balance: 10000 } }))
  .id;
const spend4 = (date, category, amount) =>
  call4('/api/transactions', {
    method: 'POST',
    body: { account_id: cash4, date, category, amount: -amount },
  });
await spend4('2026-11-21', '旅行', 1200);
await spend4('2026-11-22', '住宿', 800);
await spend4('2026-11-24', '餐饮', 200);
await spend4('2026-11-25', '餐饮', 50);

const noTrip = await runTool('trip_report', {}, call4, { today: TODAY });
check('还没开始行程时不出卡', noTrip.card, null);
ok('提示怎么开始一趟', noTrip.summary.includes('去云南旅游'));

const started = await runTool('start_trip', { name: '云南', start: '2026-11-21' }, call4, { today: TODAY });
check('开始后是进行中', [started.trip.name, started.trip.start, started.trip.end], ['云南', '2026-11-21', null]);
ok('摘要说清从哪天算', started.summary.includes('2026-11-21'));
ok('系统提示带上当前行程', buildSystemPrompt({ today: TODAY }).includes('云南（2026-11-21 起，进行中）'));

const inTrip = await runTool(
  'record_transaction',
  { items: [{ amount: 200, direction: 'expense', category: '餐饮', note: '晚饭', date: '2026-11-23' }] },
  call4,
  { today: TODAY },
);
ok('行程期间记账会标注算进哪趟', inTrip.summary.includes('云南'));

const ongoing = await runTool('trip_report', {}, call4, { today: TODAY });
check('行程卡类型', ongoing.card.type, 'trip');
check('进行中：算到今天为止的全部支出', ongoing.card.total, 2450);
check('进行中的天数', ongoing.card.days, 7);
check('进行中标记', ongoing.card.ongoing, true);
ok('摘要带总额', ongoing.summary.includes('2450.00'));

const ended = await runTool('end_trip', { end: '2026-11-24' }, call4, { today: TODAY });
check('结束后不再进行中', ended.card.ongoing, false);
check('结束后只算到结束那天（11-25 那笔不算）', ended.card.total, 2400);
check('结束后笔数', ended.card.count, 4);
check('结束后天数', ended.card.days, 4);
check('结束时间写回存储', listTrips()[0].end, '2026-11-24');
ok('结束摘要带总额', ended.summary.includes('2400.00'));

const byName = await runTool('trip_report', { name: '云南' }, call4, { today: TODAY });
check('按名字查同一趟', byName.card.total, 2400);
check('名字对不上不出卡', (await runTool('trip_report', { name: '西藏' }, call4, { today: TODAY })).card, null);

await runTool('start_trip', { name: '三亚', start: '2026-11-26' }, call4, { today: TODAY });
check('已经结束的行程不会被改写', listTrips()[0].end, '2026-11-24');
await runTool('start_trip', { name: '西藏', start: '2026-11-28' }, call4, { today: TODAY });
check('新行程会把进行中的上一趟收尾到前一天', listTrips().find((t) => t.name === '三亚').end, '2026-11-27');
const empty = await runTool('end_trip', {}, call4, { today: TODAY });
check('没花钱的行程也出卡', [empty.card.total, empty.card.count], [0, 0]);
ok('没花钱时说清楚', empty.summary.includes('没有支出记录'));

check('三个行程工具都注册了', ['start_trip', 'end_trip', 'trip_report'].filter((n) => !toolNames.includes(n)), []);

console.log('== 12. 版本信息与免费/收费服务商 ==');

check('读得到 shell 缓存版本', parseSwVersion("const CACHE = 'money-shell-v11';"), 11);
check('读得到 local 缓存版本', parseSwVersion("const CACHE = 'money-local-v11';"), 11);
check('读不到就当 0', parseSwVersion('nothing here'), 0);
check('仓库更新了要提示', versionState({ current: 11, latest: 12 }).status, 'stale');
check('版本一致就是最新', versionState({ current: 11, latest: 11 }).status, 'current');
check('本机比仓库新', versionState({ current: 12, latest: 11 }).status, 'ahead');
check('查不到仓库版本', versionState({ current: 11, latest: 0 }).status, 'unknown');

const read = (f) => readFileSync(new URL(`../public/${f}`, import.meta.url), 'utf8');
const htmlVersion = Number(read('index.html').match(/app\.js\?v=(\d+)/)[1]);
check('sw.js 缓存版本 == index.html 的 ?v=', parseSwVersion(read('sw.js')), htmlVersion);
const stalePrecache = [...read('sw.js').matchAll(/\?v=(\d+)/g)]
  .map((m) => Number(m[1]))
  .filter((v) => v !== htmlVersion);
check('sw.js 预缓存里的版本都一致', stalePrecache, []);
const staleImports = [...read('app.js').matchAll(/from '\.\/[a-z-]+\.js\?v=(\d+)'/g)]
  .map((m) => Number(m[1]))
  .filter((v) => v !== htmlVersion);
check('app.js 里的模块版本都一致', staleImports, []);

check('免费清单够用', AI_PROVIDERS.free.length >= 3, true);
check('收费清单够用', AI_PROVIDERS.paid.length >= 3, true);
const incomplete = [...AI_PROVIDERS.free, ...AI_PROVIDERS.paid].filter(
  (p) => !p.name || !p.model || !p.note || !/^https:\/\//.test(p.base_url) || !/^https:\/\//.test(p.key_url),
);
check('每个服务商都填全了', incomplete, []);
check(
  '免费和收费不重名',
  AI_PROVIDERS.free.filter((f) => AI_PROVIDERS.paid.some((p) => p.name === f.name)).map((p) => p.name),
  [],
);

console.log('== 13. 设置页：折叠栏 + 不重复要 Key ==');

const html = read('index.html');
const appSrc = read('app.js');
const sets = [...html.matchAll(/<section class="set-item[^"]*" data-set="([a-z]+)"/g)].map((m) => m[1]);
check('设置页一栏一个折叠块', sets, ['ai', 'import', 'automation', 'backup', 'data', 'version']);
check(
  '默认全部收起',
  (html.match(/class="set-head" type="button" aria-expanded="false"/g) || []).length,
  sets.length,
);
check(
  '每栏内容默认隐藏',
  (html.match(/class="set-body stack-sm hidden"/g) || []).length,
  sets.length,
);
check('设置里没有分类管理入口', /settings-categories|btn-add-category/.test(html), false);
check('app.js 也不再引用分类入口', /settings-categories|btn-add-category/.test(appSrc), false);

const applyBody = appSrc.slice(
  appSrc.indexOf('function applyProvider'),
  appSrc.indexOf('/** 折叠状态下也能看出 AI 配好没有。 */'),
);
ok('选服务商时不清空 Key 输入框', applyBody.length > 0 && !/ai-key'\)\.value\s*=/.test(applyBody));
ok('同一家服务商复用已存的 Key', /function savedKeyFor/.test(appSrc) && /normBase\(cfg\.base_url\)/.test(appSrc));

console.log('== 14. 限流 429：自动重试 + 说人话的提示 ==');

check('Retry-After 秒数', parseRetryAfter('3'), 3);
check('Retry-After 缺失', parseRetryAfter(''), 0);
check('Retry-After 是过去的日期', parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT'), 0);
const future = Math.round((Date.now() + 6000) / 1000);
const futureHeader = new Date(future * 1000).toUTCString();
ok('Retry-After 是日期就换算成秒', Math.abs(parseRetryAfter(futureHeader) - 6) <= 2);

check('429 第一次失败等 1.5 秒', nextRetryDelay({ status: 429, failures: 1 }), 1500);
check('429 第二次失败等 4 秒', nextRetryDelay({ status: 429, failures: 2 }), 4000);
check('试满 3 次就不再试', nextRetryDelay({ status: 429, failures: 3 }), 0);
check('503 / 529 也重试', [nextRetryDelay({ status: 503, failures: 1 }), nextRetryDelay({ status: 529, failures: 1 })], [1500, 1500]);
check('400 不重试', nextRetryDelay({ status: 400, failures: 1 }), 0);
check('服务商给了 Retry-After 就听它的', nextRetryDelay({ status: 429, failures: 1, retryAfterSec: 8 }), 8000);
check('但最多等 10 秒', nextRetryDelay({ status: 429, failures: 1, retryAfterSec: 60 }), 10000);

const limitMsg = describeAiError({ status: 429, detail: '您的账户已达到速率限制' });
ok('429 提示说清是限流', /限流/.test(limitMsg) && /429/.test(limitMsg));
ok('429 提示告诉用户怎么办', /等半分钟/.test(limitMsg) && /换一家/.test(limitMsg));
ok('429 提示带上服务商原话', limitMsg.includes('您的账户已达到速率限制'));
ok('重试过会说重试过', /自动重试过/.test(describeAiError({ status: 429, retried: true })));
ok('401 提示检查 Key', /Key/.test(describeAiError({ status: 401 })));
ok('404 提示检查地址和模型', /接口地址/.test(describeAiError({ status: 404 })));
ok('500 提示服务商出问题', /服务商那边/.test(describeAiError({ status: 500 })));

const fakeRes = (status, body = '', headers = {}) => ({
  ok: status >= 200 && status < 300,
  status,
  text: async () => body,
  headers: { get: (k) => headers[String(k).toLowerCase()] ?? null },
});

// 连续 3 次 429：重试两次后放弃，错误状态是 429，等的是 1.5s + 4s
{
  const waits = [];
  let calls = 0;
  let thrown = null;
  try {
    await fetchProvider(
      'https://example.test/chat/completions',
      { method: 'POST' },
      {
        fetchImpl: async () => {
          calls += 1;
          return fakeRes(429, JSON.stringify({ error: { message: '您的账户已达到速率限制，请您控制请求频率' } }));
        },
        sleepImpl: async (ms) => waits.push(ms),
      },
    );
  } catch (err) {
    thrown = err;
  }
  check('一直 429 会试满 3 次', calls, MAX_ATTEMPTS);
  check('重试的等待节奏', waits, [1500, 4000]);
  check('最后抛出的状态是 429（前端好识别）', thrown?.status, 429);
  ok('错误信息说清是限流', /限流/.test(thrown?.message || ''));
}

// 第二次就成功：说明重试真的救回来了
{
  let calls = 0;
  const waits = [];
  const out = await fetchProvider(
    'https://example.test/chat/completions',
    {},
    {
      fetchImpl: async () => {
        calls += 1;
        return calls === 1
          ? fakeRes(429, '{"error":{"message":"rate limit"}}', { 'retry-after': '2' })
          : fakeRes(200, '{"choices":[{"message":{"content":"记好了"}}]}');
      },
      sleepImpl: async (ms) => waits.push(ms),
    },
  );
  check('限流后重试成功', calls, 2);
  check('按 Retry-After 等 2 秒', waits, [2000]);
  ok('返回的是成功的那次内容', out.text.includes('记好了'));
}

// 非限流错误不重试，直接抛
{
  let calls = 0;
  let thrown = null;
  try {
    await fetchProvider('https://example.test/x', {}, {
      fetchImpl: async () => {
        calls += 1;
        return fakeRes(400, '{"error":{"message":"bad request"}}');
      },
      sleepImpl: async () => {},
    });
  } catch (err) {
    thrown = err;
  }
  check('400 不重试', calls, 1);
  check('400 归一成 502', thrown?.status, 502);
  check('保留服务商原始状态码', thrown?.providerStatus, 400);
}

const serverSrc = readFileSync(new URL('../server/index.js', import.meta.url), 'utf8');
const localSrc = read('local-api.js');
const swSrc = read('sw.js');
ok('服务器模式用同一套重试', /from '\.\.\/public\/ai-retry\.js'/.test(serverSrc) && /fetchProvider\(/.test(serverSrc));
ok('纯手机模式用同一套重试', /from '\.\/ai-retry\.js'/.test(localSrc) && /fetchProvider\(/.test(localSrc));
ok('离线缓存里有 ai-retry.js', /'\/ai-retry\.js'/.test(swSrc));

console.log('== 15. 「公积金入账」记不上：自动建账户 + 方向容错 ==');
{
  const fresh = createLocalApi(memoryDriver());
  const call2 = (path, opts) => fresh.handle(path, opts);
  await call2('/api/setup', { method: 'POST', body: { username: 'me', password: 'secret123' } });

  // 账本一个账户都没有时，第一笔也得记上（App 里没有手动加账户的入口）
  const first = await runTool(
    'record_transaction',
    { items: [{ amount: 38, direction: 'expense', category: '餐饮', note: '午饭' }] },
    call2,
    { today: TODAY },
  );
  check('空账本第一笔也记上', first.items.length, 1);
  check(
    '自动垫了一个现金账户',
    (await call2('/api/accounts')).accounts.map((a) => a.name),
    ['现金'],
  );

  // 核心场景：账本里没有「公积金」，说一句「公积金入账 3000」
  const fund = await runTool(
    'record_transaction',
    {
      items: [
        { amount: 3000, direction: 'income', category: '其他收入', note: '公积金入账', account: '公积金' },
      ],
    },
    call2,
    { today: TODAY },
  );
  ok('公积金这笔记上了', fund.ok && fund.items[0].account === '公积金');
  ok('回执说明顺手建了账户', fund.summary.includes('公积金'));
  const nov = await call2('/api/transactions?month=2026-11');
  ok(
    '明细里能看到这笔',
    nov.transactions.some((t) => t.amount === 3000 && t.account_name === '公积金'),
  );
  const fundAcc = (await call2('/api/accounts')).accounts.find((a) => a.name === '公积金');
  check('公积金余额 3000', fundAcc.balance, 3000);
  check('公积金按 other 类型建', fundAcc.type, 'other');

  // 模型把 direction 写成中文，不能静默记成支出
  check('「收入」认成 income', normalizeDirection('收入'), 'income');
  check('「入账」认成 income', normalizeDirection('入账'), 'income');
  check('「支出」认成 expense', normalizeDirection('支出'), 'expense');
  check('空值兜底 expense', normalizeDirection(''), 'expense');
  const cn = await runTool(
    'record_transaction',
    { items: [{ amount: 500, direction: '收入', category: '其他收入', account: '公积金' }] },
    call2,
    { today: TODAY },
  );
  check('中文「收入」记成 +500', cn.items[0].amount, 500);

  // items 传成单个对象、或干脆平铺在参数上
  const single = await runTool(
    'record_transaction',
    { items: { amount: 60, direction: 'expense', category: '餐饮' } },
    call2,
    { today: TODAY },
  );
  check('items 是对象也能记', single.items.length, 1);
  const flat = await runTool(
    'record_transaction',
    { amount: 100, direction: 'income', category: '其他收入' },
    call2,
    { today: TODAY },
  );
  check('参数平铺也能记', flat.items.length, 1);

  // 账户名其实是分类名时，不该建出同名账户
  const cat = await runTool(
    'record_transaction',
    { items: [{ amount: 30, direction: 'expense', category: '餐饮', account: '餐饮' }] },
    call2,
    { today: TODAY },
  );
  ok(
    '不会建出叫「餐饮」的账户',
    !(await call2('/api/accounts')).accounts.some((a) => a.name === '餐饮'),
  );
  ok('这笔仍记上了', cat.ok);

  // 真的记不上时，回执里要带原因，前端才能显示成 ⚠️
  const bad = await runTool(
    'record_transaction',
    { items: [{ amount: 0, direction: 'income', account: '公积金' }] },
    call2,
    { today: TODAY },
  );
  check('金额 0 记不上', bad.ok, false);
  ok('回执带原因', bad.summary.includes('金额无效'));
}

console.log('== 16. 短句记账：「猫粮363 工商」 ==');
{
  const fresh = createLocalApi(memoryDriver());
  const call2 = (path, opts) => fresh.handle(path, opts);
  await call2('/api/setup', { method: 'POST', body: { username: 'me', password: 'secret123' } });

  // 模型最理想的输出：account 填好了
  const ideal = await runTool(
    'record_transaction',
    { items: [{ amount: 363, direction: 'expense', category: '宠物', note: '猫粮', account: '工商' }] },
    call2,
    { today: TODAY },
  );
  ok('理想输出能记上', ideal.ok && ideal.items[0].amount === -363);
  check('建了「工商」账户', (await call2('/api/accounts')).accounts.map((a) => a.name), ['工商']);
  check('「工商」按储蓄卡建', (await call2('/api/accounts')).accounts[0].type, 'bank');

  // 模型偷懒：account 没填，整句塞进 note
  const sloppy = await runTool(
    'record_transaction',
    { items: [{ amount: 88, direction: 'expense', category: '餐饮', note: '午饭88 微信' }] },
    call2,
    { today: TODAY },
  );
  ok('note 里带账户名也能认', sloppy.ok && sloppy.items[0].account === '微信');
  check('note 里不留金额和账户名', sloppy.items[0].note, '午饭');
  check('微信按 wechat 建', (await call2('/api/accounts')).accounts.find((a) => a.name === '微信').type, 'wechat');

  // 账户名和 note 粘在一起、没空格
  const glued = await runTool(
    'record_transaction',
    { items: [{ amount: 363, direction: 'expense', category: '宠物', note: '猫粮363 工商' }] },
    call2,
    { today: TODAY },
  );
  check('粘连的 note 只剩「猫粮」', glued.items[0].note, '猫粮');
  check('还是记在「工商」上', glued.items[0].account, '工商');

  // 「工商」要能命中已有的「工商银行」，不能建出第二个账户
  const bank = await runTool(
    'record_transaction',
    { items: [{ amount: 20, direction: 'expense', category: '餐饮', note: '咖啡', account: '工商' }] },
    call2,
    { today: TODAY },
  );
  const names = (await call2('/api/accounts')).accounts.map((a) => a.name);
  check('没有重复建账户', names.filter((n) => n.includes('工商')).length, 1);
  check('余额累加到同一账户', (await call2('/api/accounts')).accounts.find((a) => a.name === '工商').balance, -746);

  // 金额带单位
  const unit = await runTool(
    'record_transaction',
    { items: [{ amount: '363元', direction: 'expense', category: '宠物', note: '猫粮', account: '工商' }] },
    call2,
    { today: TODAY },
  );
  ok('「363元」认成 363', unit.ok && unit.items[0].amount === -363);

  // 别名（工行 / 招行）也认得
  check('「工行」命中工商', pickAccount(await call2('/api/accounts').then((r) => r.accounts), '工行').name, '工商');
  check(
    '「招行」能新建招商',
    (await runTool(
      'record_transaction',
      { items: [{ amount: 5, direction: 'expense', category: '餐饮', note: '水', account: '招行' }] },
      call2,
      { today: TODAY },
    )).items[0].account,
    '招行',
  );

  // 提示词要教会模型这种句式
  const prompt = buildSystemPrompt({ accounts: [], categories: [], today: TODAY });
  ok('提示词带短句例子', prompt.includes('猫粮363 工商') && prompt.includes('account'));

  // 空账本的第一笔就是这种短句：直接按 note 里的账户建，不要多垫一个「现金」
  const blank = createLocalApi(memoryDriver());
  const call3 = (path, opts) => blank.handle(path, opts);
  await call3('/api/setup', { method: 'POST', body: { username: 'me', password: 'secret123' } });
  const first = await runTool(
    'record_transaction',
    { items: [{ amount: 363, direction: 'expense', category: '宠物', note: '猫粮363 工商' }] },
    call3,
    { today: TODAY },
  );
  check('空账本只建「工商」', (await call3('/api/accounts')).accounts.map((a) => a.name), ['工商']);
  ok('第一笔记在「工商」上', first.ok && first.items[0].account === '工商' && first.items[0].note === '猫粮');
}

console.log('== 17. 模型说「记好了」但没写进账本 ==');
{
  const warn = '⚠️ 我这边没查到刚写进去的记录';
  // 一笔没写、也没调工具：必须补一句警告，不能让用户以为记上了
  ok('没调工具就说记好了 → 补警告', withFailureNotice('记好了，猫粮 363，宠物，工商。').includes(warn));
  ok('「已经帮您记录」也算声称成功', withFailureNotice('已经帮您记录到宠物分类了').includes(warn));
  ok('「已为您记上」也算', withFailureNotice('已为您记上，工商卡支出 363').includes(warn));
  ok('「记好啦」也算', withFailureNotice('记好啦～').includes(warn));
  ok('「已入账」也算', withFailureNotice('已入账 363 元').includes(warn));

  // 真的写进去了就别多嘴
  ok('写进去了不加警告', withFailureNotice('记好了', [], true) === '记好了');
  ok('纯回答不加警告', withFailureNotice('今天花了 363 元，都在宠物上。').includes('⚠️') === false);
  ok('问句不加警告', withFailureNotice('这 363 是宠物还是日用？').includes('⚠️') === false);
  ok('汇总里出现「没有记录」不误报', withFailureNotice('本月已经没有记录了。').includes('⚠️') === false);
  ok('模型自己承认没记上就不补', withFailureNotice('没记上，麻烦再说一次金额。').includes('⚠️') === false);

  // 工具报错：带原因，而不是含糊的「记好了」
  const failed = withFailureNotice('记好了', [{ ok: false, summary: '没听清金额，这笔没记。' }], false);
  ok('工具失败时带原因', failed.includes('这次没有写进账本') && failed.includes('没听清金额'));
  ok('已经有 ⚠️ 就不重复加', withFailureNotice('⚠️ 没记上', [{ ok: false, summary: 'x' }], false).match(/⚠️/g).length === 1);
}

console.log(`\n通过 ${pass} 项，失败 ${fail} 项`);
process.exit(fail ? 1 : 0);
