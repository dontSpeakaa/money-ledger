/*
 * 「模型说记好了，账本里却没有」的兜底。
 *
 * 模型经常在工具没调用、或者工具报错时照样回「记好了 / 已经帮您记录」。
 * 这里不指望它自觉：只要这一轮一笔都没写进去，又出现了这类话，
 * 就在回复后面补一行，免得用户以为记上了、明细里却什么都没有。
 *
 * 单独成模块是为了能被 scripts/ai-test.mjs 直接测到。
 */

const CLAIMED_DONE =
  /记好了|记好啦|记上了|记下了|已记|记进|记录好|已记录|记录了|已入账|入账成功|记录成功|记账成功|加进去了|已添加|添加成功|已保存|帮您记|已经记|已为您记/;

// 模型自己承认没记上时不用再补一句
const DENIED = /没记上|没记进|没写进|没记录|没有记录|没能记|没保存|没添加/;

export function withFailureNotice(content, actions = [], mutated = false) {
  if (mutated) return content;
  const text = String(content ?? '');
  if (text.includes('⚠️')) return text;
  const failed = (actions || []).filter((a) => a.ok === false);
  if (failed.length) {
    return `${text}\n\n⚠️ 这次没有写进账本：${failed.map((a) => a.summary).join('；')}`;
  }
  if (CLAIMED_DONE.test(text) && !DENIED.test(text)) {
    return `${text}\n\n⚠️ 我这边没查到刚写进去的记录，明细里可能看不到这笔。要是没记上，把金额再说一遍，我重记。`;
  }
  return text;
}
