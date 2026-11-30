/*
 * 版本号只有一个：资源版本号。
 *
 * index.html 的 ?v=N、public/sw.js 的 money-shell-vN、docs/sw.js 的 money-local-vN
 * 每次发版一起改成同一个数字。设置页用「当前页面拿到的 N」和「仓库里 sw.js 的 N」
 * 比对，就能知道手机上跑的是不是最新一版。
 */

/** 从 sw.js 源码里读版本号；读不到返回 0。 */
export function parseSwVersion(text) {
  const m = String(text || '').match(/money-(?:shell|local)-v(\d+)/);
  return m ? Number(m[1]) : 0;
}

/** 当前 vs 仓库最新，给设置页显示用。 */
export function versionState({ current = 0, latest = 0 } = {}) {
  if (!latest) return { status: 'unknown', hint: '查不到仓库里的版本，可能没联网。' };
  if (latest > current) {
    return { status: 'stale', hint: `仓库已经更新到 v${latest}，手机还停在 v${current}，点「立即更新」。` };
  }
  if (latest < current) {
    return { status: 'ahead', hint: `手机是 v${current}，比仓库的 v${latest} 还新（改动还没发布）。` };
  }
  return { status: 'current', hint: '已是最新，不用动。' };
}
