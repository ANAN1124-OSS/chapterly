/* 主进程 IPC 域共享的「有界读盘」（A4-IPC-01 / 第三轮 A3-EXPORT-02 的下沉）。
 *
 * 书库在映射网络盘 / UNC / 休眠 USB 上挂起时，fs 的 await 可能永不结束：finally 不执行、只读租约
 * 常驻（同书删除永远 READ_LEASE_BUSY），chapter:load 让编辑区永久只读，面板永远转圈，只能重启。
 * 这里给每次读盘一个截止：到点抛 `storage.StorageError(code)`，调用方的 try/finally 照常释放租约 /
 * 恢复编辑区状态。取消失败的底层 IO 无法真正中止（Node 没有 fs 的 cancel），但 IPC 与状态机必须先
 * 恢复可用 —— 与导出三个入口自 A3-EXPORT-02 起的行为同一口径。
 */
const closeGuard = require('../core/close-guard');
const storage = require('../core/storage');

// 单章读（chapter:load / 逐章整本检查）：30 秒足够大章 + 慢盘。
const DEFAULT_READ_DEADLINE_MS = 30000;
// 一次调一个整本 storage 接口（查找 / 排版预览）的总预算：2 万章的正常整本读也够，挂起时最多等 2 分钟。
const DEFAULT_BOOK_READ_DEADLINE_MS = 120000;

// host 注入值只给单测用（生产不传）。坏值 / 0 / 负数一律回退默认值。
function resolveReadDeadlineMs(value, fallback = DEFAULT_READ_DEADLINE_MS) {
  const ms = Number(value);
  return Number.isFinite(ms) && ms > 0 ? ms : fallback;
}

// run：无参函数，返回要限时的 Promise。超时抛 StorageError（code 由调用方给，如 CHAPTER_READ_TIMEOUT）。
async function readWithinDeadline(run, options = {}) {
  const ms = resolveReadDeadlineMs(options.ms);
  const outcome = await closeGuard.withDeadline(run, { ms });
  if (outcome.timedOut) {
    throw new storage.StorageError(
      options.code || 'READ_TIMEOUT',
      options.message || '读盘超时（书所在磁盘可能已断开或无响应），本次操作已中止；请检查目录后重试'
    );
  }
  if (outcome.error) throw outcome.error;
  return outcome.value;
}

module.exports = {
  DEFAULT_BOOK_READ_DEADLINE_MS,
  resolveReadDeadlineMs,
  readWithinDeadline
};
