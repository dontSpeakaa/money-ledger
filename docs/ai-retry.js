/*
 * 服务商限流（429）和临时故障的处理：重试节奏 + 说人话的错误信息。
 *
 * 服务器模式（server/index.js）和纯手机模式（public/local-api.js）都调这里，
 * 所以两边对 429 的处理和提示完全一致。纯函数，不碰 DOM。
 */

/** 值得再试一次的状态码：429 限流、503 / 529 服务商过载。 */
export const RETRYABLE_STATUS = [429, 503, 529];

/** 一次对话最多请求服务商几次（含第一次）。 */
export const MAX_ATTEMPTS = 3;

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Retry-After 可能是秒数，也可能是 HTTP 日期；读不出来就返回 0。 */
export function parseRetryAfter(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return 0;
  if (/^\d+$/.test(raw)) return Number(raw);
  const at = Date.parse(raw);
  if (Number.isNaN(at)) return 0;
  return Math.max(0, Math.ceil((at - Date.now()) / 1000));
}

/**
 * 第 failures 次失败后等多久再试；返回 0 表示不再重试。
 * 节奏 1.5s → 4s；服务商给了 Retry-After 就听它的，但最多等 10s。
 */
export function nextRetryDelay({ status, failures, retryAfterSec = 0 }) {
  if (!RETRYABLE_STATUS.includes(Number(status))) return 0;
  if (Number(failures) >= MAX_ATTEMPTS) return 0;
  const base = Number(failures) <= 1 ? 1500 : 4000;
  return Math.min(10000, Math.max(base, Number(retryAfterSec || 0) * 1000));
}

/** 把服务商的报错翻成用户能看懂的一句话。 */
export function describeAiError({ status, detail, retried = false } = {}) {
  const code = Number(status) || 0;
  const msg = String(detail || '').trim().slice(0, 200);
  const suffix = msg ? `（服务商原话：${msg}）` : '';
  const again = retried ? '我已经自动重试过了，' : '';
  if (code === 429) {
    return (
      `服务商限流了（429）：${again}免费版每分钟能发的请求数有限，` +
      '等半分钟再发一次就行。急着用可以换一家：设置 → AI 接口 → 选服务商（Gemini / Groq 都免费）。' +
      suffix
    );
  }
  if (code === 401 || code === 403) {
    return `Key 不对或没有权限（${code}）：去「设置 → AI 接口」确认 Key 和服务商是否对得上${suffix}`;
  }
  if (code === 402) return `服务商的免费额度用完了（402），充值或换一家${suffix}`;
  if (code === 404) return `接口地址或模型名不对（404）：检查「接口地址」和「模型」两栏${suffix}`;
  if (code >= 500) return `服务商那边出问题了（${code}），过一会儿再试${suffix}`;
  return `AI 接口返回错误（${code || '未知'}）${suffix}`;
}

function parseJson(text) {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

/**
 * 带重试地请求服务商，返回 { res, text, attempts }。
 * 限流 / 过载会自动再试，其余错误立刻抛出（err.status 已按用户能理解的方式归一：
 * 429 原样保留，其它统一 502）。fetchImpl / sleepImpl 可注入，测试不用真的等。
 */
export async function fetchProvider(
  url,
  init,
  { fetchImpl = fetch, sleepImpl = sleep, maxAttempts = MAX_ATTEMPTS, timeoutMs = 60000 } = {},
) {
  let lastStatus = 0;
  let lastDetail = '';
  let attempts = 0;

  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    attempts = attempt + 1;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    let res;
    let text;
    try {
      res = await fetchImpl(url, { ...init, signal: controller.signal });
      text = await res.text();
    } finally {
      clearTimeout(timer);
    }

    if (res.ok) return { res, text, attempts };

    const data = parseJson(text);
    lastStatus = res.status;
    lastDetail =
      data?.error?.message || data?.message || String(text || '').slice(0, 300) || '未知错误';

    const delay = nextRetryDelay({
      status: res.status,
      failures: attempt + 1,
      retryAfterSec: parseRetryAfter(res.headers?.get?.('retry-after')),
    });
    if (!delay) break;
    await sleepImpl(delay);
  }

  const err = new Error(
    describeAiError({ status: lastStatus, detail: lastDetail, retried: attempts > 1 }),
  );
  err.status = lastStatus === 429 ? 429 : 502;
  err.providerStatus = lastStatus;
  err.attempts = attempts;
  throw err;
}
