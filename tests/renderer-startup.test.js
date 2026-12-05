// A6（审计 E8）：启动期与事件回调不许把 rejection 漏成 unhandledrejection。
//
// renderer.js 是浏览器侧 IIFE，node:test 里跑不起来，所以沿用仓库里「读源码做静态闸门」的先例
// （见 tests/ipc-limits.test.js / tests/config-gate.test.js）。这里只钉住审计点名的三个出口：
//   1. DOMContentLoaded 不能直接挂 async 的 init（失败会变成无主 rejection，界面停在一半初始化）；
//   2. 启动时异步加载自定义字体必须 .catch（失败退回内置字体）；
//   3. 拖动章节栏分隔条的 pointerup / dblclick 回调必须自己兜住 persistSidebarWidth 的失败。
// 这些位置以后重构可以改形，但「失败不许漏成 unhandledrejection」这条不许丢，改的时候同步改这里。
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const SOURCE = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'renderer.js'), 'utf8');

// A4-RENDER-01（第四轮审计·低）：装配期与 init 自身的失败以前不经过任何上报通道 ——
// installFailureGuard 在 init 第一行才装，而 api 缺失 / assertInstalled 缺模块 / 60 多个 create()
// 都在脚本求值阶段跑；正式包没有 DevTools，console.error 等于零诊断。现在上报器在第一个模块
// 校验之前就装上，api 缺失时直接给可见提示，init 失败也进同一条留痕通道。
test('A4-RENDER-01：上报器早于模块装配安装，启动失败有留痕与可见提示', () => {
  const guardAt = SOURCE.indexOf('installFailureGuard();');
  const assertAt = SOURCE.indexOf('window.CWRendererAssembly.assertInstalled(window);');
  assert.ok(guardAt > 0, '必须在模块装配前安装失败兜底');
  assert.ok(assertAt > guardAt, '安装点要早于 assertInstalled（模块漏打包的抛出也要被覆盖）');
  // api 缺失分支：先给可见提示再抛诊断错（此时还没有任何 IPC 通道）
  const preloadAt = SOURCE.indexOf('RENDERER_PRELOAD_MISSING');
  const preloadBlock = SOURCE.slice(preloadAt, preloadAt + 900);
  assert.match(preloadBlock, /showStartupFailureNotice\(/, 'preload 缺失要直接给可见提示');
  // toast 装配好后接上提示出口（装配前的失败只留痕，不因 TDZ 把错误处理器自己打挂）
  assert.match(SOURCE, /failureToast = toast;/, 'toast 就绪后要接上提示出口');
  // init 失败：同一份留痕 + 固定可见提示（不是只有 console）
  assert.match(
    SOURCE,
    /init\(\)\.catch\(\(err\) => \{[\s\S]{0,400}?reportBackgroundFailure\('init-failed', err\)[\s\S]{0,400}?showStartupFailureNotice\(/,
    'init 失败要走留痕 + 可见提示'
  );
});

test('静态闸门：启动期与分隔条事件回调都不漏 unhandledrejection（E8）', () => {
  // 1) DOMContentLoaded：不再直接挂 init，而是包一层并 .catch
  assert.equal(
    SOURCE.includes("document.addEventListener('DOMContentLoaded', init);"),
    false,
    'DOMContentLoaded 不能直接挂 async 的 init（E8：rejection 会漏成 unhandledrejection）'
  );
  assert.match(
    SOURCE,
    /document\.addEventListener\('DOMContentLoaded', \(\) => \{[\s\S]{0,400}?init\(\)\.catch\(/,
    'DOMContentLoaded 里的 init() 必须显式 .catch'
  );
  assert.ok(
    /init\(\)\.catch\(\(err\) => \{[\s\S]{0,700}?console\.error\('启动失败'/.test(SOURCE),
    'init 失败至少留一条 console.error（不能静默吞掉）'
  );

  // 2) 启动时加载上次的自定义字体：加载失败退回内置字体，不能漏 rejection
  assert.match(
    SOURCE,
    /loadCustomFont\(state\.config\.editorCustomFontPath, \{ silent: true \}\)[\s\S]{0,220}?\.then\([\s\S]{0,120}?\.catch\(/,
    'loadCustomFont(...).then(...) 必须补 .catch'
  );

  // 3) 分隔条拖动结束 / 双击复位：不再是裸 async 监听器，promise 自己兜住
  assert.equal(
    /window\.addEventListener\('pointerup', async \(\) => \{/.test(SOURCE),
    false,
    'pointerup 监听器不能是裸 async（persistSidebarWidth 失败会漏成 unhandledrejection）'
  );
  assert.match(SOURCE, /persistSidebarWidth\(state\.sidebarWidth\)\.catch\(/, 'pointerup 里要兜住 persistSidebarWidth');
  assert.equal(
    /resizer\.addEventListener\('dblclick', async \(\) => \{/.test(SOURCE),
    false,
    'dblclick 监听器不能是裸 async'
  );
  assert.match(SOURCE, /persistSidebarWidth\(250\)\.catch\(/, '双击复位里要兜住 persistSidebarWidth');
});

// A2U-04（2026-11-26 复核）：document.fonts.add 只增不删 —— 换字体 / 加载失败时要先摘掉旧的
// 'cw-custom-font' face，否则 CSS 仍命中上一份自定义字体（重启才回宋体）。登记逻辑收在
// renderer/font-logic.js（可单测），渲染层只调 add / clear。真实 CSS 解析需真机复核。
test('A2U-04：字体面登记器换新时摘旧、失败清空，渲染层只调登记器', () => {
  const fontLogic = require('../renderer/font-logic');
  assert.equal(typeof fontLogic.createFontFaceRegistry, 'function');
  assert.match(SOURCE, /fontLogic\.createFontFaceRegistry\(/, '渲染层要接 font-logic 的登记器');
  assert.match(SOURCE, /customFontFaceRegistry\.add\(face\)/, '成功注册走登记器（自动摘旧 face）');
  assert.match(SOURCE, /customFontFaceRegistry\.clear\(\)/, '失败回退摘掉旧 face');
  assert.equal(/registeredCustomFontFace/.test(SOURCE), false, 'renderer 不再自己维护 face 列表');
});
