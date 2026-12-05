/* 写作计时 / 写作时长（第 4 步 renderer 九刀·补刀 11：从 renderer.js 的「写作时长」分区整段搬出来）。
 *
 * 搬走的段（原 renderer.js 1490–1672，183 行）——状态栏秒表（v0.8-2，提案 N2，参考口袋写作 tb_stat.writeDuration）：
 *   writeDurationEnabled / writeTimerTodaySeconds / writeTimerTodaySecondsLive / writeTimerSegmentMs /
 *   writeTimerSessionMs / writeTimerSessionSeconds / writeTimerUnsentMs / renderWriteTimer /
 *   renderDurationSettings（设置 →「写作统计」里的时长状态）/ stopWriteTimerTicker / startWriteTimerTicker /
 *   startWriteTimer / flushWriteTimer（串行化上报）/ flushWriteTimerNow / pauseWriteTimer / resetWriteTimer /
 *   applyWriteTimerConfig。
 * **只搬不改行为**：语义仍是秒表（只手动开始、只记实际经过秒数、暂停 / 回书架 / 关窗就停、不读正文、
 * 不记按键、不做番茄钟）；每 30 秒上报一次、暂停 / 保存 / 关窗前先 flush、上报失败把秒数放回下次再试、
 * 关掉记录时兜底不写盘——全部一字未改。事件绑定（状态栏「写作计时」按钮）随域搬进 setupWriteTimerUi()。
 *
 * 契约：createWriteTimerUi(host) 由渲染层调用一次。host 6 个成员（1 个语义分组 + 基础 5）：
 *   host = {
 *     $, state, api, call,          // 基础 4：DOM 查询 / 共享状态（state.writeTimer、config、stats）/ IPC 白名单 / IPC 包装
 *     common: {                      // 共享格式化 / 常量
 *       formatStopwatch,             //   秒表文字 01:23
 *       formatDuration,              //   「1 分 5 秒」
 *       WRITE_TIMER_FLUSH_MS         //   每 30 秒上报一次的间隔
 *     },
 *     statsUi: { renderStatsUi }     // 统计域：上报成功后重绘状态栏统计（同一份实现）
 *   }
 * 缺任何一个（含分组内成员）直接抛 TypeError。分组在 create 时一次解构，行为等价。
 * create() 不注册事件、不建定时器；事件绑定在 setupWriteTimerUi()，由 bindEvents() 在原位置调用一次
 * （两个 setInterval 只在点「开始」后由 startWriteTimer 建，原有行为）。
 *
 * 刻意不搬（留在 renderer.js）：码字日历的三个按钮绑定（统计域）、回书架 / 保存 / 关窗流程里对
 * resetWriteTimer / flushWriteTimer 的运行时调用、设置模块里的按钮绑定、测试钩子宿主契约。
 *
 * 浏览器里挂成全局 CWWriteTimerUi（index.html 排在 renderer.js 之前），Node 里可以直接 require。
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(require('../core/common'), require('../core/assert-host').assertHost);
  } else if (root) {
    root.CWWriteTimerUi = factory(root.CWCommon, root.CWAssertHost && root.CWAssertHost.assertHost);
  }
})(typeof globalThis !== 'undefined' ? globalThis : this, function (commonLib, assertHost) {
  'use strict';

  const REQUIRED_HOST = ['$', 'state', 'api', 'call', 'common', 'statsUi'];

  function createWriteTimerUi(host) {
    // A8（WP-32）：REQUIRED_HOST 逐成员校验走共享实现（文案不变）。
    assertHost('createWriteTimerUi', host, REQUIRED_HOST);
    const { $, state, api, call, common, statsUi } = host;
    if (typeof common !== 'object') throw new TypeError('createWriteTimerUi 的 host.common 必须是对象');
    for (const key of ['formatStopwatch', 'formatDuration', 'WRITE_TIMER_FLUSH_MS']) {
      if (common[key] === undefined || common[key] === null) throw new TypeError('createWriteTimerUi 的 host.common 缺少 ' + key);
    }
    if (typeof statsUi !== 'object') throw new TypeError('createWriteTimerUi 的 host.statsUi 必须是对象');
    for (const key of ['renderStatsUi']) {
      if (statsUi[key] === undefined || statsUi[key] === null) throw new TypeError('createWriteTimerUi 的 host.statsUi 缺少 ' + key);
    }
    const { formatStopwatch, formatDuration, WRITE_TIMER_FLUSH_MS } = common;
    // RPAN-B03：可选宿主成员 —— 有 toast 就把「没计入统计的秒数」说给作者听；老宿主 / 单测没有
    // 这个成员时退回控制台说明（不改变 REQUIRED_HOST 与装配契约）。
    const toast = typeof host.toast === 'function' ? host.toast : null;
    const { renderStatsUi } = statsUi;
    // 五-L12（ES-3）：日期键补零用 core/common.js 的唯一实现（不在这里再抄一份 pad2 / padStart）
    if (!commonLib || typeof commonLib.pad2 !== 'function') {
      throw new TypeError('write-timer-ui 需要 core/common.js（CWCommon）先加载');
    }
    const { pad2 } = commonLib;

  // ---------- 写作时长（v0.8-2，提案 N2，参考口袋写作 tb_stat.writeDuration） ----------
  // 默认关：设置里打开后才在状态栏出现「写作计时」按钮。
  // 语义 = 秒表：只在你手动点开始时按实际经过时间累计秒数，暂停 / 回书架 / 关窗时停；
  // 不读正文、不记按键、不做番茄钟倒计时；秒数按天存 userData/stats.json（和字数同一份）。
  function writeDurationEnabled() {
    return Boolean(state.config && state.config.writeDurationEnabled === true);
  }

  function writeTimerTodaySeconds() {
    const stats = state.stats || {};
    return Math.max(0, Math.round(Number(stats.todaySeconds) || 0));
  }

  // 只用于界面显示：已上报的今天秒数 + 今天还没上报的整秒。
  // A3U-09：未上报队列按本地日分桶（unsentDays）——「今天已写」只取今天那一桶 + 正在计的这一段；
  // 昨天 / 更早的失败积压留在原日期的桶里（flush 时按原日期上报），不许显示成今天写的。
  // 旧状态 / 测试直接注入 unsentMs 而没有日期归属时，按旧口径把差额算进今天。
  function writeTimerTodaySecondsLive() {
    const t = state.writeTimer;
    const days = t.unsentDays && typeof t.unsentDays === 'object' ? t.unsentDays : {};
    let attributed = 0;
    for (const key of Object.keys(days)) attributed += Math.max(0, Number(days[key]) || 0);
    const todayUnsentMs =
      Math.max(0, Number(days[localDayKeyOf(Date.now())]) || 0) +
      Math.max(0, (Number(t.unsentMs) || 0) - attributed);
    return writeTimerTodaySeconds() + Math.floor((todayUnsentMs + writeTimerSegmentMs()) / 1000);
  }

  function writeTimerSegmentMs() {
    const t = state.writeTimer;
    // 五-M32（PM-3）：睡眠期间 segmentStart 被冻结（awaitingResume），不许把整段睡眠算进时长。
    if (!t.running || t.awaitingResume) return 0;
    return Math.max(0, Date.now() - t.segmentStart);
  }

  // 五-M32（PM-3）：把「正在计时的这一段」按墙钟差结算进本次 / 未上报毫秒并重置起点。
  // 正常 flush 与睡眠前的冻结共用这一份，避免两处口径漂移。
  function settleRunningSegment(now = Date.now()) {
    const t = state.writeTimer;
    if (!t.running || t.awaitingResume) return 0;
    const delta = accrueUnsentSpan(t, t.segmentStart, now);
    t.segmentStart = now;
    t.sessionMs += delta;
    return delta;
  }

  function writeTimerSessionMs() {
    return Math.max(0, state.writeTimer.sessionMs + writeTimerSegmentMs());
  }

  function writeTimerSessionSeconds() {
    return Math.floor(writeTimerSessionMs() / 1000);
  }

  function writeTimerUnsentMs() {
    return Math.max(0, state.writeTimer.unsentMs + writeTimerSegmentMs());
  }

  // 五-L12（ES-3）：秒数按「所属本地日期」记账。旧实现只报一个总数、主进程按回执到达时刻算日期，
  // 午夜前最后 ≤30 秒和失败积压的整段都会被记到新一天。这里把每一段真实时间按本地午夜切开，
  // 累进 unsentDays[YYYY-MM-DD]（毫秒），上报时逐日发送 { seconds, day }。
  function localDayKeyOf(ms) {
    const date = new Date(Number.isFinite(Number(ms)) ? Number(ms) : Date.now());
    return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
  }

  function nextLocalMidnightMs(ms) {
    const date = new Date(Number(ms));
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1, 0, 0, 0, 0).getTime();
  }

  // 把 [fromMs, toMs) 这段墙钟时间按本地午夜切开记进 unsentDays，同时维护 unsentMs 总数。
  function accrueUnsentSpan(t, fromMs, toMs) {
    const start = Number(fromMs);
    const end = Number(toMs);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
    if (!t.unsentDays || typeof t.unsentDays !== 'object') t.unsentDays = {};
    let cursor = start;
    while (cursor < end) {
      const day = localDayKeyOf(cursor);
      const next = Math.min(end, nextLocalMidnightMs(cursor));
      t.unsentDays[day] = (Number(t.unsentDays[day]) || 0) + Math.max(0, next - cursor);
      cursor = next > cursor ? next : end; // next 落在同一毫秒时兜底前进，绝不原地打转
    }
    t.unsentMs += end - start;
    return end - start;
  }

  // 未上报总量里若有「没有日期归属」的部分（旧状态 / 测试直接注入 unsentMs），
  // 按当前本地日补进 unsentDays —— 与旧口径一致（当时唯一的选择就是记到今天）。
  function syncUnsentDays(t) {
    if (!t.unsentDays || typeof t.unsentDays !== 'object') t.unsentDays = {};
    let attributed = 0;
    for (const key of Object.keys(t.unsentDays)) {
      const ms = Math.max(0, Number(t.unsentDays[key]) || 0);
      if (ms > 0) t.unsentDays[key] = ms;
      else delete t.unsentDays[key];
      attributed += ms;
    }
    const total = Math.max(0, Number(t.unsentMs) || 0);
    if (total > attributed) {
      const today = localDayKeyOf(Date.now());
      t.unsentDays[today] = (Number(t.unsentDays[today]) || 0) + (total - attributed);
    }
  }

  function renderWriteTimer() {
    const btn = $('btn-write-timer');
    if (!btn) return;
    const visible = state.view === 'editor' && Boolean(state.bookPath) && writeDurationEnabled();
    btn.classList.toggle('hidden', !visible);
    if (!visible) return;
    const t = state.writeTimer;
    const seconds = writeTimerSessionSeconds();
    const label = $('write-timer-text');
    if (label) {
      if (t.running) label.textContent = `计时 ${formatStopwatch(seconds)}`;
      else if (seconds > 0) label.textContent = `已暂停 ${formatStopwatch(seconds)}`;
      else label.textContent = '写作计时';
    }
    btn.classList.toggle('running', t.running === true);
    btn.classList.toggle('paused', !t.running && seconds > 0);
    const todayText = formatDuration(writeTimerTodaySecondsLive());
    btn.title =
      (t.running ? '正在计时：点一下暂停（只记时长，不记内容）' : '点击开始写作计时（只记时长，不记内容）') +
      `。今天已写 ${writeTimerTodaySecondsLive() > 0 ? todayText : '0 秒'}` +
      (t.running || seconds > 0 ? ` · 本次 ${formatStopwatch(seconds)}` : '');
  }

  // 设置 →「写作统计」里的时长状态（未开启 / 今天 / 近 30 天）
  // 注意：这里只更新状态文字，不回填 checkbox（否则会把用户还没保存的勾选改掉）。
  function renderDurationSettings() {
    const summary = $('settings-duration-summary');
    if (!summary) return;
    if (!writeDurationEnabled()) {
      summary.textContent = '未开启（默认关；开启后只在写作页点「写作计时」时累计，不记录任何内容）';
      summary.className = 'muted small';
      return;
    }
    const stats = state.stats || {};
    const recent = Math.max(0, Math.round(Number(stats.recentSeconds) || 0));
    const today = writeTimerTodaySecondsLive();
    summary.textContent =
      `今天写作 ${formatDuration(today)} · 近 30 天 ${formatDuration(recent)}` +
      (state.writeTimer.running ? ' · 正在计时' : '');
    summary.className = 'muted small';
  }

  function stopWriteTimerTicker() {
    const t = state.writeTimer;
    if (t.flushTimer) clearInterval(t.flushTimer);
    if (t.tickTimer) clearInterval(t.tickTimer);
    t.flushTimer = null;
    t.tickTimer = null;
  }

  function startWriteTimerTicker() {
    const t = state.writeTimer;
    stopWriteTimerTicker();
    t.flushTimer = setInterval(() => {
      void flushWriteTimer();
    }, WRITE_TIMER_FLUSH_MS);
    // 只刷新按钮上的秒表文字，不写盘、不碰正文
    t.tickTimer = setInterval(() => renderWriteTimer(), 1000);
  }

  function startWriteTimer() {
    if (!writeDurationEnabled() || state.view !== 'editor' || !state.bookPath) return false;
    const t = state.writeTimer;
    if (t.running) return true;
    t.running = true;
    t.awaitingResume = false;
    t.segmentStart = Date.now();
    startWriteTimerTicker();
    renderWriteTimer();
    renderDurationSettings();
    return true;
  }

  // 五-M32（PM-3）：系统睡眠 / 唤醒。计时按墙钟差累计 —— 合盖睡眠数小时，唤醒后定时器恢复触发时
  // 会把整段睡眠一次性算进「写作时长」（单日 86400 秒夹住、次日继续）。主进程 powerMonitor 广播
  // 到这里：suspend 先把已经写的那一段结算进本次 / 未上报（不写盘、等下一条 flush），然后冻结；
  // resume 从当前时刻重新起算，绝不补睡眠时间。只影响派生统计，不碰正文 / 保存。
  // 手动暂停中（running=false）的两个事件都是空操作，不会被自动拉起。
  function handleSystemSuspend() {
    const t = state.writeTimer;
    if (!t.running) return false;
    settleRunningSegment();
    t.awaitingResume = true;
    t.segmentStart = 0;
    renderWriteTimer();
    renderDurationSettings();
    return true;
  }

  function handleSystemResume() {
    const t = state.writeTimer;
    if (!t.running || !t.awaitingResume) return false;
    t.awaitingResume = false;
    t.segmentStart = Date.now();
    renderWriteTimer();
    renderDurationSettings();
    return true;
  }

  // 上报串行化：暂停 / 保存 / 30 秒定时 可能同时触发，排队执行才不会重复扣零头
  let writeTimerQueue = Promise.resolve();

  function flushWriteTimer() {
    const run = writeTimerQueue.then(
      () => flushWriteTimerNow(),
      () => flushWriteTimerNow()
    );
    writeTimerQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  async function flushWriteTimerNow() {
    const t = state.writeTimer;
    settleRunningSegment();
    // 关掉记录时不写盘：配置切换前会先 flush 一次，这里只是兜底。
    if (!writeDurationEnabled()) {
      renderWriteTimer();
      return 0;
    }
    syncUnsentDays(t);
    let recordedTotal = 0;
    // 按日期从旧到新逐日上报（正常运行只有今天一份；跨午夜 / 失败积压可能是多份）。
    // 某一天失败就把这一天的秒数放回并停下，后面的日期留给下次 —— 与「串行上报」语义一致。
    for (const day of Object.keys(t.unsentDays).sort()) {
      if (!writeDurationEnabled()) break;
      const ms = Math.max(0, Math.floor(Number(t.unsentDays[day]) || 0));
      const seconds = Math.floor(ms / 1000);
      if (seconds <= 0) continue;
      // 先按整秒扣账（保留不足 1 秒的零头），失败 / 少记再补回来
      t.unsentDays[day] = ms - seconds * 1000;
      t.unsentMs = Math.max(0, Math.round(Number(t.unsentMs) || 0) - seconds * 1000);
      try {
        const res = await call(api.addStatsDuration, { seconds, day });
        const recorded = Math.max(0, Math.min(seconds, Math.floor(Number(res && res.recorded) || 0)));
        recordedTotal += recorded;
        if (res && res.stats) {
          state.stats = res.stats;
          if (res.stats.streak) state.streak = res.stats.streak;
          renderStatsUi();
        }
        if (recorded < seconds) {
          const deficit = seconds - recorded;
          if (res && res.capped === true) {
            // 五-L12（ES-3）：单日上限（86400 秒）夹住的部分本来就不可能记账 —— 不再放回（否则每次
            // flush 都会拿同一批秒数重试、永远记不上），但也不静默蒸发：每个日期留一次控制台说明。
            if (t.capWarnedDay !== day) {
              t.capWarnedDay = day;
              console.warn(`写作时长超过单日上限，${day} 多出的 ${deficit} 秒没有计入统计`);
            }
          } else {
            t.unsentDays[day] = (Number(t.unsentDays[day]) || 0) + deficit * 1000;
            t.unsentMs += deficit * 1000;
          }
        }
      } catch {
        // 统计写失败不能影响写作：把整段放回这个日期，下次暂停 / 保存 / 定时再试
        t.unsentDays[day] = (Number(t.unsentDays[day]) || 0) + seconds * 1000;
        t.unsentMs += seconds * 1000;
        break;
      }
      if (!(Number(t.unsentDays[day]) > 0)) delete t.unsentDays[day];
    }
    renderWriteTimer();
    return recordedTotal;
  }

  async function pauseWriteTimer() {
    const t = state.writeTimer;
    await flushWriteTimer();
    t.running = false;
    t.segmentStart = 0;
    t.awaitingResume = false;
    stopWriteTimerTicker();
    renderWriteTimer();
    renderDurationSettings();
    return true;
  }

  // 离开这本书 / 回书架 / 关窗：先把没上报的整秒发出去，再清空本次秒表。
  async function resetWriteTimer({ flush = true } = {}) {
    if (flush) await flushWriteTimer();
    const t = state.writeTimer;
    // RPAN-B03：flush 失败（stats.json 写不进去等）时 unsentDays 里还压着整秒余额，它们在下面被
    // 清零就真的没了 —— 与 flushWriteTimerNow「放回下次再试」的承诺矛盾。秒表必须结束（回书架 /
    // 换书 / 关窗），但至少把「有 X 秒没能计入统计」说清楚再清（旧宿主没有 toast 时退回控制台说明）。
    const lostSeconds = Math.floor(
      Object.keys(t.unsentDays || {}).reduce((sum, day) => sum + Math.max(0, Number(t.unsentDays[day]) || 0), 0) / 1000
    );
    if (lostSeconds > 0) {
      const message = `有 ${formatDuration(lostSeconds)} 没能计入写作统计（统计文件写入失败），这次秒表已结束`;
      if (typeof toast === 'function') toast(message, 'warn');
      else console.warn(message);
    }
    t.running = false;
    t.segmentStart = 0;
    t.awaitingResume = false;
    t.sessionMs = 0;
    t.unsentMs = 0;
    t.unsentDays = {}; // 五-L12（ES-3）：本次运行还没上报的按日毫秒也一起清掉
    t.capWarnedDay = '';
    stopWriteTimerTicker();
    renderWriteTimer();
    renderDurationSettings();
  }

  // 设置保存后调用：关掉时立刻停表并隐藏按钮；开启时按钮跟着出现。
  function applyWriteTimerConfig() {
    if (!writeDurationEnabled()) {
      void resetWriteTimer({ flush: false });
    } else {
      renderWriteTimer();
      renderDurationSettings();
    }
  }

  // 事件绑定（与搬前 bindEvents() 里的写作计时块逐行一致；由渲染层在原位置调用一次）
  function setupWriteTimerUi() {
    // 写作计时（v0.8-2）：手动开始 / 暂停；只记时长不记内容，不做番茄钟
    const writeTimerBtn = $('btn-write-timer');
    if (writeTimerBtn) {
      writeTimerBtn.addEventListener('click', () => {
        if (state.writeTimer.running) void pauseWriteTimer();
        else startWriteTimer();
      });
    }
  }


    return {
      writeDurationEnabled,
      renderWriteTimer,
      renderDurationSettings,
      startWriteTimer,
      pauseWriteTimer,
      flushWriteTimer,
      resetWriteTimer,
      applyWriteTimerConfig,
      handleSystemSuspend,
      handleSystemResume,
      writeTimerTodaySeconds,
      writeTimerSessionSeconds,
      writeTimerUnsentMs,
      setupWriteTimerUi
    };
  }

  return { create: createWriteTimerUi, REQUIRED_HOST };
});
