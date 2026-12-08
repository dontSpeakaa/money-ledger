/*
 * AI 记账助手的「工具」：定义 + 执行。
 *
 * 这里只有纯逻辑，不碰 DOM，所以前端（public/app.js）和 node 测试
 * （scripts/ai-test.mjs）跑的是同一份代码。
 *
 * 每个工具最终都落在已有的 /api/* 接口上（记账、账户、汇总、转账），
 * 因此服务器模式和纯手机模式的行为天然一致，不用各写一套。
 */

export const ACCOUNT_TYPE_LABEL = {
  bank: '储蓄卡',
  cash: '现金',
  credit: '信用卡',
  alipay: '支付宝',
  wechat: '微信',
  investment: '投资',
  loan: '贷款/欠款',
  other: '其他',
};

const ACCOUNT_TYPE_ENUM = Object.keys(ACCOUNT_TYPE_LABEL);

export const AI_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'record_transaction',
      description:
        '把用户说的消费或收入记进账本。一次可以传多笔。amount 一律传正数，用 direction 区分收支。',
      parameters: {
        type: 'object',
        properties: {
          items: {
            type: 'array',
            description: '要记的账，按用户说的顺序',
            items: {
              type: 'object',
              properties: {
                amount: { type: 'number', description: '正数金额，例如 38.5' },
                direction: {
                  type: 'string',
                  enum: ['expense', 'income'],
                  description: 'expense=支出，income=收入',
                },
                category: { type: 'string', description: '分类，从系统提示给出的分类里选最接近的一个' },
                note: { type: 'string', description: '简短备注，例如「午饭」' },
                date: { type: 'string', description: 'YYYY-MM-DD；用户没说是哪天就留空，表示今天' },
                account: { type: 'string', description: '账户名称；留空用默认账户' },
              },
              required: ['amount', 'direction'],
            },
          },
        },
        required: ['items'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_daily_summary',
      description:
        '查某一天（默认今天）的收入、支出、结余和明细。用户问「今天花了多少」「今天收支」时用这个。',
      parameters: {
        type: 'object',
        properties: { date: { type: 'string', description: 'YYYY-MM-DD，留空表示今天' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_month_summary',
      description: '查某个月的收支汇总、净资产和支出排行。',
      parameters: {
        type: 'object',
        properties: { month: { type: 'string', description: 'YYYY-MM，留空表示本月' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'analyze_spending',
      description:
        '对比本月和上月同期的花销，找出多花 / 少花在哪些分类。用户问「这个月怎么花多了」「哪里花超了」「为什么这个月花这么多」时调用，会顺带弹出一张对比卡。',
      parameters: {
        type: 'object',
        properties: {
          month: { type: 'string', description: 'YYYY-MM，留空表示本月' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'month_review',
      description:
        '生成某个月的复盘：总支出、日均、最大一笔、分类占比、和上月比。用户说「复盘」「上个月花得怎么样」「帮我总结一下这个月」时调用，会弹出一张复盘卡。',
      parameters: {
        type: 'object',
        properties: {
          month: {
            type: 'string',
            description: 'YYYY-MM，留空表示本月；用户说「上个月」就传上个月',
          },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'start_trip',
      description:
        '开始一趟行程（旅游、出差、回老家）。用户说「这周六去云南旅游」「我出去玩了」时调用，之后这期间的支出都会算进这趟。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '行程名字，例如「云南」「三亚」；没说地点就用「旅行」' },
          start: {
            type: 'string',
            description: 'YYYY-MM-DD；用户说「这周六」就换算成具体日期，没提就从今天算',
          },
          end: { type: 'string', description: 'YYYY-MM-DD；只有用户明确说了结束日期才填，否则留空' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'end_trip',
      description:
        '结束当前行程。用户说「旅游结束了」「我回来了」时调用，会顺便算出这趟花了多少并弹一张卡。',
      parameters: {
        type: 'object',
        properties: {
          end: { type: 'string', description: 'YYYY-MM-DD，留空表示今天结束' },
          name: { type: 'string', description: '行程名字，留空表示正在进行的这趟' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'trip_report',
      description:
        '算一趟行程一共花了多少钱（总额、日均、最大一笔、分类占比），会弹一张行程卡。用户问「这趟旅游花了多少」时调用。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '行程名字；留空表示正在进行的或最近的一趟' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_transactions',
      description: '按月份 / 关键词 / 分类 / 账户查流水。',
      parameters: {
        type: 'object',
        properties: {
          month: { type: 'string', description: 'YYYY-MM，留空表示本月' },
          keyword: { type: 'string', description: '备注或分类关键词' },
          category: { type: 'string' },
          account: { type: 'string' },
          limit: { type: 'number', description: '最多返回多少条，默认 50' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_accounts',
      description: '列出所有账户和当前余额。',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_account',
      description: '新建一个账户（资产）。用户说自己有某张卡、某个钱包时用。',
      parameters: {
        type: 'object',
        properties: {
          name: { type: 'string', description: '账户名称，例如「招商银行」' },
          type: { type: 'string', enum: ACCOUNT_TYPE_ENUM },
          balance: { type: 'number', description: '当前余额；信用卡 / 欠款填负数' },
        },
        required: ['name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_account',
      description:
        '改账户：校准余额、改名、改类型、隐藏。用户说「我招行卡里现在有 5000」时用 balance 校准，不要记成收入。',
      parameters: {
        type: 'object',
        properties: {
          account: { type: 'string', description: '账户名称' },
          balance: { type: 'number', description: '把当前余额改成这个数' },
          name: { type: 'string', description: '新名称' },
          type: { type: 'string', enum: ACCOUNT_TYPE_ENUM },
          archived: { type: 'boolean', description: 'true=隐藏，false=恢复显示' },
        },
        required: ['account'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_account',
      description: '删除账户及其全部流水。删除前必须先跟用户确认一次。',
      parameters: {
        type: 'object',
        properties: { account: { type: 'string' } },
        required: ['account'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'transfer_money',
      description: '账户之间转账，例如还信用卡、把钱从支付宝提到银行卡。',
      parameters: {
        type: 'object',
        properties: {
          from: { type: 'string', description: '转出账户名称' },
          to: { type: 'string', description: '转入账户名称' },
          amount: { type: 'number', description: '正数金额' },
          date: { type: 'string', description: 'YYYY-MM-DD，留空表示今天' },
          note: { type: 'string' },
        },
        required: ['from', 'to', 'amount'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'delete_transaction',
      description: '按 id 删除一笔流水。删除前必须先跟用户确认一次。',
      parameters: {
        type: 'object',
        properties: { id: { type: 'number', description: '流水 id，可从 list_transactions 得到' } },
        required: ['id'],
      },
    },
  },
];

const round2 = (n) => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const pad2 = (n) => String(n).padStart(2, '0');
const isoToday = () => new Date().toISOString().slice(0, 10);
const isoMonth = () => new Date().toISOString().slice(0, 7);

const fmt = (n) => `¥${Math.abs(round2(n)).toFixed(2)}`;
const fmtSigned = (n) => `${n < 0 ? '-' : '+'}${fmt(n)}`;

/** 把「今天 / 昨天 / 2026-11-27」统一成 YYYY-MM-DD。 */
export function normalizeDate(value, today = isoToday()) {
  const s = String(value ?? '').trim();
  if (!s || s === '今天' || s === 'today') return today;
  if (s === '昨天' || s === 'yesterday') {
    return new Date(Date.parse(`${today}T00:00:00Z`) - 86400000).toISOString().slice(0, 10);
  }
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) return `${m[1]}-${pad2(m[2])}-${pad2(m[3])}`;
  return today;
}

function normalizeMonth(value, fallback = isoMonth()) {
  const s = String(value ?? '').trim();
  if (/^\d{4}-\d{2}$/.test(s)) return s;
  const m = s.match(/^(\d{4})[-/](\d{1,2})$/);
  if (m) return `${m[1]}-${pad2(m[2])}`;
  return fallback;
}

/** 系统提示词：带上当天日期、账户和分类，模型才能把话记对分类。 */
export function buildSystemPrompt({ accounts = [], categories = [], today } = {}) {
  const date = normalizeDate(today, isoToday());
  const weekday = '日一二三四五六'[new Date(`${date}T00:00:00Z`).getUTCDay()];
  const active = accounts.filter((a) => !a.archived);
  const accountLines = active.length
    ? active
        .map(
          (a) =>
            `- ${a.name}（${ACCOUNT_TYPE_LABEL[a.type] || '其他'}，余额 ${fmt(a.balance ?? 0)}）`,
        )
        .join('\n')
    : '- 还没有账户（用户第一次提到账户时用 create_account 建一个）';
  const recentTrips = [...listTrips()]
    .sort((a, b) => String(b.start).localeCompare(String(a.start)))
    .slice(0, 3);
  const tripLines = recentTrips.length
    ? recentTrips
        .map((t) => `- ${t.name}（${t.start}${t.end ? ` 到 ${t.end}` : ' 起，进行中'}）`)
        .join('\n')
    : '- 没有记录过行程（用户说要出去玩时用 start_trip 开一趟）';

  const byKind = (kind) =>
    categories
      .filter((c) => (c.kind || 'expense') === kind)
      .map((c) => c.name)
      .join('、') || (kind === 'income' ? '其他收入' : '其他支出');

  return [
    '你是「我的账本」App 里的记账助手。语气像朋友，简短、口语化，只说重点。',
    `今天是 ${date}（周${weekday}）。`,
    '',
    '## 用户当前的账户',
    accountLines,
    '',
    '## 当前行程',
    tripLines,
    '',
    '## 可选分类',
    `支出：${byKind('expense')}`,
    `收入：${byKind('income')}`,
    '',
    '## 规则',
    '1. 用户描述消费或收入时，直接调用 record_transaction 记账，不要反问（只有缺金额时才问）。',
    '2. amount 一律正数，direction 只能是 expense 或 income（英文）；一句话里有多笔就一次传多笔。',
    '3. category 必须从上面同方向的分类里选最接近的一个；实在不合适才用「其他支出」/「其他收入」。',
    '4. 用户问今天 / 某天的收支，先调用 get_daily_summary，照返回的数字回答，不要编造。',
    '5. 只有用户说「账户里现在有多少 / 余额是 X」时才用 update_account 的 balance 校准。',
    '   用户说「入账 / 到账 / 打进 / 发了 / 收到 / 报销下来了」都是钱进来了，要记成 income，不要用 update_account。',
    '6. 用户提到还不存在的账户（公积金、社保、某张卡……）就直接 create_account 建好再记账，不要反问——App 里没有手动加账户的地方。',
    '7. 删除账户或流水前，必须先问一句确认。',
    '8. 记完账用一两句话确认：分类、金额、账户。不要输出 JSON，不要复述规则。',
    '9. 工具返回 ok:false（没记上）时必须如实说没成功、原因是什么，绝对不能说「记好了」。',
    '10. 用户问「这个月怎么花多了」「哪里花超了」时调用 analyze_spending，照返回的数字说，不要自己编原因。',
    '11. 用户说「复盘」「总结一下」时调用 month_review；只念卡上的重点，别再列一遍流水。',
    '12. 用户说要去旅游 / 出差 / 回老家（「这周六去云南」「我出去玩了」）时调用 start_trip；没说结束日期就别填 end。',
    '13. 用户说行程结束（「旅游结束了」「我回来了」）时调用 end_trip，把卡上的总额念出来。',
    '14. 用户问「这趟旅游花了多少」时调用 trip_report；只念重点，别再列一遍流水。',
    '15. 与记账无关的问题简短回答即可。',
    '16. 用户常常只说半句，比如「猫粮363 工商」「打车28微信」：前头的词是花在什么上（放进 note，越短越好），数字是金额，',
    '    最后那个词是账户（工商 / 建行 / 招行 / 微信 / 支付宝 / 现金 / 信用卡……），填进 account，别写进 note。',
    '    这类短句直接记，别追问分类细节，按上面的分类表挑最接近的。',
  ].join('\n');
}

async function fetchAccounts(call) {
  const { accounts } = await call('/api/accounts?all=1');
  return accounts || [];
}

const isSubsequence = (needle, hay) => {
  let i = 0;
  for (const ch of hay) {
    if (ch === needle[i]) i += 1;
    if (i >= needle.length) return true;
  }
  return false;
};

// 银行简称归一：「工行」「工商银行」都算「工商」，免得同一张卡建出两个账户。
const ACCOUNT_ALIAS = {
  工行: '工商',
  工商银行: '工商',
  建行: '建设',
  建设银行: '建设',
  农行: '农业',
  农业银行: '农业',
  中行: '中国银行',
  交行: '交通',
  交通银行: '交通',
  招行: '招商',
  招商银行: '招商',
  邮储: '邮储',
  邮储银行: '邮储',
  邮政: '邮储',
  中信银行: '中信',
  浦发银行: '浦发',
  民生银行: '民生',
  兴业银行: '兴业',
  光大银行: '光大',
  平安银行: '平安',
  华夏银行: '华夏',
  广发银行: '广发',
  北京银行: '北京',
  上海银行: '上海',
};

function accountKey(name) {
  const n = String(name || '').trim().toLowerCase();
  if (!n) return '';
  return ACCOUNT_ALIAS[n] || n.replace(/(银行|储蓄卡|信用卡|卡)$/, '') || n;
}

/** 按名字找账户：精确 → 包含 → 银行简称 → 中文简称（「招行」→「招商银行」）。 */
export function pickAccount(accounts, name) {
  const list = accounts || [];
  const fallback = () => list.find((a) => !a.archived) || list[0] || null;
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return fallback();

  const exact = list.find((a) => a.name.toLowerCase() === needle);
  if (exact) return exact;
  const partial = list.find((a) => {
    const n = a.name.toLowerCase();
    return n.includes(needle) || needle.includes(n);
  });
  if (partial) return partial;
  const key = accountKey(needle);
  if (key) {
    const byKey = list.find((a) => accountKey(a.name) === key);
    if (byKey) return byKey;
    const loose = list.find((a) => {
      const k = accountKey(a.name);
      return k.length >= 2 && (k.includes(key) || key.includes(k));
    });
    if (loose) return loose;
  }
  if (needle.length >= 2) {
    return list.find((a) => isSubsequence(needle, a.name.toLowerCase())) || null;
  }
  return null;
}

/** 模型偶尔把 direction 写成中文（「收入」「入账」），不能静默当成支出。 */
export function normalizeDirection(value, fallback = 'expense') {
  const v = String(value ?? '').trim().toLowerCase();
  if (!v) return fallback;
  if (['income', '收入', '入账', '到账', '进账', '收款', '收到'].some((w) => v.includes(w))) {
    return 'income';
  }
  if (['expense', '支出', '花费', '消费', '付款'].some((w) => v.includes(w))) return 'expense';
  return fallback;
}

/** 名字像账户就按名字猜类型，猜不出来算储蓄卡。 */
function guessAccountType(name) {
  const n = String(name || '');
  if (/信用卡/.test(n)) return 'credit';
  if (/支付宝/.test(n)) return 'alipay';
  if (/微信/.test(n)) return 'wechat';
  if (/现金|钱包/.test(n)) return 'cash';
  if (/贷款|欠款|花呗|白条/.test(n)) return 'loan';
  if (/基金|股票|证券|理财|投资/.test(n)) return 'investment';
  if (/公积金|社保|医保|保险/.test(n)) return 'other';
  return 'bank';
}

/** 模型可能把 items 传成单个对象，也可能干脆平铺在 args 上。 */
function normalizeItems(args) {
  if (Array.isArray(args.items)) return args.items.filter((i) => i && typeof i === 'object');
  if (args.items && typeof args.items === 'object') return [args.items];
  return args.amount !== undefined ? [args] : [];
}

// 「猫粮363 工商」这种短句，模型常把账户名一起塞进 note。长的排前面，先匹配「工商银行」再匹配「工商」。
const ACCOUNT_HINTS = [
  '工商银行', '建设银行', '农业银行', '中国银行', '交通银行', '招商银行', '邮储银行',
  '中信银行', '浦发银行', '民生银行', '兴业银行', '光大银行', '平安银行', '华夏银行',
  '广发银行', '北京银行', '上海银行', '信用卡', '支付宝', '微信', '花呗', '白条',
  '京东', '现金', '工行', '建行', '农行', '中行', '交行', '招行', '邮储', '邮政',
  '工商', '建设', '农业', '交通', '招商', '中信', '浦发', '民生', '兴业', '光大',
  '平安', '华夏', '广发',
].sort((a, b) => b.length - a.length);

/** 从 note 末尾认账户名：「猫粮 工商」→ note「猫粮」+ account「工商」。 */
function splitAccountHint(note) {
  const text = String(note || '').trim();
  if (!text) return { note: '', account: '' };
  const hint = ACCOUNT_HINTS.find((h) => text.endsWith(h));
  if (!hint || text === hint) return { note: text, account: '' };
  return { note: text.slice(0, text.length - hint.length).replace(/[\s,，、:：]+$/, ''), account: hint };
}

/** 「猫粮363」里的金额已经在 amount 上了，note 里别重复。 */
function stripTrailingAmount(note, amount) {
  const text = String(note || '').trim();
  const m = text.match(/^(.*?)[\s¥$]*(\d+(?:\.\d+)?)\s*(?:元|块|圆)?$/);
  if (!m || !m[1]) return text;
  const tail = Number(m[2]);
  if (!Number.isFinite(tail) || Math.abs(tail - Math.abs(amount)) > 0.005) return text;
  return m[1].replace(/[\s,，、:：]+$/, '') || text;
}

async function recordTransaction(args, call, today) {
  const items = normalizeItems(args);
  if (!items.length) return { ok: false, summary: '没有收到要记的账' };

  let accounts = await fetchAccounts(call);
  const created = [];
  const done = [];
  const failed = [];
  let categoryNames = null;
  const isCategory = async (name) => {
    if (!categoryNames) {
      const res = await call('/api/categories');
      categoryNames = new Set((res.categories || []).map((c) => String(c.name).toLowerCase()));
    }
    return categoryNames.has(String(name).toLowerCase());
  };
  const usableName = async (name) =>
    name.length >= 2 && name.length <= 20 && !(await isCategory(name));

  // App 里没有手动加账户的入口，账本空着时得自己建：优先用用户说的账户，没提才垫「现金」。
  if (!accounts.length) {
    const hint =
      items
        .map((i) => String(i?.account || '').trim() || splitAccountHint(i?.note).account)
        .find(Boolean) || '现金';
    const name = (await usableName(hint)) ? hint : '现金';
    const boot = await createAccount({ name, type: guessAccountType(name) }, call);
    if (boot.ok) created.push(name);
    accounts = await fetchAccounts(call);
  }
  if (!accounts.length) return { ok: false, summary: '账本里还没有账户，建「现金」也没成功' };

  for (const raw of items) {
    const amount = Number(String(raw?.amount ?? '').replace(/[,\s¥$元块圆]/g, ''));
    if (!Number.isFinite(amount) || amount === 0) {
      failed.push({ note: raw?.note || '', reason: '金额无效' });
      continue;
    }
    const direction = normalizeDirection(raw.direction);
    let note = String(raw.note || '').trim();
    let wanted = String(raw.account || '').trim();
    if (!wanted) {
      const hint = splitAccountHint(note);
      wanted = hint.account;
      note = hint.note;
    }
    note = stripTrailingAmount(note, amount);

    let account = pickAccount(accounts, wanted);
    if (!account && wanted) {
      // 账户名不是分类名、长度也像个账户，就直接建出来（「公积金」「社保」这类）。
      if (await usableName(wanted)) {
        const made = await createAccount({ name: wanted, type: guessAccountType(wanted) }, call);
        if (made.ok) {
          created.push(wanted);
          accounts = await fetchAccounts(call);
          account = pickAccount(accounts, wanted);
        }
      }
    }
    if (!account) account = pickAccount(accounts, '');

    const category =
      String(raw.category || '').trim() || (direction === 'income' ? '其他收入' : '其他支出');
    const date = normalizeDate(raw.date, today);
    const signed = direction === 'income' ? round2(amount) : round2(-amount);
    try {
      const res = await call('/api/transactions', {
        method: 'POST',
        body: { account_id: account.id, amount: signed, category, note, date },
      });
      done.push({
        id: res.id,
        date,
        category,
        amount: signed,
        note,
        account: account.name,
      });
    } catch (err) {
      failed.push({ note, reason: err.message || '写入失败' });
    }
  }

  const parts = done.map((d) => `${d.category} ${fmtSigned(d.amount)}（${d.account}）`);
  const trip = findActiveTrip(today);
  const inTrip =
    trip && done.some((d) => d.date >= trip.start && d.date <= (trip.end || today));
  const newAccounts = created.length ? `；顺手建了账户「${created.join('」「')}」` : '';
  const summary = done.length
    ? `已记 ${done.length} 笔：${parts.join('、')}${newAccounts}${inTrip ? `（已算进「${trip.name}」之旅）` : ''}`
    : '没有记成功';
  return {
    ok: done.length > 0,
    mutated: done.length > 0 || created.length > 0,
    summary: failed.length
      ? `${summary}；${failed.length} 笔没记上（${failed.map((f) => f.reason).join('、')}）`
      : summary,
    items: done,
    failed,
    created_accounts: created,
  };
}

async function getDailySummary(args, call, today) {
  const date = normalizeDate(args.date, today);
  const { transactions } = await call(
    `/api/transactions?month=${date.slice(0, 7)}&limit=1000`,
  );
  const items = (transactions || []).filter((t) => t.date === date);
  const income = round2(items.filter((t) => t.amount > 0).reduce((s, t) => s + t.amount, 0));
  const expense = round2(items.filter((t) => t.amount < 0).reduce((s, t) => s - t.amount, 0));
  const byCategory = {};
  for (const t of items) {
    if (t.amount >= 0) continue;
    byCategory[t.category] = round2((byCategory[t.category] || 0) - t.amount);
  }
  const catText = Object.entries(byCategory)
    .sort((a, b) => b[1] - a[1])
    .map(([name, v]) => `${name} ${fmt(v)}`)
    .join('、');
  const summary = items.length
    ? `${date}：收入 ${fmt(income)}，支出 ${fmt(expense)}，结余 ${fmtSigned(income - expense)}，共 ${items.length} 笔${catText ? `（${catText}）` : ''}`
    : `${date} 还没有任何记账`;
  return {
    ok: true,
    summary,
    date,
    income,
    expense,
    net: round2(income - expense),
    count: items.length,
    items: items.map((t) => ({
      id: t.id,
      category: t.category,
      amount: t.amount,
      note: t.note,
      account: t.account_name,
    })),
  };
}

async function getMonthSummary(args, call, today) {
  const month = normalizeMonth(args.month, today.slice(0, 7));
  const s = await call(`/api/summary?month=${month}`);
  const top = (s.by_category || [])
    .slice()
    .sort((a, b) => a.total - b.total)
    .slice(0, 5)
    .map((c) => ({ category: c.category, spent: round2(-c.total), n: c.n }));
  const topText = top.map((c) => `${c.category} ${fmt(c.spent)}`).join('、');
  return {
    ok: true,
    summary: `${month}：收入 ${fmt(s.month_summary.income)}，支出 ${fmt(s.month_summary.expense)}，净资产 ${fmt(s.net_worth)}${topText ? `；支出最多：${topText}` : ''}`,
    month,
    income: s.month_summary.income,
    expense: s.month_summary.expense,
    net_worth: s.net_worth,
    top_categories: top,
  };
}

async function listTransactions(args, call, today) {
  const month = normalizeMonth(args.month, today.slice(0, 7));
  const params = new URLSearchParams({ month, limit: String(Number(args.limit) || 50) });
  if (args.keyword) params.set('q', String(args.keyword));
  if (args.category) params.set('category', String(args.category));
  if (args.account) {
    const account = pickAccount(await fetchAccounts(call), args.account);
    if (!account) return { ok: false, summary: `找不到账户「${args.account}」` };
    params.set('account_id', String(account.id));
  }
  const data = await call(`/api/transactions?${params}`);
  const rows = data.transactions || [];
  return {
    ok: true,
    summary: rows.length
      ? `${month} 共 ${data.total} 笔，先看最近 ${rows.length} 笔：${rows
          .slice(0, 8)
          .map((t) => `${t.date.slice(5)} ${t.category} ${fmtSigned(t.amount)}`)
          .join('，')}`
      : `${month} 没有符合条件的流水`,
    total: data.total,
    transactions: rows.map((t) => ({
      id: t.id,
      date: t.date,
      category: t.category,
      amount: t.amount,
      note: t.note,
      account: t.account_name,
    })),
  };
}

async function listAccounts(args, call) {
  const accounts = await fetchAccounts(call);
  return {
    ok: true,
    summary: accounts.length
      ? accounts
          .map((a) => `${a.name} ${fmt(a.balance)}${a.archived ? '（已隐藏）' : ''}`)
          .join('、')
      : '还没有账户',
    accounts: accounts.map((a) => ({
      id: a.id,
      name: a.name,
      type: a.type,
      balance: a.balance,
      archived: !!a.archived,
    })),
  };
}

async function createAccount(args, call) {
  const name = String(args.name || '').trim();
  if (!name) return { ok: false, summary: '账户名称不能为空' };
  const accounts = await fetchAccounts(call);
  const exists = accounts.find((a) => a.name.toLowerCase() === name.toLowerCase());
  if (exists) {
    return { ok: false, summary: `已经有叫「${exists.name}」的账户了，用 update_account 改它` };
  }
  const type = ACCOUNT_TYPE_ENUM.includes(args.type) ? args.type : 'bank';
  const balance = Number(args.balance) || 0;
  const { id } = await call('/api/accounts', {
    method: 'POST',
    body: { name, type, initial_balance: balance },
  });
  return {
    ok: true,
    mutated: true,
    summary: `已新建账户「${name}」（${ACCOUNT_TYPE_LABEL[type]}，余额 ${fmt(balance)}）`,
    account: { id, name, type, balance: round2(balance) },
  };
}

async function updateAccount(args, call) {
  const accounts = await fetchAccounts(call);
  const account = pickAccount(accounts, args.account);
  if (!account) return { ok: false, summary: `找不到账户「${args.account || ''}」` };
  const body = {};
  if (args.balance !== undefined) body.balance = Number(args.balance);
  if (args.name) body.name = String(args.name).trim();
  if (ACCOUNT_TYPE_ENUM.includes(args.type)) body.type = args.type;
  if (args.archived !== undefined) body.archived = !!args.archived;
  if (!Object.keys(body).length) return { ok: false, summary: '没有要修改的内容' };
  const res = await call(`/api/accounts/${account.id}`, { method: 'PATCH', body });
  const changes = [];
  if (body.balance !== undefined) changes.push(`余额校准为 ${fmt(res.balance)}`);
  if (body.name) changes.push(`改名为「${body.name}」`);
  if (body.type) changes.push(`类型改为 ${ACCOUNT_TYPE_LABEL[body.type]}`);
  if (body.archived !== undefined) changes.push(body.archived ? '已隐藏' : '已恢复显示');
  return {
    ok: true,
    mutated: true,
    summary: `「${account.name}」${changes.join('，')}`,
    balance: res.balance,
  };
}

async function deleteAccount(args, call) {
  const accounts = await fetchAccounts(call);
  const account = pickAccount(accounts, args.account);
  if (!account) return { ok: false, summary: `找不到账户「${args.account || ''}」` };
  await call(`/api/accounts/${account.id}`, { method: 'DELETE' });
  return { ok: true, mutated: true, summary: `已删除账户「${account.name}」及其全部流水` };
}

async function transferMoney(args, call, today) {
  const accounts = await fetchAccounts(call);
  const from = pickAccount(accounts, args.from);
  const to = pickAccount(accounts, args.to);
  if (!from) return { ok: false, summary: `找不到转出账户「${args.from || ''}」` };
  if (!to) return { ok: false, summary: `找不到转入账户「${args.to || ''}」` };
  const amount = Math.abs(Number(args.amount) || 0);
  if (!amount) return { ok: false, summary: '转账金额无效' };
  const res = await call('/api/transfers', {
    method: 'POST',
    body: {
      from_account_id: from.id,
      to_account_id: to.id,
      amount,
      date: normalizeDate(args.date, today),
      note: String(args.note || '').trim(),
    },
  });
  return {
    ok: true,
    mutated: true,
    summary: `已转账 ${fmt(amount)}：${from.name} → ${to.name}`,
    transfer_id: res.transfer_id,
  };
}

async function deleteTransaction(args, call) {
  const id = Number(args.id);
  if (!id) return { ok: false, summary: '流水 id 无效' };
  await call(`/api/transactions/${id}?transfer=1`, { method: 'DELETE' });
  return { ok: true, mutated: true, summary: `已删除流水 #${id}` };
}

// ------------------------------------------- 消费侦探：同期对比 / 月度复盘
//
// 纯计算，数据只来自 /api/transactions（两种模式接口一致），所以不用新增后端接口，
// 服务器模式和纯手机模式的结果天然相同。前端（卡片、弹层）和 AI 工具共用这几个函数。

export const monthKeyOf = (date) => String(date || '').slice(0, 7);

export function shiftMonthKey(key, delta) {
  const [y, m] = String(key).split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + delta, 1));
  return `${d.getUTCFullYear()}-${pad2(d.getUTCMonth() + 1)}`;
}

export function daysInMonth(key) {
  const [y, m] = String(key).split('-').map(Number);
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

/** '2026-11' → '11 月'；和今年不同年时带上年份。 */
export function monthShortLabel(key, today = isoToday()) {
  const year = String(key).slice(0, 4);
  const m = Number(String(key).slice(5, 7));
  return year === String(today).slice(0, 4) ? `${m} 月` : `${year} 年 ${m} 月`;
}

const dayOf = (date) => Number(String(date).slice(8, 10));

/** 取截止日（含当天）之前的支出，按分类汇总。 */
function expenseByCategory(rows, cutoff) {
  const map = new Map();
  let total = 0;
  let count = 0;
  for (const t of rows || []) {
    const amount = Number(t.amount) || 0;
    if (amount >= 0 || dayOf(t.date) > cutoff) continue;
    const spent = round2(-amount);
    total = round2(total + spent);
    count += 1;
    const cur = map.get(t.category) || { spent: 0, count: 0 };
    cur.spent = round2(cur.spent + spent);
    cur.count += 1;
    map.set(t.category, cur);
  }
  return { total, count, map };
}

/**
 * 同期对比：本月 1 号到 throughDay，对 上月 1 号到同一天。
 * 上月天数不够时（31 号对 30 天的月）取上月最后一天。
 */
export function compareSpending({
  current = [],
  previous = [],
  month,
  previousMonth,
  throughDay,
} = {}) {
  const curMonth = month || isoMonth();
  const prevMonth = previousMonth || shiftMonthKey(curMonth, -1);
  const day = Math.min(Math.max(Number(throughDay) || 1, 1), daysInMonth(curMonth));
  const prevDay = Math.min(day, daysInMonth(prevMonth));
  const cur = expenseByCategory(current, day);
  const prev = expenseByCategory(previous, prevDay);

  const names = new Set([...cur.map.keys(), ...prev.map.keys()]);
  const categories = [...names]
    .map((name) => {
      const c = cur.map.get(name) || { spent: 0, count: 0 };
      const p = prev.map.get(name) || { spent: 0, count: 0 };
      return {
        category: name,
        current: c.spent,
        previous: p.spent,
        delta: round2(c.spent - p.spent),
        current_count: c.count,
        previous_count: p.count,
      };
    })
    .filter((c) => c.delta !== 0)
    .sort((a, b) => b.delta - a.delta);

  const delta = round2(cur.total - prev.total);
  const top = categories.find((c) => c.delta > 0) || null;
  return {
    month: curMonth,
    previous_month: prevMonth,
    through_day: day,
    previous_through_day: prevDay,
    current: { expense: cur.total, count: cur.count },
    previous: { expense: prev.total, count: prev.count },
    delta,
    ratio: prev.total ? round2((delta / prev.total) * 100) : null,
    first_month: prev.count === 0,
    categories,
    top: top ? top.category : null,
    top_delta: top ? top.delta : 0,
  };
}

/** 整月复盘：总支出、日均、最大一笔、分类占比、和上月比。 */
export function buildReview({ month, transactions = [], previous = [], throughDay } = {}) {
  const key = month || isoMonth();
  const days = Math.min(Math.max(Number(throughDay) || daysInMonth(key), 1), daysInMonth(key));
  let expense = 0;
  let income = 0;
  let count = 0;
  const byCategory = new Map();
  const activeDays = new Set();
  let biggest = null;

  for (const t of transactions || []) {
    const amount = Number(t.amount) || 0;
    if (amount > 0) {
      income = round2(income + amount);
      continue;
    }
    if (amount === 0) continue;
    const spent = round2(-amount);
    expense = round2(expense + spent);
    count += 1;
    activeDays.add(t.date);
    const cur = byCategory.get(t.category) || { spent: 0, count: 0 };
    cur.spent = round2(cur.spent + spent);
    cur.count += 1;
    byCategory.set(t.category, cur);
    if (!biggest || spent > biggest.amount) {
      biggest = { date: t.date, category: t.category, note: t.note || '', amount: spent };
    }
  }

  const top = [...byCategory.entries()]
    .map(([category, v]) => ({
      category,
      spent: v.spent,
      count: v.count,
      share: expense ? round2((v.spent / expense) * 100) : 0,
    }))
    .sort((a, b) => b.spent - a.spent)
    .slice(0, 5);

  const prevExpense = round2(
    (previous || []).reduce((s, t) => s + (Number(t.amount) < 0 ? -Number(t.amount) : 0), 0),
  );
  return {
    month: key,
    days,
    total_expense: expense,
    total_income: income,
    net: round2(income - expense),
    count,
    active_days: activeDays.size,
    avg_per_day: days ? round2(expense / days) : 0,
    biggest,
    top_categories: top,
    vs_previous: (previous || []).length
      ? {
          month: shiftMonthKey(key, -1),
          expense: prevExpense,
          delta: round2(expense - prevExpense),
        }
      : null,
  };
}

// ---------------------------------------------------------------- 行程账本
//
// 一趟行程 = 名字 + 起止日期。算钱时按日期区间取流水，所以不用给流水加字段、
// 也不新增后端接口，服务器模式和纯手机模式算出来完全一样。
// 行程本身存在 setTripStore 注入的存储里（浏览器是 localStorage），不碰账本数据。

let tripStore = null;

/** app.js 注入 { load(), save(list) }；测试里注入内存实现。 */
export function setTripStore(store) {
  tripStore =
    store && typeof store.load === 'function' && typeof store.save === 'function' ? store : null;
}

export function listTrips() {
  try {
    const list = tripStore?.load();
    return Array.isArray(list) ? list.filter((t) => t && t.start) : [];
  } catch {
    return [];
  }
}

function persistTrips(list) {
  try {
    tripStore?.save(list);
  } catch {
    /* 存不下也不影响算账 */
  }
}

const shiftDate = (date, delta) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + delta * 86400000).toISOString().slice(0, 10);

export function findActiveTrip(today = isoToday()) {
  return listTrips().find((t) => !t.end && t.start <= today) || null;
}

function latestTrip(trips) {
  return [...trips].sort((a, b) => String(b.start).localeCompare(String(a.start)))[0] || null;
}

function findTripByName(trips, name) {
  const needle = String(name || '').trim().toLowerCase();
  if (!needle) return null;
  return (
    trips.find((t) => String(t.name).toLowerCase() === needle) ||
    trips.find((t) => String(t.name).toLowerCase().includes(needle)) ||
    trips.find((t) => needle.includes(String(t.name).toLowerCase())) ||
    null
  );
}

/** 行程天数（含首尾）；进行中的算到今天。 */
export function tripDays(trip, today = isoToday()) {
  const end = trip.end || today;
  const ms = Date.parse(`${end}T00:00:00Z`) - Date.parse(`${trip.start}T00:00:00Z`);
  return ms >= 0 ? Math.round(ms / 86400000) + 1 : 1;
}

/** 这趟的账：按日期区间取支出，转账不算。卡片和 AI 共用这一份。 */
export function buildTripReport({ trip, transactions = [], today = isoToday() } = {}) {
  const start = trip.start;
  const end = trip.end || today;
  const byCategory = new Map();
  const days = new Set();
  let total = 0;
  let count = 0;
  let biggest = null;

  for (const t of transactions || []) {
    const amount = Number(t.amount) || 0;
    if (amount >= 0 || t.category === '转账') continue;
    if (String(t.date) < start || String(t.date) > end) continue;
    const spent = round2(-amount);
    total = round2(total + spent);
    count += 1;
    days.add(t.date);
    const cur = byCategory.get(t.category) || { spent: 0, count: 0 };
    cur.spent = round2(cur.spent + spent);
    cur.count += 1;
    byCategory.set(t.category, cur);
    if (!biggest || spent > biggest.amount) {
      biggest = { date: t.date, category: t.category, note: t.note || '', amount: spent };
    }
  }

  const categories = [...byCategory.entries()]
    .map(([category, v]) => ({
      category,
      spent: v.spent,
      count: v.count,
      share: total ? round2((v.spent / total) * 100) : 0,
    }))
    .sort((a, b) => b.spent - a.spent);

  const tripDayCount = tripDays(trip, today);
  return {
    id: trip.id,
    name: trip.name,
    start,
    end,
    ongoing: !trip.end,
    days: tripDayCount,
    active_days: days.size,
    total,
    count,
    avg_per_day: round2(total / tripDayCount),
    biggest,
    categories,
  };
}

async function rowsBetween(call, start, end) {
  const months = [];
  const last = monthKeyOf(end);
  for (let m = monthKeyOf(start); m <= last && months.length < 24; m = shiftMonthKey(m, 1)) {
    months.push(m);
  }
  const lists = await Promise.all(months.map((m) => monthRows(call, m)));
  return lists.flat().filter((t) => t.date >= start && t.date <= end);
}

async function monthRows(call, month) {
  const data = await call(`/api/transactions?month=${month}&limit=2000`);
  return data.transactions || [];
}

async function analyzeSpending(args, call, today) {
  const month = normalizeMonth(args.month, today.slice(0, 7));
  const previousMonth = shiftMonthKey(month, -1);
  const throughDay = month === today.slice(0, 7) ? Number(today.slice(8, 10)) : daysInMonth(month);
  const [current, previous] = await Promise.all([
    monthRows(call, month),
    monthRows(call, previousMonth),
  ]);
  const insight = compareSpending({ current, previous, month, previousMonth, throughDay });

  if (!insight.current.count && !insight.previous.count) {
    return {
      ok: true,
      summary: `${monthShortLabel(month, today)}和上月同期都还没有支出，没得比。`,
      card: null,
    };
  }

  const curLabel = monthShortLabel(month, today);
  const parts = [];
  if (insight.first_month) {
    parts.push(
      `${curLabel}到 ${insight.through_day} 号花了 ${fmt(insight.current.expense)}，上月同期还没有记账，没得比`,
    );
  } else if (insight.delta > 0) {
    parts.push(
      `比上月同期多花 ${fmt(insight.delta)}（${curLabel}到 ${insight.through_day} 号共 ${fmt(insight.current.expense)}）`,
    );
  } else if (insight.delta < 0) {
    parts.push(
      `比上月同期少花 ${fmt(-insight.delta)}（${curLabel}到 ${insight.through_day} 号共 ${fmt(insight.current.expense)}）`,
    );
  } else {
    parts.push(`和上月同期基本持平（都是 ${fmt(insight.current.expense)}）`);
  }

  const grown = insight.categories.filter((c) => c.delta > 0).slice(0, 3);
  const shrunk = insight.categories.filter((c) => c.delta < 0).slice(-3).reverse();
  if (grown.length) {
    parts.push(`主要是${grown.map((c) => `${c.category}多 ${fmt(c.delta)}`).join('、')}`);
  }
  if (shrunk.length) {
    parts.push(`${shrunk.map((c) => `${c.category}少 ${fmt(-c.delta)}`).join('、')}`);
  }

  return {
    ok: true,
    receipt: false,
    summary: parts.join('；'),
    card: { type: 'compare', ...insight },
    delta: insight.delta,
    top: insight.top,
    top_delta: insight.top_delta,
  };
}

async function monthReview(args, call, today) {
  const month = normalizeMonth(args.month, today.slice(0, 7));
  const previousMonth = shiftMonthKey(month, -1);
  const throughDay = month === today.slice(0, 7) ? Number(today.slice(8, 10)) : daysInMonth(month);
  const [transactions, previous] = await Promise.all([
    monthRows(call, month),
    monthRows(call, previousMonth),
  ]);
  const review = buildReview({ month, transactions, previous, throughDay });
  if (!review.count) {
    return {
      ok: true,
      summary: `${monthShortLabel(month, today)}还没有支出记录，没什么可复盘的。`,
      card: null,
    };
  }
  const vs = review.vs_previous;
  const prevLabel = vs ? monthShortLabel(vs.month, today) : '';
  const vsText = !vs
    ? ''
    : vs.delta > 0
      ? `，比 ${prevLabel}多 ${fmt(vs.delta)}`
      : vs.delta < 0
        ? `，比 ${prevLabel}少 ${fmt(-vs.delta)}`
        : `，和 ${prevLabel}持平`;
  const topText = review.top_categories
    .slice(0, 3)
    .map((c) => `${c.category} ${fmt(c.spent)}（${Math.round(c.share)}%）`)
    .join('、');
  const bigText = review.biggest
    ? `，最大一笔 ${review.biggest.category} ${fmt(review.biggest.amount)}`
    : '';
  return {
    ok: true,
    receipt: false,
    summary: `${monthShortLabel(month, today)}支出 ${fmt(review.total_expense)}${vsText}，日均 ${fmt(review.avg_per_day)}${bigText}${topText ? `；占比最高：${topText}` : ''}`,
    card: { type: 'review', ...review },
  };
}

async function tripReportFor(trip, call, today) {
  const rows = await rowsBetween(call, trip.start, trip.end || today);
  return buildTripReport({ trip, transactions: rows, today });
}

async function startTrip(args, call, today) {
  const name = String(args.name || '').trim() || '旅行';
  const start = normalizeDate(args.start, today);
  const endRaw = args.end ? normalizeDate(args.end, today) : null;
  const end = endRaw && endRaw >= start ? endRaw : null;
  const trips = listTrips();

  let closedNote = '';
  const active = findActiveTrip(today);
  if (active) {
    const dayBefore = shiftDate(start, -1);
    active.end = dayBefore >= active.start ? dayBefore : active.start;
    closedNote = `；上一趟「${active.name}」记到 ${active.end}`;
  }

  const trip = {
    id: `trip_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
    name,
    start,
    end,
  };
  trips.push(trip);
  persistTrips(trips);

  if (trip.end) {
    const report = await tripReportFor(trip, call, today);
    return {
      ok: true,
      mutated: true,
      receipt: false,
      summary: `记下「${name}」：${report.days} 天一共花了 ${fmt(report.total)}${closedNote}`,
      card: { type: 'trip', ...report },
    };
  }
  return {
    ok: true,
    mutated: true,
    summary: `「${name}」开始了（${start} 起），这期间的支出都会算进这趟${closedNote}`,
    trip: { id: trip.id, name, start, end: null },
  };
}

async function endTrip(args, call, today) {
  const trips = listTrips();
  const trip =
    findActiveTrip(today) ||
    (args.name ? findTripByName(trips, args.name) : null) ||
    latestTrip(trips);
  if (!trip) {
    return { ok: false, summary: '现在没有进行中的行程，先说一句「我周六去云南旅游」再结束。' };
  }
  if (!trip.end) {
    const end = normalizeDate(args.end, today);
    trip.end = end >= trip.start ? end : today;
  }
  persistTrips(trips);
  const report = await tripReportFor(trip, call, today);
  return {
    ok: true,
    mutated: true,
    receipt: false,
    summary: report.count
      ? `「${trip.name}」结束：${report.days} 天花了 ${fmt(report.total)}，${report.count} 笔`
      : `「${trip.name}」结束：这趟没有支出记录`,
    card: { type: 'trip', ...report },
  };
}

async function tripReport(args, call, today) {
  const trips = listTrips();
  const name = String(args.name || '').trim();
  if (!trips.length) {
    return {
      ok: true,
      summary: '还没有记录过行程。说一句「我周六去云南旅游」就能开始记一趟。',
      card: null,
    };
  }
  const trip = name ? findTripByName(trips, name) : findActiveTrip(today) || latestTrip(trips);
  if (!trip) {
    return { ok: true, summary: `没找到叫「${name}」的行程。`, card: null };
  }
  const report = await tripReportFor(trip, call, today);
  const when = report.ongoing
    ? `${report.start} 起第 ${report.days} 天`
    : `${report.start} 到 ${report.end}，${report.days} 天`;
  const top = report.categories
    .slice(0, 3)
    .map((c) => `${c.category} ${fmt(c.spent)}`)
    .join('、');
  return {
    ok: true,
    receipt: false,
    summary: report.count
      ? `「${report.name}」${when}一共花了 ${fmt(report.total)}，${report.count} 笔，日均 ${fmt(report.avg_per_day)}${top ? `；${top}` : ''}`
      : `「${report.name}」${when}还没有支出记录`,
    card: { type: 'trip', ...report },
  };
}

/**
 * 执行一个工具调用。
 * call(path, opts) 与前端 api() 同签名，测试里可以直接接本地实现。
 */
export async function runTool(name, args = {}, call, ctx = {}) {
  const today = normalizeDate(ctx.today, isoToday());
  const a = args && typeof args === 'object' ? args : {};
  try {
    switch (name) {
      case 'record_transaction':
        return await recordTransaction(a, call, today);
      case 'get_daily_summary':
        return await getDailySummary(a, call, today);
      case 'get_month_summary':
        return await getMonthSummary(a, call, today);
      case 'list_transactions':
        return await listTransactions(a, call, today);
      case 'analyze_spending':
        return await analyzeSpending(a, call, today);
      case 'month_review':
        return await monthReview(a, call, today);
      case 'start_trip':
        return await startTrip(a, call, today);
      case 'end_trip':
        return await endTrip(a, call, today);
      case 'trip_report':
        return await tripReport(a, call, today);
      case 'list_accounts':
        return await listAccounts(a, call);
      case 'create_account':
        return await createAccount(a, call);
      case 'update_account':
        return await updateAccount(a, call);
      case 'delete_account':
        return await deleteAccount(a, call);
      case 'transfer_money':
        return await transferMoney(a, call, today);
      case 'delete_transaction':
        return await deleteTransaction(a, call);
      default:
        return { ok: false, summary: `未知工具：${name}` };
    }
  } catch (err) {
    return { ok: false, summary: `操作失败：${err.message || err}` };
  }
}
