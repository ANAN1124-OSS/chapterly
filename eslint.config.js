'use strict';
// 1.7.0 G1a；1.8.0 WP-35：eslint 门禁（flat config，本地 + CI）；1.8.0 WP-36：两条规则都收成 error、清残留 ignores。
//
// 定位：只做**语法级**的两件事——没声明的名字（no-undef）和声明了没人读的名字（no-unused-vars）。
// 语义级检查（floating promise / unhandled rejection）仍由零依赖的 `scripts/lint-gate.js` 负责：
// 那条规则要 TS 解析器才能做准，eslint 这套替代不了，所以这里**不重复造**，两套门禁并存：
//   pnpm lint        → node scripts/lint-gate.js（零依赖；审计 #53 / R6 起只查 floating-promise）
//   npx eslint .     → 本文件（no-undef / no-unused-vars，0 ERROR / 0 WARN；本地与 CI 都跑）
// 审计修复 #53（R6）：lint-gate 原来的 no-undef / no-unused-vars 两条已删 —— 与这里逐项重叠，
// 两套全局白名单只会互相漂移；语法级检查从此只有本文件这一份。
//
// 与 CI 的边界（1.8.0 D-4 / WP-35，WP-36 收口）：`.github/workflows/verify.yml` 现在**跑** `npx eslint .`
// （no-undef / no-unused-vars 均为 error），CI 同时保留
// `node --check` / `npm test` / `a11y --static`。E2E 与打包冒烟仍不进 CI。
// lint-gate 也一直被 CI 强制：`tests/lint-gate.test.js` 在 `npm test` 里 spawn 全仓 lint-gate（0 ERROR 才算过）。
//
// globals 按目录**内联**在这里（不引 globals 包）：node 侧与 renderer 侧完全不同的全局环境，
// 混成一份会让「renderer 里误用 process」这种错误静默通过。
//
// 扫描范围与 lint-gate 对齐：core / renderer / ipc / scripts / tests 五个目录 + main.js / preload.js。

// Node（main 进程 / preload / scripts / tests）能看到的全局名。
const NODE_GLOBALS = {
  require: 'readonly',
  module: 'writable',
  exports: 'writable',
  process: 'readonly',
  __dirname: 'readonly',
  __filename: 'readonly',
  Buffer: 'readonly',
  global: 'readonly',
  console: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  setImmediate: 'readonly',
  clearImmediate: 'readonly',
  queueMicrotask: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  structuredClone: 'readonly',
  fetch: 'readonly',
  performance: 'readonly',
  crypto: 'readonly',
  // Node 18+ 的 Web 平台全局（undici / web streams）：测试里 mock fetch 会直接 new Response / ReadableStream。
  Response: 'readonly',
  Request: 'readonly',
  Headers: 'readonly',
  FormData: 'readonly',
  Blob: 'readonly',
  File: 'readonly',
  ReadableStream: 'readonly',
  WritableStream: 'readonly',
  TransformStream: 'readonly',
  WebSocket: 'readonly',
  Event: 'readonly',
  EventTarget: 'readonly',
  DOMException: 'readonly',
  BroadcastChannel: 'readonly',
  MessageChannel: 'readonly',
  MessagePort: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
};

// renderer 侧：浏览器全局名。少数 renderer 模块（find-logic / editor-logic 等）同时被测试 require，
// 文件里带 `module` / `require` 守卫，所以这里一并放开这三个名字。
const RENDERER_GLOBALS = {
  window: 'readonly',
  document: 'readonly',
  self: 'readonly',
  top: 'readonly',
  parent: 'readonly',
  FontFace: 'readonly',
  navigator: 'readonly',
  location: 'readonly',
  history: 'readonly',
  localStorage: 'readonly',
  sessionStorage: 'readonly',
  console: 'readonly',
  screen: 'readonly',
  devicePixelRatio: 'readonly',
  getComputedStyle: 'readonly',
  matchMedia: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  requestIdleCallback: 'readonly',
  cancelIdleCallback: 'readonly',
  setTimeout: 'readonly',
  clearTimeout: 'readonly',
  setInterval: 'readonly',
  clearInterval: 'readonly',
  queueMicrotask: 'readonly',
  alert: 'readonly',
  confirm: 'readonly',
  prompt: 'readonly',
  scrollTo: 'readonly',
  scrollBy: 'readonly',
  fetch: 'readonly',
  URL: 'readonly',
  URLSearchParams: 'readonly',
  Blob: 'readonly',
  File: 'readonly',
  FileReader: 'readonly',
  FormData: 'readonly',
  Image: 'readonly',
  Audio: 'readonly',
  HTMLElement: 'readonly',
  HTMLInputElement: 'readonly',
  HTMLTextAreaElement: 'readonly',
  HTMLButtonElement: 'readonly',
  HTMLSelectElement: 'readonly',
  HTMLOptionElement: 'readonly',
  HTMLDivElement: 'readonly',
  HTMLSpanElement: 'readonly',
  HTMLAnchorElement: 'readonly',
  HTMLCanvasElement: 'readonly',
  CanvasRenderingContext2D: 'readonly',
  Element: 'readonly',
  Node: 'readonly',
  NodeList: 'readonly',
  DocumentFragment: 'readonly',
  Range: 'readonly',
  Selection: 'readonly',
  Event: 'readonly',
  CustomEvent: 'readonly',
  KeyboardEvent: 'readonly',
  MouseEvent: 'readonly',
  PointerEvent: 'readonly',
  DragEvent: 'readonly',
  DataTransfer: 'readonly',
  MutationObserver: 'readonly',
  ResizeObserver: 'readonly',
  IntersectionObserver: 'readonly',
  DOMParser: 'readonly',
  XMLHttpRequest: 'readonly',
  AbortController: 'readonly',
  AbortSignal: 'readonly',
  structuredClone: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
  performance: 'readonly',
  crypto: 'readonly',
  TextEncoder: 'readonly',
  TextDecoder: 'readonly',
  module: 'writable',
  require: 'readonly',
  exports: 'writable',
};

// 3) 页面上下文驱动脚本：scripts/ 下这几个文件本体在 Node 里跑，但它们把函数**序列化后注入渲染进程**执行
//    （a11y / 对比度 / 基准 / E2E 分组），函数体里写的是页面的 document / window。这类文件必须同时看到两套全局名，
//    只给 node 侧会刷出上百条假 no-undef，只给页面侧又看不见 require / process。
const PAGE_DRIVER_FILES = [
  'scripts/a11y-gate.js',
  'scripts/bench-driver.js',
  'scripts/contrast-driver.js',
  'scripts/screenshot-driver.js',
  'scripts/e2e-scenario.js',
  'scripts/e2e/**/*.js',
];

const PAGE_EXTRA_GLOBALS = {
  self: 'readonly',
  top: 'readonly',
  parent: 'readonly',
  FontFace: 'readonly',
  WebSocket: 'readonly',
  ReadableStream: 'readonly',
  WritableStream: 'readonly',
  Response: 'readonly',
  Request: 'readonly',
  Headers: 'readonly',
  CSS: 'readonly',
  ImageData: 'readonly',
  OffscreenCanvas: 'readonly',
  devicePixelRatio: 'readonly',
  screen: 'readonly',
  navigator: 'readonly',
  location: 'readonly',
  history: 'readonly',
  localStorage: 'readonly',
  sessionStorage: 'readonly',
  getComputedStyle: 'readonly',
  matchMedia: 'readonly',
  requestAnimationFrame: 'readonly',
  cancelAnimationFrame: 'readonly',
  requestIdleCallback: 'readonly',
  alert: 'readonly',
  confirm: 'readonly',
  scrollTo: 'readonly',
  scrollBy: 'readonly',
  Element: 'readonly',
  Node: 'readonly',
  NodeList: 'readonly',
  DocumentFragment: 'readonly',
  Range: 'readonly',
  Selection: 'readonly',
  Event: 'readonly',
  CustomEvent: 'readonly',
  KeyboardEvent: 'readonly',
  MouseEvent: 'readonly',
  PointerEvent: 'readonly',
  DragEvent: 'readonly',
  DataTransfer: 'readonly',
  MutationObserver: 'readonly',
  ResizeObserver: 'readonly',
  IntersectionObserver: 'readonly',
  DOMParser: 'readonly',
  XMLHttpRequest: 'readonly',
  Blob: 'readonly',
  File: 'readonly',
  FileReader: 'readonly',
  FormData: 'readonly',
  atob: 'readonly',
  btoa: 'readonly',
};

// 约定规则集：只有这两条。改这里之前先看 tests/eslint-config.test.js。
const RULES = {
  'no-undef': 'error',
  // 1.8.0 WP-36（D5）：此前记 WARN 的 66 处历史残留（WP-34 把 ipc/ 纳入扫描后为 68 处）已全部清零，
  // 与 no-undef 同为 ERROR。口径不变：只查「已声明但没人读」；函数形参只查最后一个之后（args: 'after-used'），
  // catch 参数不查（caughtErrors: 'none'），`_` 前缀视为有意忽略。
  'no-unused-vars': ['error', { args: 'after-used', caughtErrors: 'none', varsIgnorePattern: '^_' }],
};

module.exports = [
  {
    // 只忽略「不该进语法扫描」的目录：node_modules / 构建产物（dist、out、release、coverage、build 图标资源）/ 本地证据 shots。
    // 1.8.0 WP-36（D13）：删掉 trial/** 与 tests-fixture/** —— 两个目录都不存在，
    // 真实夹具在 tests/fixtures，必须留在扫描范围里（以前被 tests-fixture 这条挡在外面的只有历史目录）。
    ignores: ['node_modules/**', 'dist/**', 'out/**', 'release/**', 'coverage/**', 'build/**', 'shots/**'],
  },
  {
    // A4-GATE-02：根目录的 eslint.config.js 自己也要被这套规则覆盖（以前不在清单里，静默跳过）。
    files: ['main.js', 'preload.js', 'eslint.config.js', 'core/**/*.js', 'ipc/**/*.js', 'scripts/**/*.js', 'tests/**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: NODE_GLOBALS },
    rules: RULES,
  },
  {
    files: PAGE_DRIVER_FILES,
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...NODE_GLOBALS, ...RENDERER_GLOBALS, ...PAGE_EXTRA_GLOBALS },
    },
    rules: RULES,
  },
  {
    files: ['renderer/**/*.js'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'script', globals: RENDERER_GLOBALS },
    rules: RULES,
  },
];
