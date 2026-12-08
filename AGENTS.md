# AGENTS.md

## 项目概述

个人理财账本（PWA）。零外部依赖：Node 原生 `http` + `node:sqlite` + 原生 JS 前端。
单用户、自托管，数据存在本机 SQLite。

主页是 AI 对话页：用户说「午饭 38」，模型通过工具调用把账记进账本。
**没有手动记账面板，也没有手动新增账户的入口**——记账和账户配置都走对话，
不要把这些入口加回来。

## 两种运行模式（同一份前端）

1. **服务器模式**（`npm start`）：数据存 SQLite，多设备可访问，带登录密码。
2. **本地模式**（`npm run build:static` 产物，或 `?local=1`）：没有服务器，
   业务逻辑跑在浏览器里，数据存 IndexedDB。适合传到 GitHub Pages 后加到 iPhone 主屏。

两种模式的接口返回必须**完全一致**，靠 `scripts/contract-test.mjs` 强制校验：
它同时跑服务端（真 SQLite）和本地模式（内存 driver），逐字段比较返回结构。
**改任何一边的返回字段，都要同步另一边**，否则合同测试会红。

约定：本地模式只暴露服务端 `SELECT` 出来的字段。例如 `listAccounts()` 只 SELECT
`id/name/type/currency/initial_balance/archived/sort_order` 加派生的 `balance/tx_count`，
本地实现就不能把 `created_at` 一起返回（历史 bug：本地多返回 `created_at`/`updated_at`）。

## 常用命令

```bash
npm start          # 启动服务，默认 PORT=12000，监听 0.0.0.0
npm test           # 全量测试：冒烟 + 本地模式 + AI 助手 + 合同一致性
npm run build:static  # 生成 docs/（GitHub Pages 用，相对路径 + 本地模式）
npm run seed-demo  # 写入演示数据 + 演示账号 me / demo123456（会清空账户与交易）
npm run reset      # 清空数据库（含 -wal / -shm）
npm run make-icons # 重新生成 PWA 图标
```

## 结构

- `server/db.js` — 建表与数据访问；`DB_PATH` 可用 `MONEY_DB` 覆盖。SQLite 开 WAL。
- `server/auth.js` — scrypt 口令哈希、会话、长期 API 令牌。
- `server/index.js` — 路由表 + 鉴权。`requireApiAuth(req, url, body)` 依次尝试
  `Authorization: Bearer`、`X-Api-Token`、`?token=`、JSON body 的 `token`。
- `public/` — 前端。`app.js` 里 `refreshAll()` 拉账户/分类/汇总，`reloadMonth()` 拉明细。
- `public/ai-tools.js` — AI 工具定义（`AI_TOOLS`）、系统提示词（`buildSystemPrompt`）、
  执行函数（`runTool`）。**纯逻辑，不许碰 DOM**：前端 `app.js` 和 `scripts/ai-test.mjs`
  跑同一份代码，才能在没有浏览器的情况下测真实路径。
- `public/local-api.js` — 本地模式的后端（`createLocalApi(driver)`），driver 可换：
  浏览器用 `idbDriver`（IndexedDB），node 测试用 `memoryDriver`。
- `public/ai-providers.js` — 设置页「选服务商」的免费 / 收费清单（`AI_PROVIDERS`）。
  纯数据，每项必须有 `name / base_url / model / note / key_url`，`ai-test` 会校验字段齐全、
  地址是 https。**只收 OpenAI 兼容且支持 function calling 的接口**，否则记不了账。
- `public/chat-guard.js` — `withFailureNotice`：模型说「记好了」但这一轮没写进账本时补一行 ⚠️。
  单独成模块是为了能被 `ai-test` 直接测；新增「声称已记账」的说法就加进 `CLAIMED_DONE`，
  别让用户看着「记好了」却在明细里找不到。
- `public/version.js` — `parseSwVersion`（从 sw.js 源码读版本号）、`versionState`
  （当前 vs 仓库最新 → `current / stale / ahead / unknown`）。纯函数，设置页和测试共用。
- `scripts/ai-test.mjs` — AI 工具 + 配置接口测试。只有「服务商 HTTP 响应」是 stub
  （`globalThis.fetch`），其余走真实业务逻辑。
- `scripts/contract-test.mjs` — 服务端 vs 本地模式的返回结构对比。
- `data/money.db` — 运行时数据，已 gitignore。
- `docs/` — `build:static` 产物，GitHub Pages 直接发布这个目录。

## AI 对话的约定

- 工具循环跑在**前端**（`runChatTurn`）：模型返回 `tool_calls` → `runTool` 执行 →
  结果以 `role: 'tool'` 喂回去，最多 6 轮。服务端只做转发，不参与循环。
- 每个工具都落在已有的 `/api/*` 接口上，所以服务器模式和纯手机模式行为天然一致。
  加新工具时：`AI_TOOLS` 里写 schema、`runTool` 里实现、`buildSystemPrompt` 里补一条规则、
  `scripts/ai-test.mjs` 里加断言。
- **API Key 永远不回传浏览器**。`GET /api/ai/config` 只给
  `base_url / model / transcribe_model / transcribe_base_url / has_key / ready`；
  `POST` 时 `api_key` 为空表示「不修改」，`clear_key: true` 才是清空。两边（server/local）必须一致，
  合同测试会比对结构。
- 服务器模式由服务端 `fetch` 服务商（Key 不出服务端）；纯手机模式浏览器直连，要求对方允许 CORS。
  错误信息里不要带 Key 或 Authorization 头。
- 请求服务商统一走 `public/ai-retry.js` 的 `fetchProvider`（两条路径共用）：429 / 503 / 529
  按 1.5s → 4s 退避重试，最多 3 次，尊重 `Retry-After`；报错文案由 `describeAiError` 生成。
  429 原样透传给前端，前端据此在气泡上给「再试一次」，其余错误归一成 502。
  别在 server/local 里各自写 fetch，否则两边提示会走偏。
- 日期沿用全项目的 UTC 口径（`toISOString().slice(0,10)`），别在 AI 层单独换成本地时区。
- `record_transaction` 是唯一写入口，必须容错（模型经常不按 schema 来）：
  - 账户不存在就 `create_account` 建出来再记（App 里没有手动加账户的入口）；账户名是分类名时不建。
  - `direction` 走 `normalizeDirection`，中文「收入 / 入账 / 到账」也算 income，不能静默当支出。
  - `items` 传成单个对象、或参数平铺在顶层，都要认。
  - 记账失败时 `summary` 里必须带原因；前端 `withFailureNotice` 会在「一笔都没写进去」时补一行
    ⚠️，别指望模型自己承认失败。
  - 短句「猫粮363 工商」是主用法：模型常把账户名一起塞进 `note`，`splitAccountHint` 从末尾认出
    工商 / 建行 / 招行 / 微信 / 支付宝 等账户名并挪进 `account`，`stripTrailingAmount` 去掉重复的
    金额，`note` 只留「猫粮」。空账本的第一笔也按这个提示建账户，不要多垫一个「现金」。
  - 银行简称走 `accountKey` 归一（「工行」「工商银行」都算「工商」），免得同一张卡建出两个账户。
- 工具里的「本月 / 今天」一律用 `ctx.today`（提示词里那个日期），不要用 `new Date()`，
  否则跨月那几天提示词和工具算的不是同一个月。

## 语音输入的约定

- 录音在浏览器（`MediaRecorder`），转文字在 `/api/ai/transcribe`。服务端模式由服务端拼
  multipart 转发给服务商的 `/audio/transcriptions`（Key 不出服务端）；纯手机模式浏览器直接
  `FormData` 请求。两边的字段（model / file 名 / 音频类型）必须一致，合同测试会比对。
- `transcribe_model` 默认 `whisper-1`，`transcribe_base_url` 留空表示沿用聊天地址
  （聊天模型不支持 Whisper 时，用户可以单独填一个支持语音的地址）。
- 录音接口的请求体是**二进制**，走 `readRawBody`（路由表第 4 项 `{ raw: true }`）。
  别用 `readBody`，它会把音频当 utf8 解码，文件就废了。
- 识别完直接 `sendChat(text)` 自动发送；录满 60 秒自动停。

## 消费侦探的约定

- 计算全在 `public/ai-tools.js` 的 `compareSpending` / `buildReview`（纯函数，不碰 DOM、
  不发请求）。AI 工具、对话卡片、流水弹层、自动复盘卡都用这两个函数，别另写一份。
- 数据只从 `/api/transactions?month=YYYY-MM` 拉，两种模式接口一致，**不新增后端接口**。
- 「同期」口径：本月 1 号到 `throughDay`，对 上月 1 号到同一天；上月天数不够时取上月最后一天
  （31 号对 2 月 → 2 月 28 日）。只有支出（`amount < 0`）参与对比，转账/收入不算。
- 工具返回的卡片放在 `result.card`：`{ type: 'compare' | 'review', ... }`。`runChatTurn` 把
  `card` 收集到消息的 `m.cards`，`chatMessageHtml` 用 `insightCardHtml` 渲染。
- 查询类工具返回 `receipt: false`，不再单独发一张「✅ 回执」，避免和 AI 的回复重复。
- 自动复盘：`maybeAutoReview()` 在上个月结束后第一次打开时跑，写入 `localStorage` 的
  `money_review_v1(_local)` 记录已复盘月份，一个月只出现一次；上月没花钱就不出卡、也不记账。
- 卡片上的点击：分类 → `openTxSheet`（两期流水，按分类过滤）；「看整月流水」→ `gotoMonth`。
  弹层是 `#sheet`（`index.html`），点背景或「关闭」收起。

## 行程账本的约定

- 一趟行程 = `{ id, name, start, end|null }`，`end` 为空表示进行中（算到今天）。
  存在 `localStorage` 的 `money_trips_v1(_local)`，通过 `setTripStore({ load, save })`
  注入 `ai-tools.js`；**不要**给 `transactions` 加字段，也不新增后端接口。
- 归属按日期算：行程起止日期之间的支出（`amount < 0`，`category !== '转账'`）。
  `buildTripReport` 是纯函数，AI 工具和卡片共用，改口径只改这一处。
- 三个工具：`start_trip`（开一趟，若已有进行中的会把它收尾到前一天）、
  `end_trip`（收尾并出卡）、`trip_report`（按名字或默认最近/进行中的一趟出卡）。
  返回 `card: { type: 'trip', ...report }`，`chatMessageHtml` 用 `tripCardHtml` 渲染。
- 卡片点击：分类 → `openTripSheet({ tripId, category })`；「看这趟的流水」→ 同函数不带分类。
- 行程期间记账时，`record_transaction` 的摘要会补一句「已算进「X」之旅」，别在别处再拼一遍。

## 设置页的约定

- 设置里**不放账户管理**：账户余额在「总览」看，改余额靠对话（AI 的 `create_account` /
  `adjust_balance`）。导入要选账户，所以 `#import-account` 仍然从 `state.accounts` 渲染。
- 设置页是折叠栏：每栏 `<section class="set-item" data-set="...">` + `<button class="set-head">`
  + `<div class="set-body stack-sm hidden">`，默认全收起。`openSettingsSection(name)` 一次只展开一栏，
  并把栏名写进 `localStorage`（`money_settings_open_v1[_local]`），`navigate('settings')` 时
  `restoreSettingsSection()` 还原。加新一栏 = 加一段 `set-item` + 在 `applyLocalUi` 里按模式显示/隐藏，
  **不要再加 `.section-head` + `.card` 的老写法**。
- 设置里**不放分类管理**（2026-11 按用户要求去掉）：分类只来自 AI 记账时挑的名字，服务端
  `POST /api/transactions` 不校验分类是否存在，所以新名字能直接落库并出现在统计里。
- 「AI 接口」卡片：`#btn-ai-providers` 打开底部小窗口（`openSheet`），分「免费 / 收费」两组，
  点一行 = 填 `#ai-base` + `#ai-model` + 提示当前服务商。行内「拿 Key」是外链，
  全局 click 处理里先 `if (e.target.closest('.prov-key')) return;` 放行，否则会被整行点击吞掉。
- `applyProvider` 复用 Key：`savedKeyFor(p)` 比较 `normBase(state.ai.base_url)` 与所选服务商的
  `base_url`（去尾部斜杠），相同且 `has_key` 就只提示「Key 已存过，直接保存」、**不聚焦也不清空**
  `#ai-key`；换服务商才提示要填新 Key。改这里别再写 `$('#ai-key').value = ''`。
- `renderAiMeta()` 维护折叠状态下 AI 栏右侧的服务商摘要（`#ai-set-meta`），`fillAiForm` 保存后调用。
- 「版本」卡片：当前版本取 `new URL(import.meta.url).searchParams.get('v')`（即 `?v=N`），
  仓库最新版 `fetch('sw.js?ts=' + Date.now(), {cache:'no-store'})` 再 `parseSwVersion`。
  带时间戳是为了绕开 Service Worker 的缓存匹配。仓库更新 → 出现「立即更新」，
  它会 `registration.update()` + 删掉所有 cache + `location.reload()`。

## 注意事项

- 删除数据库时必须同时删掉 `-wal` 和 `-shm`，否则新库会被旧 WAL 干扰（见 `scripts/reset.js`）。
- 会话 Cookie 的 `Secure` 由 `setCookie(req, ...)` 按实际协议判断：`req.socket.encrypted`
  或 `X-Forwarded-Proto: https` 才加。局域网 http 访问必须不加，否则 Safari 拒收 Cookie、
  登录后立刻掉线。`MONEY_INSECURE_COOKIE=1` 可强制不加（仅调试用）。
- 测试用例数变化时同步更新 README 中的数字（冒烟 / 本地 / AI / 合同，跑一次 `npm test` 看尾部输出）。
- 改静态资源时要同时改 `public/sw.js` 和 `scripts/build-static.js` 里的内联版本，
  并把两处 `CACHE` 版本号各加一；`docs/` 是 `npm run build:static` 的产物，改完要重新生成。

## 启动速度与版本一致性

`sw.js` 分两段策略：

- **静态资源**：缓存优先 + 后台更新（stale-while-revalidate），首屏直接读本地缓存。
  前提是 `index.html` 里的资源都带 `?v=N`，缓存命中的一定和 HTML 同一版本。
- **页面导航**：网络优先，离线才回退缓存。这条不能改回缓存优先 —— 曾经因为导航走缓存，
  手机上出现「旧 index.html + 新 app.js」，`navigate('chat')` 拿不到 `#chat-composer` 直接抛错，
  页面永远停在启动页（只显示「我的账本」）。

发版时**只用一个数字 N，同时改这几处**：`public/index.html`（`styles.css?v=N` / `app.js?v=N`）、
`public/app.js` 顶部的 `import ...?v=N`、`public/sw.js` 的 `SHELL` 与 `CACHE = 'money-shell-vN'`、
`scripts/build-static.js` 里的替换字符串与内联 SW 的 `SHELL` / `CACHE = 'money-local-vN'`，
最后跑 `npm run build:static` 重新生成 `docs/`。

三处必须是同一个数字：设置页的「版本」卡片拿 `?v=N` 和线上 `sw.js` 里的 `money-*-vN` 比对，
数字不同就说明手机端落后了。`ai-test.mjs` 第 12 组会直接读文件校验这三处一致，
改版本号漏了哪一处测试会红。

对话页是整页滚动的，进入对话（启动、切回标签、刷新）都要停在最下面：
`renderChat()` 末尾调 `scrollChatToBottom()`（滚窗口，分几拍补偿排版抖动），
`navigate()` 里只有**非**对话视图才 `scrollTo({ top: 0 })`，
并且启动时把 `history.scrollRestoration` 设成 `manual`，否则刷新会被浏览器恢复的旧位置盖掉。

`index.html` 里还有一段 5 秒兜底脚本：`window.__booted` 没被 `boot()` 置为 true 就把启动页
换成「加载失败 + 重新加载」，模块加载失败时用户不会对着空白页。改启动流程时别删它。

其他几处不能回退的点：

- `index.html` 的 `#splash` 保证 JS 就绪前不白屏；`boot()` 失败路径也要 `hideSplash()`，
  否则会一直卡在 logo。
- `app.js` 顶部的 `localApiReady` 让 `local-api.js` 的 import 提前开始，和启动流程并行。
- `enterApp()` 里 `refreshAll()` 与 `loadTransactions()` 用 `Promise.all` 并发，
  两者互不依赖。
- `loadToken()` 不要 `await`，只有设置页用得到。
- `controllerchange` 只在「本来就有旧 SW 控制」时才 reload，否则首次访问会白等一次完整加载。

## 部署到 GitHub Pages

```bash
GITHUB_TOKEN=ghp_xxx ./scripts/deploy-pages.sh money-ledger
```

脚本会：生成 `docs/` → 推送 `main` → 开启 Pages（源 = `main` 的 `/docs`）。
推送失败会立即中止（`die`），不会误报成功。

令牌要求：classic PAT，勾 `repo` 即可（`x-oauth-scopes: repo`）。注意：

- 环境里托管的 `GITHUB_TOKEN`（`ghu_` 前缀）**只有只读权限**：`git ls-remote` 能过，
  但 `git push` 和 `PUT /contents/...` 都返回 403 / `Resource not accessible by integration`，
  且 `/user/installations` 为空、限流 5000。要推送必须用户自备 classic PAT。
- 仓库已存在时脚本会跳过创建。`POST /repos/{owner}/{repo}/pages` 重复调用会返回 409，
  脚本按「已开启」处理。
- 推送完成后记得把 remote 里的令牌去掉：
  `git remote set-url origin https://github.com/<owner>/<repo>.git`。
