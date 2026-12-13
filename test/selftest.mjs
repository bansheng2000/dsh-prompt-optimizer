// 自测：不连宿主，只验纯逻辑 + insertText 的冲突分支语义（照宿主复刻的最小形状）。
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";

// 用量台账会落盘：所有 apply() 都指到临时目录，绝不碰真机 profile 里那本账。
const TMP_DIR = join(tmpdir(), "po-usage-test-" + process.pid);
const TMP = join(TMP_DIR, "usage.json");
rmSync(TMP_DIR, { recursive: true, force: true });
import { checkRequest, checkIterate, isBlankText, normalizePromptify, SYSTEM_PROMPT, ITERATE_SYSTEM_PROMPT, userPrompt, userPromptForIterate, buildIteratePrompt, fail } from "../lib/optimize.js";

// --- checkRequest ---
assert.deepEqual(checkRequest({ text: "帮我写个爬虫" }), { ok: true, text: "帮我写个爬虫" });
assert.deepEqual(
  checkRequest(null),
  { ok: false, status: 400, error: { code: "bad-json", message: "request body must be an object" } },
);
assert.deepEqual(
  checkRequest({ text: 42 }),
  { ok: false, status: 400, error: { code: "bad-text", message: "field 'text' must be a string" } },
);
assert.deepEqual(
  checkRequest({ text: "   \n " }),
  { ok: false, status: 400, error: { code: "empty", message: "draft is empty, nothing to optimize" } },
);
// 零宽字符：输入框里完全看不见，trim() 也吃不下 → 曾经真的发一次模型调用、记一次尝试。
assert.deepEqual(
  checkRequest({ text: "\u200b" }),
  { ok: false, status: 400, error: { code: "empty", message: "draft is empty, nothing to optimize" } },
);
assert.deepEqual(
  checkRequest({ text: "\u200b\u200c\u200d\u2060 \u200e\u200f\n" }),
  { ok: false, status: 400, error: { code: "empty", message: "draft is empty, nothing to optimize" } },
);
assert.equal(isBlankText("\u200b"), true);
assert.equal(isBlankText("\u00a0\ufeff"), true, "NBSP / BOM 也算空白（\\s 覆盖）");
assert.equal(isBlankText("\u200b好"), false, "夹着零宽的正文不能被当成空");
assert.deepEqual(
  checkRequest({ text: "\u200b帮我写\u200b" }),
  { ok: true, text: "\u200b帮我写\u200b" },
  "零宽只影响空判定，不裁正文",
);
assert.deepEqual(
  checkRequest({ text: "x".repeat(20) }, 10),
  { ok: false, status: 413, error: { code: "too-long", message: "draft is 20 chars, limit 10" } },
);
assert.equal(checkRequest({ text: "ok".repeat(5) }, 100).ok, true);
// L3：回的是 trim 后的原文；长度按码点算（emoji 是 1 个字符，不是 UTF-16 的 2 个）
assert.deepEqual(checkRequest({ text: "  帮我写个爬虫  " }), { ok: true, text: "帮我写个爬虫" }, "首尾空白不进正文");
assert.equal(checkRequest({ text: "😀".repeat(10) }, 10).ok, true, "10 个 emoji 是 10 个字符，不该被判超长");
assert.equal(checkRequest({ text: "😀".repeat(11) }, 10).error.message, "draft is 11 chars, limit 10");

// --- normalizePromptify：剥围栏 + 剥空白 ---
assert.equal(normalizePromptify(42), "");
assert.equal(normalizePromptify("  正文  "), "正文");
assert.equal(normalizePromptify("```\n第一行\n第二行\n```"), "第一行\n第二行");
assert.equal(normalizePromptify("~~~md\n只有一行~~~"), "只有一行");
assert.equal(normalizePromptify("```\n没有收尾"), "```\n没有收尾"); // 缺尾围栏 → 原样返回
// 围栏匹配锚定 ^$：内嵌中间围栏不许吃掉正文
assert.equal(normalizePromptify("前\n```\n中\n```\n后").includes("中"), true);

// --- prompt 形状 ---
assert.ok(SYSTEM_PROMPT.includes("只输出改写后的提示词正文"));
assert.ok(SYSTEM_PROMPT.includes("{{变量}} 占位符逐字保留"),
  "system prompt 必须要求逐字保留 {{变量}}：否则改写时会被改名或填成具体值");
assert.equal(normalizePromptify("  给 {{城市}} 写一份周报  "), "给 {{城市}} 写一份周报",
  "归一化只剥围栏和首尾空白，不能碰变量占位符");
assert.equal(userPrompt("A"), "把下面这段口语化需求改写成提示词：\n\nA");

// --- fail ---
assert.deepEqual(fail(503, "no-llm", "x"), { ok: false, status: 503, error: { code: "no-llm", message: "x" } });

// --- insertText 冲突分支（照 SessionInputShell.actions.insertText 语义的最小复刻）---
function makeInsertText(initialRev) {
  return function insertText(text, span) {
    if (span.draftRev !== initialRev) return false; // 宿主机同名判定
    return String(text).length; // 成功时宿主返回 undefined，这里只示意「插入长度」
  };
}
const okSpan = { start: 0, end: 4, draftRev: 7 };
assert.equal(makeInsertText(7)("新草稿", okSpan), 3);
assert.equal(makeInsertText(8)("新草稿", okSpan), false); // rev 漂移 → 冲突

const vm = await import("node:vm");
const clientSrc = await readFile(new URL("../lib/client.js", import.meta.url), "utf8");
const CATALOG = {
  ok: true,
  value: {
    default: { provider: "deepseek-official", model: "deepseek-chat" },
    routableProviders: ["deepseek-official"],
    groups: [{ id: "deepseek-official", name: "DeepSeek", models: [{ id: "deepseek-chat", name: "deepseek-chat" }, { id: "deepseek-reasoner", name: "deepseek-reasoner" }] }],
  },
};
const calls = [];
let catalogBroken = false; // 让 GET 目录失败，验证下拉框挂了也不影响改写
// 插件详情页的全局模型设置（宿主 /prompt-optimizer/settings）：null = 跟随会话模型。
let settingsModel = null;
// 设置页展示的累计用量（由具体用例设置；默认空 = 还没跑过一次改写）
let usageModel = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, requests: 0, attempts: 0, failed: 0, since: 1700000000000, scope: "persistent", price: null, priceSource: null, cost: null, storeName: "prompt-optimizer-usage.json" };
const SETTINGS_PATH = "/prompt-optimizer/settings";
const fakeFetch = async (url, init) => {
  const method = init?.method ?? "GET";
  calls.push({ method, url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
  if (String(url).endsWith(SETTINGS_PATH)) {
    const sent = init?.body ? JSON.parse(init.body) : undefined;
    if (method === "POST" && sent?.clear === "usage") {
      usageModel = { ...usageModel, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0, requests: 0, attempts: 0, failed: 0 };
      return { status: 200, json: async () => ({ ok: true, value: { model: settingsModel, usage: usageModel, cleared: true } }) };
    }
    if (method === "GET") return { status: 200, json: async () => ({ ok: true, value: { model: settingsModel, usage: usageModel } }) };
    settingsModel = sent.model ?? null;
    return { status: 200, json: async () => ({ ok: true, value: { model: settingsModel, usage: usageModel } }) };
  }
  if (method === "GET") {
    if (catalogBroken) throw new Error("catalog offline");
    // 目录 GET 同时回带全局设置：面板据此决定「本页还没选过时用什么」。
    return { status: 200, json: async () => ({ ok: true, value: { ...CATALOG.value, model: settingsModel } }) };
  }
  return { status: 200, json: async () => ({ ok: true, value: { text: "改写结果" } }) };
};
// 假 h 顺便把 ref 填上（真实 React 在 commit 阶段做的事），否则「开面板聚焦文本框」
// 「写回后回焦按钮」「Tab 环」这些只有节点句柄才能验的行为一条都测不了。
// 只填「还是 null 的」：wrapRef 已被假 useRef 提前塞了布局节点，不能覆盖成渲染树节点。
// __inWrap：我们自己渲染出来的节点都在这块 .po-wrap 里面，Esc 的「有没有我们一份」靠它判定。
let ACTIVE_DOC = null; // 哪个 document 收 focus()（focus 要能改到 activeElement）
const FOCUSABLE_TYPES = new Set(["button", "select", "textarea", "input"]);
const descendants = (n) => (n && Array.isArray(n.kids)
  ? n.kids.flatMap((k) => (k && typeof k === "object" ? [k, ...descendants(k)] : []))
  : []);
const h = (type, props, ...kids) => {
  const node = { type, props: props || {}, kids, __inWrap: true };
  // 真机是 querySelectorAll，这里按键数走一遍树（选择器只覆盖面板里那几个原生控件）。
  node.querySelectorAll = () => descendants(node)
    .filter((k) => FOCUSABLE_TYPES.has(k.type) && k.props?.disabled !== true);
  node.focus = () => {
    node.__focused = (node.__focused ?? 0) + 1;
    if (ACTIVE_DOC) ACTIVE_DOC.activeElement = node;
  };
  const ref = node.props.ref;
  // 根节点例外：wrapRef 要的是布局假节点（offsetWidth/querySelector），别被渲染树节点盖掉。
  if (ref && typeof ref === "object" && node.props.className !== "po-wrap") ref.current = node;
  return node;
};
// 假 DOM 节点：面板位移要量 offsetWidth / getBoundingClientRect，宿主组件要用
// addEventListener。面板几何默认给一套「桌面：图标在视口右侧够宽处」的值，
// 需要别的布局就用 LAYOUT 覆盖。
let LAYOUT = { panelWidth: 420, wrapRight: 1200, vw: 1440, vh: 900 };
const mkStyle = () => {
  const props = {};
  return { props, setProperty: (k, v) => { props[k] = v; }, removeProperty: (k) => { delete props[k]; } };
};
// 面板和 wrap 都是单例：clampPanel 写入 --po-shift，断言要读回同一个对象。
let panelNode = { style: mkStyle(), get offsetWidth() { return LAYOUT.panelWidth; }, getBoundingClientRect: () => ({ left: 0, right: LAYOUT.panelWidth }) };
const wrapNode = { style: mkStyle(), querySelector: (sel) => (sel === ".po-panel" ? panelNode : null),
  // Esc 的归属判定用：真机是 DOM 祖先关系，这里是「这个节点是我们渲染的那棵树里的」。
  contains: (el) => !!(el && el.__inWrap === true),
  getBoundingClientRect: () => ({ left: LAYOUT.wrapRight - 33, right: LAYOUT.wrapRight, top: 840, bottom: 866, width: 33, height: 26 }) };
const resetLayout = (next) => { LAYOUT = next; panelNode.style = mkStyle(); };

// 状态槽要跨渲染留存：点击改的是 state，断言必须重渲染后才看得见新树。
// （先前只重渲染一次就断言，面板永远读不到——假红。）
// 假 React 的 state/ref 要跨渲染稳定：hook 调用顺序固定，所以用「每次渲染从 0 重新
// 计数 + 全局槽位数组」来还原 React 语义。点击改的是 state，断言必须再渲染一次才看得见新树。
const ui = { s: [], refs: [], cur: 0, refCur: 0, effectCur: 0, effects: [], pending: [] };
const fakeReact = {
  createElement: h,
  useState: (init) => {
    const i = ui.cur++;
    if (!(i in ui.s)) ui.s[i] = init;
    return [ui.s[i], (v) => { ui.s[i] = typeof v === "function" ? v(ui.s[i]) : v; }];
  },
  // useEffect 先记账，等整棵树（含 ref）建完再跑 —— 和真 React 的 commit 阶段一致。
  // 直接在这里跑会早于 h() 建节点：focus/ref 相关的行为一条都测不出来（假绿或假红都见过）。
  // deps 语义照旧：没变就完全不碰（否则每次重渲染都重复注册监听，测试会数出 2 个）。
  useEffect: (fn, deps) => {
    ui.pending.push({ i: ui.effectCur++, fn, deps });
  },
  // ref 要拿到真实节点：React 在提交时把 DOM 填进 ref.current。组件树里第一个带 ref
  // 的元素就是 .po-wrap，这里直接给个假节点（含 querySelector/offsetWidth）。
  useRef: (v) => {
    const i = ui.refCur++;
    // 组件里第一个 null 引用就是 .po-wrap（React 在提交时填真实节点）；后面的 null 引用
    // 拿到普通的 {current:null}——再按「null 就给 wrapNode」会让 L7 的 abort ref 拿到假 DOM。
    if (!(i in ui.refs)) {
      if (v === null && !ui.wrapGiven) { ui.wrapGiven = true; ui.refs[i] = { current: wrapNode }; }
      else ui.refs[i] = { current: v };
    }
    return ui.refs[i];
  },
  useCallback: (fn) => fn,
};
let registration;
let injectedStyle = null;
const fakeDocument = {
  baseURI: "http://127.0.0.1:19387/",
  createElement: () => (injectedStyle = { setAttribute() {}, remove() {}, textContent: "" }),
  head: { appendChild() {} },
};
const sandbox = { fetch: fakeFetch }; // 可换 fetch，用来模拟慢请求
// 可控时钟（L5）：client.js 的目录缓存带 60s TTL，测试不可能真等一分钟。
// 只覆盖 Date.now / 无参 new Date，其余（new Date(ms)）照常工作。
const RealDate = Date;
let fakeNow = 1_700_000_000_000;
class FakeDate extends RealDate {
  constructor(...args) { super(...(args.length > 0 ? args : [fakeNow])); }
  static now() { return fakeNow; }
}
class FakeAbortController {
  constructor() { this.signal = { aborted: false }; }
  abort() { this.signal.aborted = true; }
}
// 每次调用 = 一次页面加载：client.js 里的目录缓存是模块级状态，重新挂一次就回到
// 「本页还没拉过目录」。第一个挂载同时做契约断言（模块 id / 只向宿主要 react / inject 槽）。
// sessionStorage 是「一个标签页」的范围：同页刷新还在，换一次 mountClient（= 新页面）也还在。
const sharedStorage = (() => {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
    keys: () => [...map.keys()],
  };
})();
function mountClient() {
  let registration;
  const style = { tag: null };
  // 组件要在 resize 上挂 clampPanel，沙箱 window 必须有事件接口；顺便记下挂了几个，
  // 断言「面板关闭后不监听」。
  const win = {
    __ModuleLoader__: { load: (r) => { registration = r; } },
    listeners: {},
    addEventListener(t, fn) { (win.listeners[t] ??= []).push(fn); },
    removeEventListener(t, fn) { win.listeners[t] = (win.listeners[t] || []).filter((f) => f !== fn); },
  };
  // document 级监听也要能挂/能断言：生成中图标按钮 disabled、焦点掉到 body 时，
  // wrap 上的 onKeyDown 收不到键，只有 document 那层兜得住 Esc。
  const doc = {
    baseURI: fakeDocument.baseURI,
    listeners: {},
    activeElement: null, // focus() 会写这里；Esc 的归属判定读它
    addEventListener(t, fn) { (doc.listeners[t] ??= []).push(fn); },
    removeEventListener(t, fn) { doc.listeners[t] = (doc.listeners[t] || []).filter((f) => f !== fn); },
    createElement: () => (style.tag = { setAttribute() {}, remove() {}, textContent: "" }),
    head: { appendChild() {} },
  };
  ACTIVE_DOC = doc;
  vm.runInNewContext(clientSrc, {
    window: win,
    document: doc,
    URL,
    Date: FakeDate,
    sessionStorage: sharedStorage,
    // 新 context 只有 ECMAScript 内建对象，没有 web 平台对象：AbortController 得自己给
    // （真机渲染进程是浏览器环境，本来就有）。
    AbortController: FakeAbortController,
    console,
    clearTimeout: () => {},
    setTimeout: () => 0,
    get fetch() { return sandbox.fetch; },
  });
  assert.equal(registration.id, "dsh-prompt-optimizer");
  const face = registration.factory((spec) => {
    assert.equal(spec, "react", "客户端只该向宿主模块表要 react");
    return fakeReact;
  });
  assert.equal(typeof face.apply, "function");
  assert.equal(face.inject.join(","), "slots");
  const entries = [];
  face.apply({
    effect: (fn) => fn(),
    slots: { inject: (key, fn) => fn(), register: (options, Comp) => { entries.push({ options, Comp }); } },
  });
  assert.equal(entries.length, 2, "两个 slot：输入框按钮 + 插件详情页的设置");
  const registered = entries.find((e) => e.options.name === "conversation.input.right");
  const settings = entries.find((e) => e.options.name === "plugins.row.config");
  assert.equal(typeof registered.Comp, "function", "slot 条目必须直接注册组件，不能是无参包装");
  assert.equal(registered.options.id, "prompt-optimizer");
  assert.ok(settings, "必须注册插件详情页的设置项（plugins.row.config）");
  assert.equal(settings.options.key, "dsh-prompt-optimizer#prompt-optimizer",
    "详情页设置以「包名#行 id」为键，键错了配置控件根本不会出现");
  return { registered, settings, style, win, doc };
}
const mount = mountClient();

// 宿主 useInput 是 materializeStandardBinding 生成的 React selector hook，只能在渲染期调。
// 之前的 bug：把它写在 onClick 的异步回调里 → 非渲染期调 hook 抛错 → 面板弹了但是空的、
// 目录 GET 也没发出去。这层守卫就是为那条回归留的（假 React 不查 hook 规则）。
let inRender = false;
const useInputOf = (state) => (sel) => {
  if (!inRender) throw new Error("useInput 只能在渲染期调用");
  return sel(state);
};
const INPUT = {
  useInput: useInputOf({ draft: "帮我写个爬虫", draftRev: 3 }),
  inputActions: { captureInsertion: () => ({ start: 0, end: 6, draftRev: 3 }), insertText: () => {} },
};
// render = 再渲染一次（state/ref 保留）；fresh = 开一个新场景（state 全清、请求记录全清）。
// 第二个参数是 mountClient() 的返回值：传了就用那份挂载（另一个「页面」）的组件和样式。
let mounted = mount;
// 假 React 的 commit：按 hook 顺序跑这一轮登记下来的 effect（deps 没变就跳过）。
const commitEffects = () => {
  for (const p of ui.pending) {
    const prev = ui.effects[p.i];
    const same = prev !== undefined && Array.isArray(p.deps) && Array.isArray(prev.deps)
      && p.deps.length === prev.deps.length && p.deps.every((d, k) => Object.is(d, prev.deps[k]));
    if (same) continue;
    if (prev && typeof prev.cleanup === "function") prev.cleanup();
    const cleanup = p.fn();
    ui.effects[p.i] = { deps: p.deps, cleanup: typeof cleanup === "function" ? cleanup : null };
  }
};
const render = (props = INPUT, m = mounted) => {
  ui.cur = 0;
  ui.refCur = 0;
  ui.effectCur = 0; // effect 槽按「本次渲染内的 hook 序号」索引，必须和 state/ref 一样每次归零
  ui.pending = [];
  inRender = true;
  let tree;
  try {
    tree = m.registered.Comp(props);
  } finally {
    inRender = false;
  }
  // commit 阶段：树和 ref 都建好了才跑 effect，顺序与 hook 顺序一致。
  commitEffects();
  return tree;
};
// fresh = 一个新场景（新页面）：先卸载旧的（跑清理函数、state/ref 丢掉），
// 再挂一次。useEffect 会在这次渲染里真实触发，所以「挂载时偷偷拉目录」
// 「挂载时注入全局样式」这类副作用现在能被抓到（之前 useEffect 是空实现）。
const fresh = (props = INPUT, m = mounted) => {
  for (const e of ui.effects) if (e && typeof e.cleanup === "function") e.cleanup();
  ui.effects.length = 0;
  ui.effectCur = 0;
  ui.s.length = 0;
  ui.refs.length = 0;
  ui.wrapGiven = false; // 假 useRef 的「第一个 null 引用 = .po-wrap」是每场景一次的判定
  calls.length = 0;
  return render(props, m);
};
// 目录是 fire-and-forget：loadCatalog().then(setCat) 不在 await 链上，
// 断言下拉框之前得先把微任务排干，否则还在加载中。
const flush = async () => { for (let i = 0; i < 8; i++) await Promise.resolve(); };
const panel = (tree) => tree.kids.find((k) => k && k.props && k.props.className === "po-panel");
const btn = (tree) => tree.kids.find((k) => k && k.type === "button").props;
const panelRows = (tree) => panel(tree).kids.filter((k) => k && k.props && k.props.className === "po-row");
const actBtn = (tree, label) =>
  panelRows(tree).flatMap((r) => r.kids)
    .find((k) => k && k.type === "button" && k.kids[0] === label);
const msgOf = (tree) => panelRows(tree).flatMap((r) => r.kids)
  .find((k) => k && k.props && k.props.className === "po-msg");
const deepFind = (node, pred) => {
  if (!node || typeof node !== "object") return undefined;
  if (Array.isArray(node.kids)) for (const k of node.kids) { const hit = deepFind(k, pred); if (hit) return hit; }
  return pred(node) ? node : undefined;
};
// 渲染整棵树再递归找：空闲态断言要的是「整棵树上什么都没有」，
// 不能只 peek 面板子节点——那样面板没渲染时 deepFind 当然也找不到。
const getSelect = (props, m) => deepFind(render(props, m), (k) => k.type === "select");
const getModelIcon = (props, m) => deepFind(render(props, m), (k) => k?.props?.className === "po-model");

// --- 空闲态：只有按钮，没有面板 ---
{
  const tree = fresh({ useInput: INPUT.useInput });
  assert.equal(tree.props.className, "po-wrap", "组件根必须是 .po-wrap，CSS 以它为作用域根");
  assert.equal(panel(tree), undefined, "没点就不该有面板");
  const iconNode = tree.kids.find((k) => k && k.type === "button").kids.find((k) => k && k.type === "img");
  assert.ok(iconNode, "按钮应当渲染图标");
  assert.ok(iconNode.props.src.startsWith("data:image/png;base64,iVBORw0KGgo"), "图标应是内联 PNG data URI");
  assert.ok(iconNode.props.src.length > 2000, "图标数据应真实存在，不是占位串");
  const png = Buffer.from(iconNode.props.src.slice("data:image/png;base64,".length), "base64");
  assert.deepEqual([...png.subarray(0, 8)], [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a], "内联数据必须是真 PNG 头");
  const w = png.readUInt32BE(16), hgt = png.readUInt32BE(20);
  assert.equal(hgt, 40, "图标按 40px 高内联，交给 CSS 缩到 20px 渲染");
  assert.ok(Math.abs(w / hgt - 2500 / 1677) < 0.01, "图标应保持 3:2");
}

// --- 点一下：面板出现 + 真发请求 ---
{
  let t = fresh(INPUT);
  assert.equal(btn(t)["aria-expanded"], false);
  await btn(t).onClick();
  await flush();
  t = render(INPUT); // 重渲染：state 已变，面板这时才在树上
  assert.ok(panel(t), "点了就该有面板");
  const post = calls.filter((c) => c.method === "POST");
  assert.equal(post.length, 1, "点一次发一次 POST");
  assert.equal(post[0].body.text, "帮我写个爬虫", "请求体必须带当前草稿");
  assert.equal("model" in post[0].body, false, "默认跟随会话模型，请求体不该带 model");
  assert.equal(post[0].body.follow, true,
    "跟随会话模型必须显式报 follow:true，否则宿主会拿插件详情页的全局设置兜底");
  assert.equal("sessionId" in post[0].body, false, "L8：宿主没给会话 id 就不带这个字段（由宿主回落）");
  assert.ok(calls.some((c) => c.method === "GET"), "还要拉一次模型目录");
  const ta = panel(t).kids.find((k) => k && k.type === "textarea");
  assert.ok(ta, "面板里得有可编辑文本框（用户要的「聊天框」）");
  assert.equal(ta.props.value, "改写结果", "文本框里应当就是生成的提示词，可直接读可改");
  // 改文本框 → 状态更新
  ta.props.onChange({ target: { value: "我自己改的" } });
  assert.equal(ui.s[2], "我自己改的", "文本框改动要进 state");
  // 再点收起、再点打开：目录不该再拉一次。用户报「有时候还是会刷新模型列表」——
  // 每次点开都重新 GET，下拉框会先塌回「跟随会话模型」再跳出来，看着像列表在闪。
  const getsBefore = calls.filter((c) => c.method === "GET").length;
  await btn(t).onClick(); // 收起
  await flush();
  t = render(INPUT);
  assert.equal(panel(t), undefined, "再点收起");
  await btn(t).onClick(); // 再打开
  await flush();
  t = render(INPUT);
  assert.equal(calls.filter((c) => c.method === "GET").length, getsBefore, "目录是缓存的，同一页面不该反复拉");
  // L5：缓存要过期。没有 TTL 的话，改完配置/新装 provider 得刷新整个页面才看得见新模型。
  fakeNow += 61_000;
  await btn(t).onClick(); // 收起
  await flush();
  t = render(INPUT);
  await btn(t).onClick(); // 过了 TTL 再打开
  await flush();
  t = render(INPUT);
  assert.equal(calls.filter((c) => c.method === "GET").length, getsBefore + 1, "L5：过了 60s TTL 要重新拉目录");
    const sel = deepFind(panel(t), (k) => k.type === "select");
  assert.ok(sel.kids.length > 1, "再打开时模型列表应立刻在，不用等网络");
}

// --- 面板出屏夹取（桌面端报「不行」的根因）---
// 面板 right:0 贴着图标往左展开，图标离视口左边不足面板宽时整块跑到屏幕外，
// 只剩右边几个控件可见（截图里标题/下拉/文本全在屏外）。clampPanel 量左溢出写
// --po-shift，transform 把它平回来。
{
  // 桌面：图标右缘 1200，视口 1440，面板 420 → 面板左缘 780，够宽，不需要位移
  resetLayout({ panelWidth: 420, wrapRight: 1200, vw: 1440, vh: 900 });
  let t = fresh(INPUT);
  await btn(t).onClick();
  await flush();
  t = render(INPUT); // 重渲染才跑 effect（假 React 没有调度器，靠 render() 推进）
  assert.equal(panelNode.style.props["--po-shift"], undefined,
    "图标离左边够远时不该位移（--po-shift 要被删掉，否则会平出右边）");
  // 左侧栏一开：图标右缘只剩 300，面板左缘 = 300-420 = -120 → 需要右移 128
  resetLayout({ panelWidth: 420, wrapRight: 300, vw: 1440, vh: 900 });
  t = fresh(INPUT);
  await btn(t).onClick();
  await flush();
  t = render(INPUT);
  assert.equal(panelNode.style.props["--po-shift"], "128px",
    "左溢出 120 + 8px 安全边 = 右移 128");
  // resize 时要重新夹：视口变窄后再夹一次
  LAYOUT = { panelWidth: 420, wrapRight: 100, vw: 1440, vh: 900 };
  const handlers = mounted.win.listeners.resize || [];
  assert.ok(handlers.length === 1, "面板开着时要监听 resize");
  handlers[0]();
  assert.equal(panelNode.style.props["--po-shift"], "328px", "resize 后按新布局重算溢出");
  // 面板收起后必须解绑，别在关闭状态白跑几何。
  // 注意要再 render 一次：清理函数是在 open 变 false 的那次渲染里跑的（真实 React
  // 在 commit 阶段解绑），点完就断言等于断言得太早。
  t = render(INPUT);
  await btn(t).onClick();
  await flush();
  render(INPUT);
  assert.equal((mounted.win.listeners.resize || []).length, 0, "面板关闭后要解绑 resize");
}

// --- 没点就不该有面板，也不该发任何请求 ---
// 用户报「有时候啥都不点还是会加载模型」：挂载/重渲染/父组件刷新都不该碰网络。
{
  const tree = fresh(INPUT, mount);
  // 再多渲染十次：宿主重渲染（切会话、输入内容变化）会反复走到这里
  for (let i = 0; i < 10; i++) {
    const t = render(INPUT, mount);
    assert.equal(calls.length, 0, "渲染不该发请求");
    assert.equal(panel(t), undefined, "没点就不该有面板");
    assert.equal(getSelect(INPUT, mount), undefined, "没点就不该有下拉框");
    assert.equal(getModelIcon(INPUT, mount), undefined, "没点就不该有加载中标记");
  }
  const btnNode = tree.kids.find((k) => k && k.type === "button");
  assert.ok(btnNode, "空闲态也得有按钮");
  assert.equal(btnNode.props.disabled, false, "空闲时按钮不该被禁用");
}

// --- 「用这条」写回草稿：整段替换，且「写没写进去」要有信号 ---
// 曾经用 insertText(captureInsertion() 的 span)，而 captureInsertion 给的是光标位置
// （塌缩 span）→ 结果被追加到原文后面（用户报「现在是直接填在原内容后」）。
// 现在：span 覆盖整段 {start:0, end:生成时草稿长度}，且优先走宿主 insertText ——
// 它自己校验 revision（span.draftRev !== rev → 返回 false），比我们猜可靠；
// setDraft 只是老宿主的退路（没有返回值，只能回读确认）。
{
  let inserted = null, givenSpan = null, setDraftCalls = 0;
  const props = { useInput: INPUT.useInput, inputActions: {
    captureInsertion: () => ({ start: 6, end: 6, draftRev: 3 }),
    insertText: (txt, span) => { inserted = txt; givenSpan = span; }, // 宿主成功时返回 undefined
    setDraft: () => { setDraftCalls += 1; },
  } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  assert.equal(inserted, "改写结果", "「用这条」要把整段草稿换成改写结果");
  assert.equal(setDraftCalls, 0, "有 insertText 就不该走无返回值的 setDraft");
  // 逐字段比：span 是在 vm 沙箱里建的，deepEqual 跨 realm 会因原型不同而误判。
  assert.equal(givenSpan.start, 0, "span 必须覆盖整段草稿，否则是追加");
  assert.equal(givenSpan.end, 6, "end 用生成时那份草稿的长度，不是点击那一刻的");
  assert.equal(givenSpan.draftRev, 3, "draftRev 交给宿主做 revision 校验");
  const btnEl = t.kids.find((k) => k && k.type === "button");
  t = render(props);
  assert.equal(panel(t), undefined, "写回成功才收起面板");
  assert.ok((btnEl.__focused ?? 0) > 0, "写回后面板消失，焦点要回到图标按钮（别丢到 body）");
}
// span 的 end 必须是**原始**草稿长度：草稿带前导空白时按 trim 长度切会错位，切成半截原文
{
  let givenSpan = null;
  const props = { useInput: useInputOf({ draft: "  帮我写个爬虫", draftRev: 3 }),
    inputActions: { insertText: (txt, span) => { givenSpan = span; } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  assert.equal(givenSpan.end, 8, "span.end 要覆盖原始草稿（2 空格 + 6 字），否则只剩半截原文");
}
// 老宿主没有 insertText：退化成 setDraft（整段替换），并回读确认真的写进去了
{
  let composer = "帮我写个爬虫";
  const props = { useInput: useInputOf({ get draft() { return composer; }, draftRev: 3 }),
    inputActions: { setDraft: (txt) => { composer = txt; } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  assert.equal(composer, "改写结果", "老宿主仍要能整段替换");
  t = render(props); // 草稿发布 → 回读确认
  t = render(props);
  assert.equal(panel(t), undefined, "回读确认写进去了才收起面板");
}
// 老宿主 setDraft 抛错：必须留在面板上提示，不许静默当成功
{
  const props = { useInput: INPUT.useInput, inputActions: { setDraft: () => { throw new Error("编辑器只读"); } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  t = render(props);
  assert.ok(panel(t), "写不进去时不该收起面板");
  assert.match(String(msgOf(t).kids[0] ?? ""), /手动复制/, "写不进去要给出可操作的提示");
}
// #34：草稿里有引用/附件 chip（insertText 的 span 在 detect 坐标里映射不上）→
// 不硬塞，也不能静默失败：两段式确认「仍然写回」才走整段 setDraft。
{
  let composer = "帮我写个爬虫";
  let writes = 0;
  const props = { useInput: useInputOf({ get draft() { return composer; }, draftRev: 3 }),
    inputActions: {
      insertText: () => false, // chip：整段 span 映射不上，宿主返回 false
      setDraft: (txt) => { writes += 1; composer = txt; },
    } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  t = render(props);
  assert.ok(panel(t), "不许直接整段覆盖（会清掉引用），也不许静默收起");
  assert.match(String(msgOf(t).kids[0] ?? ""), /引用|附件/, "要说清代价是清掉引用/附件");
  assert.equal(writes, 0, "确认之前一次都不许写");
  assert.ok(actBtn(t, "仍然写回"), "面板里要有第二段：仍然写回");
  assert.ok(actBtn(t, "取消"), "面板里要有取消");
  actBtn(t, "仍然写回").props.onClick();
  assert.equal(writes, 1, "确认之后才走 setDraft");
  assert.equal(composer, "改写结果");
  t = render(props);
  t = render(props);
  assert.equal(panel(t), undefined, "回读确认写进去了才收起面板");
}
// #34 取消：退回去，一个字节都不写
{
  const props = { useInput: INPUT.useInput,
    inputActions: { insertText: () => false, setDraft: () => { throw new Error("取消之后不该写"); } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  t = render(props);
  actBtn(t, "取消").props.onClick();
  t = render(props);
  assert.ok(panel(t), "取消后面板留着");
  assert.ok(actBtn(t, "用这条"), "取消后回到正常两个按钮");
  assert.equal(actBtn(t, "仍然写回"), undefined, "确认态要收掉");
}
// #35：改了又撤销回原文（revision 变了、内容逐字相同）→ 要能写回，用当次渲染的 rev
{
  let composer = "帮我写个爬虫";
  let rev = 3;
  let givenSpan = null;
  const props = { useInput: useInputOf({ get draft() { return composer; }, get draftRev() { return rev; } }),
    inputActions: { insertText: (txt, span) => { givenSpan = span; } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  rev = 9; // 用户改了又撤销：内容回到原样，revision 已经前进
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  assert.ok(givenSpan, "内容相同就该正常写回");
  assert.equal(givenSpan.draftRev, 9, "内容相同时要用当次渲染的 revision，旧 rev 会被宿主当冲突");
  t = render(props);
  assert.equal(panel(t), undefined, "写进去了就收起面板");
}
// #39：老宿主静默拒绝（收下但不改草稿）不能拖到用户下次输入才报
{
  let composer = "帮我写个爬虫";
  const props = { useInput: useInputOf({ get draft() { return composer; }, draftRev: 3 }),
    inputActions: { setDraft: () => {} } }; // 收下，但草稿一个字符都没变
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  t = render(props); // 紧邻的那次：草稿没变，还在等宿主发布
  composer = "用户后来打的字"; // 用户早忘了那次点击，接着输入
  t = render(props); // 隔了两轮渲染：过期核对必须丢掉
  t = render(props); // 再渲染一次，让（不该出现的）提示有机会落到树上
  assert.equal(String(msgOf(t).kids[0] ?? ""), "", "过期的那次核对要丢掉，别把提示砸到用户脸上");
}
// 老宿主 setDraft 抛错：必须留在面板上提示，不许静默当成功
{
  const props = { useInput: INPUT.useInput, inputActions: { setDraft: () => { throw new Error("编辑器只读"); } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  t = render(props);
  assert.ok(panel(t), "写不进去时不该收起面板");
  assert.match(String(msgOf(t).kids[0] ?? ""), /手动复制/, "写不进去要给出可操作的提示");
}
// insertText 自己抛错（宿主边提交边拆编辑器之类）也要挡住，不能把异常甩出去
{
  const props = { useInput: INPUT.useInput, inputActions: { insertText: () => { throw new Error("boom"); } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick(); // 不抛 = 通过
  t = render(props);
  assert.ok(panel(t), "抛错时留在面板上");
  assert.ok(actBtn(t, "仍然写回"), "抛错也只走到「确认后整段写」这一档，不硬写");
}
// #1：生成之后输入框被改过 —— 这一下写回就是覆盖用户的新输入，必须先拦住
{
  let composer = "帮我写个爬虫";
  let inserted = null;
  const props = { useInput: useInputOf({ get draft() { return composer; }, draftRev: 3 }),
    inputActions: { insertText: (txt) => { inserted = txt; } } };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  composer = "另一个需求"; // 用户又改了输入框
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  t = render(props);
  assert.equal(inserted, null, "草稿变过就不许写回（会覆盖用户新输入）");
  assert.ok(panel(t), "留在面板上让人看见原因");
  assert.match(String(msgOf(t).kids[0] ?? ""), /草稿已变动/);
}

// --- 改完草稿可重新生成：以当下草稿为准 ---
{
  let draft = "帮我写个爬虫";
  const props = { useInput: useInputOf({ get draft() { return draft; }, draftRev: 3 }), inputActions: INPUT.inputActions };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  draft = "改过的需求";
  t = render(props); // 宿主 store 变了会驱动重渲染，generate 的闭包随之拿到新草稿
  await actBtn(t, "重新生成").props.onClick();
  const posts = calls.filter((c) => c.method === "POST");
  assert.equal(posts.length, 2, "重新生成再发一次 POST");
  assert.equal(posts[1].body.text, "改过的需求", "重新生成必须用当下草稿，而不是上次的文本");
}

// --- 多轮「继续改」：以面板里这一版为原稿，就地替换，不读输入框草稿 ---
{
  const props = INPUT;
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  const iterOf = (tree) => panelRows(tree).flatMap((r) => r.kids)
    .find((k) => k && k.props && k.props.className === "po-iter-in");
  const textOf = (tree) => deepFind(panel(tree), (k) => k && k.props && k.props.className === "po-text");
  // 开面板即自动生成第一版（老行为），所以这时已经有结果了。
  assert.equal(textOf(t).props.value, "改写结果");
  assert.ok(iterOf(t), "有结果后面板要出现「再改一句」输入框");
  assert.equal(actBtn(t, "按这句改").props.disabled, true, "没写要求时「按这句改」禁用");
  iterOf(t).props.onChange({ target: { value: "更简洁" } });
  t = render(props);
  assert.equal(actBtn(t, "按这句改").props.disabled, false, "写了要求就该能点");
  calls.length = 0;
  await actBtn(t, "按这句改").props.onClick();
  await flush();
  const post = calls.find((c) => c.method === "POST");
  assert.ok(post, "继续改要发一次 POST");
  assert.equal(post.body.instruction, "更简洁", "请求要带那句修改要求");
  assert.equal(post.body.previous, "改写结果", "请求要以面板里这一版为原稿");
  assert.equal(post.body.text, "改写结果", "text 兜底也放这一版，绝不读输入框草稿");
  t = render(props);
  assert.equal(textOf(t).props.value, "改写结果", "成功后文本框就地换成新版");
  assert.equal(iterOf(t).props.value, "", "成功后清空那句要求");
}

// --- 选模型：带上 {provider, model} ---
{
  const props = { useInput: INPUT.useInput, inputActions: INPUT.inputActions };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  await flush();
  t = render(props);
  const sel2 = panelRows(t).flatMap((r) => r.kids).find((k) => k && k.type === "select");
  assert.ok(sel2, "面板里得有模型下拉框");
  const opts = sel2.kids.filter((k) => k && k.type === "option");
  assert.equal(opts[0].kids[0], "跟随会话模型", "第一个选项必须是「跟随会话模型」");
  assert.ok(opts.length >= 3, "目录里每个模型都要有选项");
  assert.ok(opts.some((o) => o.props.value === "deepseek-official/deepseek-chat"), "选项值应是 provider/model");
  sel2.props.onChange({ target: { value: "deepseek-official/deepseek-reasoner" } });
  t = render(props); // 重渲染后重新取按钮，闭包里才有新的 open 状态
  await actBtn(t, "重新生成").props.onClick();
  const last = calls.filter((c) => c.method === "POST").at(-1);
  assert.deepEqual(last.body.model, { provider: "deepseek-official", model: "deepseek-reasoner" },
    "选了模型必须按 {provider, model} 发给宿主");
}

// --- 再点一次：收起面板，不再发请求 ---
{
  let t = fresh(INPUT);
  await btn(t).onClick();
  await flush();
  t = render(INPUT);
  calls.length = 0;
  await btn(t).onClick();
  await flush();
  assert.equal(calls.length, 0, "开着的时候再点是关闭，不该发请求");
  t = render(INPUT);
  assert.equal(panel(t), undefined, "再点应当收起面板");
}

// --- M4：Esc 关面板（键盘路径） ---
{
  const props = { useInput: useInputOf({ draft: "   ", draftRev: 1 }) };
  let t = fresh(props);
  assert.equal(typeof t.props.onKeyDown, "function",
    "Esc 处理要挂在 .po-wrap 根节点上，键盘事件才能从按钮/面板冒泡上来");
  t.props.onKeyDown({ key: "Escape", stopPropagation() {} }); // 没开面板时按 Esc：只该是无害的空操作
  assert.equal(panel(render(props)), undefined, "没开面板时 Esc 不该凭空开面板");
  await btn(t).onClick();
  await flush();
  t = render(props);
  assert.ok(panel(t), "先有面板才谈得上关");
  t.props.onKeyDown({ key: "a", stopPropagation() {} });
  t = render(props);
  assert.ok(panel(t), "只有 Esc 才关，别的键不能顺手关掉面板");
  let stopped = 0;
  t.props.onKeyDown({ key: "Escape", stopPropagation: () => { stopped += 1; } });
  t = render(props);
  assert.equal(panel(t), undefined, "Esc 应当收起面板");
  assert.equal(stopped, 1, "Esc 要 stopPropagation，否则宿主会把 Esc 当成关输入框/取消");
}

// --- #5/#4：生成中焦点掉到 body 也要能 Esc（document 级兜底），关面板要顺带掐请求 ---
{
  const m2 = await mountClient();
  let land = null, sig = null;
  sandbox.fetch = (url, init) => {
    if (init?.method === "POST") { sig = init.signal; return new Promise((_, rej) => { land = rej; }); }
    return fakeFetch(url, init);
  };
  let t = fresh(INPUT, m2);
  const chain = btn(t).onClick(); // 故意不 await：POST 挂在 fetch 里
  await flush();
  t = render(INPUT, m2); // open=true 的那次渲染才跑 effect，监听这时才挂上
  const docKeys = m2.doc.listeners.keydown ?? [];
  assert.equal(docKeys.length, 1,
    "面板开着要在 document 上兜一层 Esc：生成中按钮 disabled、焦点会掉到 body，wrap 收不到键");
  docKeys[0]({ key: "Escape", stopPropagation() {} });
  assert.ok(sig, "先确认 POST 带上了 AbortSignal");
  assert.equal(sig.aborted, true, "关面板要真的掐掉在途请求，别让宿主一路烧到 60s");
  t = render(INPUT, m2);
  assert.equal(panel(t), undefined, "焦点不在 wrap 里时 Esc 也要关得掉面板");
  land?.(new Error("aborted"));
  await chain.catch(() => {});
  assert.equal((m2.doc.listeners.keydown || []).length, 0, "面板关了要解绑 document 监听");
  sandbox.fetch = fakeFetch;
}
// --- #4：目录还在路上时把面板关掉 —— 这条链路作废，绝不能「关了面板还发一次改写」 ---
{
  const m3 = await mountClient(); // 新页面 = 目录缓存空的，第一次 GET 一定真发
  let releaseGet = null;
  sandbox.fetch = (url, init) => {
    if ((init?.method ?? "GET") === "GET") {
      return new Promise((resolve) => { releaseGet = () => resolve(fakeFetch(url, init)); });
    }
    return fakeFetch(url, init);
  };
  let t = fresh(INPUT, m3);
  const chain = btn(t).onClick(); // 卡在「等目录回来」
  await flush();
  assert.ok(releaseGet, "第一次点开要先拉目录（这里故意把它挂住）");
  t = render(INPUT, m3);
  await btn(t).onClick(); // 再点一次 = 收起面板（目录还没回来）
  releaseGet();
  await chain;
  await flush();
  t = render(INPUT, m3);
  assert.equal(panel(t), undefined, "面板已经关了");
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "关了面板就不许再发改写请求");
  sandbox.fetch = fakeFetch;
}
// --- #6：面板要有 aria 关联 + 对话框语义（读屏/键盘才知道按钮控制的是哪块） ---
{
  let t = fresh(INPUT);
  const id = btn(t)["aria-controls"];
  assert.ok(typeof id === "string" && id.length > 0, "按钮要用 aria-controls 指明它控制哪个面板");
  await btn(t).onClick();
  await flush();
  t = render(INPUT);
  const p = panel(t);
  assert.equal(p.props.id, id, "面板 id 必须与按钮的 aria-controls 对上");
  assert.equal(p.props.role, "dialog");
  assert.equal(p.props["aria-modal"], "true", "浮层面板要报 aria-modal");
  assert.equal(p.props["aria-labelledby"], id + "-title", "aria-modal 必须配 aria-labelledby，别只留半套");
  assert.equal(p.props["aria-label"], undefined, "有 labelledby 就不该再叠一个 aria-label 抢名字");
  const titleEl = deepFind(p, (k) => k && k.props && k.props.className === "po-title" && k.props.id);
  assert.equal(titleEl.props.id, id + "-title", "标题节点要有 aria-labelledby 指的那个 id");
  assert.equal(p.props.tabIndex, -1, "面板本身要可聚焦（焦点管理用）");
}
// --- #8：面板里的旧结果不能跨到「输入框已经变了」的下一次 ---
{
  let composer = "帮我写个爬虫";
  const props = { useInput: useInputOf({ get draft() { return composer; }, draftRev: 3 }), inputActions: INPUT.inputActions };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  assert.equal(deepFind(panel(t), (k) => k.type === "textarea").props.value, "改写结果", "先有一份结果");
  await btn(t).onClick(); // 收起
  await flush();
  composer = ""; // 用户清空了输入框
  t = render(props);
  await btn(t).onClick(); // 再打开
  await flush();
  t = render(props);
  assert.ok(panel(t), "空草稿也开面板（说原因）");
  assert.equal(deepFind(panel(t), (k) => k.type === "textarea").props.value, "",
    "#8：输入框已经变了，面板里的旧结果必须清掉，否则「用这条」会把旧内容写进新草稿");
}

// --- #33：焦点管理。开面板聚焦文本框；Tab 在面板内成环（aria-modal 不能是假的） ---
{
  let t = fresh(INPUT);
  await btn(t).onClick();
  await flush();
  t = render(INPUT);
  const ta = deepFind(panel(t), (k) => k.type === "textarea");
  assert.ok((ta.__focused ?? 0) > 0, "面板一打开焦点就该进文本框，别让人再 Tab 一圈找输入点");
}
{
  const m4 = await mountClient();
  let t = fresh(INPUT, m4);
  await btn(t).onClick();
  await flush();
  t = render(INPUT, m4);
  const keys = m4.doc.listeners.keydown ?? [];
  assert.equal(keys.length, 1, "面板开着要挂一层 document keydown（Esc + Tab 环）");
  const panelEl = panel(t);
  const list = panelEl.querySelectorAll();
  assert.ok(list.length >= 4, "面板里要能数出可聚焦控件（下拉/文本框/按钮）");
  let prevented = 0;
  m4.doc.activeElement = list[list.length - 1];
  keys[0]({ key: "Tab", shiftKey: false, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 1, "最后一个控件上按 Tab 必须自己拦下，否则焦点穿到背后页面");
  assert.equal(m4.doc.activeElement, list[0], "Tab 从末尾回卷到开头");
  m4.doc.activeElement = list[0];
  keys[0]({ key: "Tab", shiftKey: true, preventDefault: () => {} });
  assert.equal(m4.doc.activeElement, list[list.length - 1], "Shift+Tab 从开头回卷到末尾");
  m4.doc.activeElement = { __inWrap: false }; // 焦点莫名其妙跑到面板外
  keys[0]({ key: "Tab", shiftKey: false, preventDefault: () => {} });
  assert.equal(m4.doc.activeElement, list[0], "焦点在面板外时要拉回面板第一个控件");
  m4.doc.activeElement = list[1];
  prevented = 0;
  keys[0]({ key: "Tab", shiftKey: false, preventDefault: () => { prevented += 1; } });
  assert.equal(prevented, 0, "中间的控件交给浏览器自己走，别抢（否则 Shift+Tab 会乱跳）");
}

// --- #40：Esc 只在我们「有份」的时候管，不能吞掉宿主的 Esc ---
{
  const m6 = await mountClient();
  let t = fresh(INPUT, m6);
  await btn(t).onClick();
  await flush();
  t = render(INPUT, m6);
  const keys = m6.doc.listeners.keydown ?? [];
  let stopped = 0;
  const ev = () => ({ key: "Escape", stopPropagation: () => { stopped += 1; } });
  m6.doc.activeElement = { __inWrap: false }; // 用户在宿主的浮层/控件里按 Esc
  keys[0](ev());
  t = render(INPUT, m6);
  assert.ok(panel(t), "焦点在宿主别处时 Esc 归宿主，我们不许顺手关面板");
  assert.equal(stopped, 0, "更不许把这次 Esc 吞掉（宿主菜单会关不掉）");
  const inside = deepFind(panel(t), (k) => k.type === "textarea");
  const btnEl = t.kids.find((k) => k && k.type === "button"); // Esc 前那棵树的按钮（ref 指着它）
  m6.doc.activeElement = inside; // 焦点在我们的面板里
  keys[0](ev());
  assert.equal(stopped, 1, "焦点在面板里时 Esc 是我们的：要 stopPropagation");
  t = render(INPUT, m6);
  assert.equal(panel(t), undefined, "并且关掉面板");
  assert.ok((btnEl.__focused ?? 0) > 0, "关掉后焦点回到图标按钮");
}

// --- #36：等目录期间用户改了草稿 → 作废链路，不许按旧文本发出去 ---
{
  const m5 = await mountClient();
  let releaseGet = null;
  sandbox.fetch = (url, init) => {
    if ((init?.method ?? "GET") === "GET") {
      return new Promise((resolve) => { releaseGet = () => resolve(fakeFetch(url, init)); });
    }
    return fakeFetch(url, init);
  };
  let composer = "帮我写个爬虫";
  const props = { useInput: useInputOf({ get draft() { return composer; }, draftRev: 3 }), inputActions: INPUT.inputActions };
  let t = fresh(props, m5);
  const chain = btn(t).onClick(); // 卡在等目录
  await flush();
  assert.ok(releaseGet, "先确认卡在目录上");
  composer = "现改的需求"; // 用户边等边改
  t = render(props, m5);
  releaseGet();
  await chain;
  await flush();
  t = render(props, m5);
  assert.equal(calls.filter((c) => c.method === "POST").length, 0,
    "旧文本不该发出去；也不许按新文本自动重跑（那是一次没人要求的调用）");
  assert.match(String(msgOf(t).kids[0] ?? ""), /草稿已更新/, "要说清为什么这次没结果");
  sandbox.fetch = fakeFetch;
}

// --- 空草稿：开面板但不发请求，且给提示 ---
{
  const props = { useInput: useInputOf({ draft: "   ", draftRev: 1 }) };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  assert.equal(calls.filter((c) => c.method === "POST").length, 0, "空草稿不发 POST");
  t = render(props);
  assert.ok(panel(t), "空草稿也开面板，让人看见为什么没结果");
  assert.match(msgOf(t).kids[0], /空的/, "空草稿要说明原因");
}

// --- 看不见的空白（零宽字符）：也不能发请求、不能记尝试 ---
{
  const props = { useInput: useInputOf({ draft: "\u200b \u2060", draftRev: 1 }) };
  const before = calls.length;
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  assert.equal(calls.length - before, 0, "零宽草稿连 GET 都别额外发，更别说 POST");
  t = render(props);
  assert.ok(panel(t), "零宽草稿也开面板");
  assert.match(msgOf(t).kids[0], /空的/, "零宽草稿要按空处理并说明原因");
}

// --- props 缺 inputActions：必须给提示，不能静默 ---
{
  const props = { useInput: INPUT.useInput };
  let t = fresh(props);
  await btn(t).onClick();
  await flush();
  t = render(props);
  actBtn(t, "用这条").props.onClick();
  t = render(props);
  assert.match(msgOf(t).kids[0], /手动复制/, "拿不到输入框接口要提示手动复制");
}

// --- 目录拿不到也不影响改写（下拉框退回「跟随会话模型」）---
{
  // 缓存是模块级状态，早先的用例已经把好目录缓下来了，必须整份重新挂一次 client.js
  // 才能回到「本页还没拉过目录」的状态——直接改 catalogBroken 是不生效的（踩过）。
  const reloaded = await mountClient();
  catalogBroken = true;
  let t = fresh(INPUT, reloaded);
  await btn(t).onClick();
  await flush();
  await flush();
  t = render(INPUT, reloaded);
  assert.equal(deepFind(panel(t), (k) => k.type === "textarea").props.value, "改写结果",
    "拉不到模型目录也要照样出结果");
  const selEl = deepFind(panel(t), (k) => k.type === "select");
  assert.equal(selEl.kids.filter((k) => k && k.type === "option").length, 1, "目录挂了只剩「跟随会话模型」一项");
  // 失败不该被缓存住：目录恢复后下次打开必须重试，否则一次抖动就永远是单选项。
  catalogBroken = false;
  const getsAfterFail = calls.filter((c) => c.method === "GET").length;
  await btn(t).onClick(); // 收起
  await flush();
  t = render(INPUT, reloaded);
  await btn(t).onClick(); // 再打开
  await flush();
  t = render(INPUT, reloaded);
  assert.ok(calls.filter((c) => c.method === "GET").length > getsAfterFail, "目录失败后要允许下次重试");
  assert.ok(deepFind(panel(t), (k) => k.type === "select").kids.length > 1, "恢复后模型列表要出来");
}

// --- 请求还在飞时再点：不能重复发（busy 守卫）---
{
  let release;
  const hold = new Promise((r) => { release = r; });
  const realFetch = fetch;
  void realFetch;
  const slowFetch = async (url, init) => {
    if ((init?.method ?? "GET") === "POST") {
      calls.push({ method: "POST", url: String(url), body: JSON.parse(init.body) });
      await hold;
      return { status: 200, json: async () => ({ ok: true, value: { text: "慢结果" } }) };
    }
    return fakeFetch(url, init);
  };
  sandbox.fetch = slowFetch;
  let t = fresh(INPUT);
  const first = btn(t).onClick();
  t = render(INPUT);
  await actBtn(t, "重新生成").props.onClick();
  assert.equal(calls.filter((c) => c.method === "POST").length, 1, "上一次还没回来，不该再发一次");
  // 生成中必须有可见状态：上一次用户报「点了没反应」就是既没文字也没进度
  assert.match(String(msgOf(t).kids[0] ?? ""), /生成中/, "请求在飞时面板要有可见提示");
  release();
  await first;
  sandbox.fetch = fakeFetch;
}

// --- 失败提示不能被「生成中」的清理顺手抹掉 ---
{
  sandbox.fetch = async (url, init) => {
    if ((init?.method ?? "GET") === "POST") {
      calls.push({ method: "POST", url: String(url) });
      return { status: 503, json: async () => ({ ok: false, error: { message: "模型不可用" } }) };
    }
    return fakeFetch(url, init);
  };
  let t = fresh(INPUT);
  await btn(t).onClick();
  await flush();
  t = render(INPUT);
  assert.match(String(msgOf(t).kids[0] ?? ""), /生成失败.*模型不可用/, "失败原因要留在面板上");
  sandbox.fetch = fakeFetch;
}
// --- 面板用量行：只显示本次的输入/输出（累计统计已搬去插件设置页）---
{
  const used = { input: 1234, output: 567, cacheRead: 200, cacheWrite: 0, total: 2001 };
  const hostUsage = { input: 9999, output: 888, cacheRead: 0, cacheWrite: 0, total: 10887,
    requests: 7, attempts: 9, failed: 1, since: 1700000000000, scope: "persistent",
    price: null, priceSource: null, cost: null };
  sandbox.fetch = async (url, init) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    if (method === "GET") return { status: 200, json: async () => ({ ok: true, value: { ...CATALOG.value, usage: hostUsage } }) };
    return { status: 200, json: async () => ({ ok: true, value: { text: "带用量的结果", used, usage: hostUsage } }) };
  };
  const statsEl = (tree) => deepFind(tree, (k) => k && k.props && k.props.className === "po-stats");
  // 只打开面板、没改写时不能显示任何用量：GET 回的是累计台账，不是「本次」。
  {
    const savedNow = fakeNow;
    fakeNow += 120_000; // 越过目录 TTL，让 open 时真去拉一次（回包里带 usage）
    try {
      const p = { useInput: useInputOf({ draft: "  ", draftRev: 1 }) };
      let x = fresh(p);
      await btn(x).onClick();
      x = render(p); // 面板打开 → 触发 open 里的目录兜底 effect
      await flush(); await flush();
      x = render(p);
      assert.equal(statsEl(x), undefined, "没改写就不许显示用量数字（累计在设置页）");
    } finally { fakeNow = savedNow; }
  }
  let t = fresh(INPUT);
  await btn(t).onClick();
  await flush(); await flush();
  t = render(INPUT);
  const el = statsEl(t);
  assert.ok(el, "宿主回了 used 就该有本次用量行");
  const line = el.kids[0];
  assert.match(line, /输入 1\.2K/, "过长的数字缩成 K/M/B");
  assert.match(line, /输出 567/, "没到 1000 照原样写");
  assert.match(line, /^本次 token：/, "面板只讲这一次改写");
  for (const noise of ["合计", "缓存读", "成功", "尝试", "约 "]) {
    assert.ok(!line.includes(noise), "面板不该再显示「" + noise + "」——累计统计在设置页：" + line);
  }
  assert.match(el.props.title, /本次改写/, "悬停也只讲本次");
  assert.match(el.props.title, /输入 1,234/, "悬停给精确值");
  assert.match(el.props.title, /插件 → dsh-prompt-optimizer → 配置/, "悬停要指路到设置页");
  sandbox.fetch = fakeFetch;
}

// --- 风格 + 可复用模板：面板可选，请求体带 style/template，结果里的变量要列出来 ---
{
  const TEMPLATE_TEXT = "你是 {{角色}}，请针对 {{产品名}} 用 {{语气}} 写一段文案。";
  sandbox.fetch = async (url, init) => {
    const method = init?.method ?? "GET";
    calls.push({ method, url: String(url), body: init?.body ? JSON.parse(init.body) : undefined });
    if (method === "GET") return { status: 200, json: async () => ({ ok: true, value: { ...CATALOG.value, model: null, usage: usageModel } }) };
    return { status: 200, json: async () => ({ ok: true, value: { text: TEMPLATE_TEXT, used: { input: 10, output: 20, cacheRead: 0, cacheWrite: 0, total: 30 } } }) };
  };
  let t = fresh(INPUT);
  await btn(t).onClick();
  await flush(); await flush();
  t = render(INPUT);
  const styleSel = deepFind(panel(t), (k) => k && k.type === "select" && k.props["aria-label"] === "改写风格");
  assert.ok(styleSel, "面板要有「风格」下拉");
  assert.deepEqual(styleSel.kids.map((k) => k.props.value), ["standard", "review", "concise", "role"], "四种风格都在，标准排第一");
  const tplBox = () => deepFind(panel(render(INPUT)), (k) => k && k.type === "input" && k.props.type === "checkbox");
  assert.equal(tplBox().props.checked, false, "模板开关默认关闭");
  styleSel.props.onChange({ target: { value: "review" } });
  tplBox().props.onChange({ target: { checked: true } });
  t = render(INPUT);
  await actBtn(t, "重新生成").props.onClick();
  await flush();
  const last = calls.filter((c) => c.method === "POST" && !c.url.endsWith(SETTINGS_PATH)).at(-1);
  assert.equal(last.body.style, "review", "风格要发给宿主");
  assert.equal(last.body.template, true, "模板开关要发给宿主");
  t = render(INPUT);
  const varsEl = deepFind(t, (k) => k && k.props && k.props.className === "po-vars");
  assert.ok(varsEl, "模板模式下要在面板里列出变量");
  const varsText = String(varsEl.kids[0]);
  for (const v of ["角色", "产品名", "语气"]) assert.ok(varsText.includes("{{" + v + "}}"), "变量清单要含 " + v);
  assert.equal(new Set(varsText.match(/\{\{[^}]+\}\}/g)).size, 3, "重复变量只列一次");
  sandbox.fetch = fakeFetch;
}

// --- 设置页：累计用量 + 成功/尝试/失败 + 清除统计 ---
{
  usageModel = { input: 2000, output: 500, cacheRead: 100, cacheWrite: 0, total: 2600,
    requests: 4, attempts: 5, failed: 1, since: 1700000000000, scope: "persistent",
    price: null, priceSource: null, cost: null, storeName: "prompt-optimizer-usage.json" };
  const page = await mountClient();
  const renderCard = () => {
    ui.cur = 0; ui.refCur = 0; ui.effectCur = 0; ui.pending = [];
    inRender = true;
    let tree2;
    try { tree2 = page.settings.Comp({ view: "page" }).type(); } finally { inRender = false; }
    commitEffects();
    return tree2;
  };
  ui.s.length = 0; ui.refs.length = 0; ui.effects.length = 0;
  calls.length = 0;
  let card = renderCard();
  await flush(); await flush();
  card = renderCard();
  const usageEl = deepFind(card, (k) => k && k.props && k.props.className === "po-settings-usage");
  assert.ok(usageEl, "设置页要有累计用量块");
  const lineOf = (tree) => deepFind(tree, (k) => k && k.props && String(k.kids && k.kids[0] || "").includes("累计 token"));
  const countsOf = (tree) => deepFind(tree, (k) => k && k.props && String(k.kids && k.kids[0] || "").includes("成功 "));
  const lineEl = lineOf(card);
  assert.ok(lineEl, "要显示累计 token");
  assert.match(String(lineEl.kids[0]), /输入 2K/, "累计输入按 K 缩写");
  assert.match(String(lineEl.kids[0]), /合计 2\.6K/, "累计合计");
  assert.match(String(countsOf(card).kids[0]), /成功 4 \/ 尝试 5 · 失败 1/, "成功/尝试/失败都要有");
  const clearBtn = deepFind(card, (k) => k && k.type === "button" && k.kids[0] === "清除统计");
  assert.ok(clearBtn, "要有清除按钮");
  clearBtn.props.onClick();
  await flush(); await flush();
  card = renderCard();
  assert.match(String(lineOf(card).kids[0]), /输入 0 · 输出 0/, "清除后归零");
  assert.ok(calls.some((c) => c.method === "POST" && c.url.endsWith(SETTINGS_PATH) && c.body && c.body.clear === "usage"),
    "清除要 POST clear=usage");
}

// --- CSS 断言（图标尺寸 + all:unset 保持不变）---
const styleCss = mount.style.tag.textContent;
const iconCss = /\.po-icon \{([^}]*)\}/.exec(styleCss)[1];
const btnCss = /\.po-btn \{([^}]*)\}/.exec(styleCss)[1];
const btnDecl = btnCss.replace(/\/\*[\s\S]*?\*\//g, "");
assert.ok(/border:\s*none/.test(btnCss) && /background:\s*none/.test(btnCss),
  "按钮不得自带边框或底色，否则图标外会出现一圈框");
assert.ok(/(^|;)\s*all:\s*unset\s*;/.test(btnDecl), "按钮需 all:unset，避免宿主 button 样式再加回 padding/边框");
assert.ok(/height:\s*20px/.test(iconCss) && /width:\s*auto/.test(iconCss),
  "CSS 应只锁图标高度、宽度自适应，否则会被压变形");

// --- CSS 必须真的能命中 ---
// 曾经的 bug：所有规则写成 [data-plugin-css="po"] .po-icon，而 data-plugin-css 是打在
// <style> 标签自己身上的标记，根本不在按钮的祖先链里 → 规则全部失效，按钮露出浏览器
// 默认样式（2px outset 边框 + 6px padding），看起来就是"图标外面一直有个框"。
// 先剥注释再判定：注释里正解释着这件事，直接扫原文只会命中注释（本项目踩过两次）。
const bareCss = styleCss.replace(/\/\*[\s\S]*?\*\//g, "");
assert.ok(!/data-plugin-css/.test(bareCss), "CSS 不得用 data-plugin-css 做作用域（它在 <style> 自身上，不是祖先）");
// at-rule（@media）不是选择器，它的块里装的是别处也要遵守作用域根的规则——过滤掉再校验。
const selectors = [...bareCss.matchAll(/(?:^|\})\s*([^{}]+?)\s*\{/g)].map((m) => m[1].trim()).filter((s) => !s.startsWith("@"));
assert.ok(selectors.length >= 10, `应有若干条规则，实际 ${selectors.length}`);
// 两个真实作用域根：聊天页 = .po-wrap（按钮/面板），插件详情页 = .po-settings（设置卡片）。
// 两者都是组件自己渲染出来的祖先；别的前缀（比如 data-plugin-css）一律静默失效。
for (const sel of selectors) {
  assert.ok(sel.startsWith(".po-wrap") || sel.startsWith(".po-settings"),
    `每条规则都要以真实祖先（.po-wrap 或 .po-settings）开头，否则静默失效：${sel}`);
}
// 面板必须绝对定位且不被裁：宿主 .RlGAzG_card 只有 box-sizing/圆角/阴影，没有 overflow:hidden，
// 所以挂在按钮旁的 .po-panel 能溢出到输入框上方。
assert.ok(/\.po-panel \{[\s\S]*?position:\s*absolute/.test(bareCss), "面板要绝对定位，否则会把输入框撑高");
const panelCss = /\.po-panel \{([^}]*)\}/.exec(bareCss)[1];
assert.ok(!/\btop:\s*\d/.test(panelCss), "面板要挂在图标上方（bottom），不是下方");
assert.ok(/bottom:\s*calc\(100%/.test(panelCss), "面板用 bottom:calc(100% + Npx) 贴到图标上沿");
assert.ok(/width:\s*min\(/.test(panelCss) && /100vw/.test(panelCss),
  "宽度必须按视口兜底，否则手机窄屏会出屏");
assert.ok(/max-height:[^;]*vh/.test(panelCss) && /overflow:\s*auto/.test(panelCss),
  "面板要限高可滚，矮屏才看得全");
assert.ok(/\.po-row \{[^}]*flex-wrap:\s*wrap/.test(bareCss), "面板行要能换行，否则窄屏挤不下");
assert.ok(/\.po-text \{[^}]*max-height:\s*40vh/.test(bareCss), "文本框也要限高，不能把面板撑出屏");
// 手机版实测（用户截图）：宿主把输入框那一行重排后，图标落到屏幕最左边，按图标对齐的面板
// 从左边缘出屏，只剩「重新生成」看得见。所以窄屏必须有一条脱离图标、改用视口锚定的 @media 规则。
const narrow = /@media \(max-width: 640px\) \{([\s\S]*?)\n {6}\}/.exec(bareCss);
assert.ok(narrow, "必须有窄屏 @media 规则，手机端面板不能只按图标对齐");
const narrowBody = narrow[1];
assert.ok(/\.po-panel \{[\s\S]*?position:\s*fixed/.test(narrowBody), "窄屏面板要脱离图标、贴视口定位");
assert.ok(/\.po-panel \{[\s\S]*?left:\s*8px[\s\S]*?right:\s*8px/.test(narrowBody), "窄屏面板要左右双向锚定，保证全宽可见");
assert.ok(/\.po-panel \{[\s\S]*?top:/.test(narrowBody), "窄屏面板固定在顶部，不跟着图标上下跳");
const narrowPanel = /\.po-panel \{([^}]*)\}/.exec(narrowBody)[1];
assert.ok(/\bbottom:\s*auto/.test(narrowPanel),
  "窄屏面板必须把 base 的 bottom:calc(100% + 6px) 显式盖成 auto，否则会和 top 一起把面板高度撑爆");
assert.ok(!/\bbottom:\s*(?!auto)[^;]*\d/.test(narrowPanel), "窄屏面板的 bottom 只能是 auto");
// M4：焦点可见性。按钮/下拉/操作按钮都用了 all:unset（连 UA focus 框一起抹），
// 文本框原来在 :focus 里显式写 outline:none —— 结果纯键盘操作完全看不到焦点在哪。
// 修法是用 :focus-visible 补回（鼠标点击不闪框，键盘/程序聚焦才出现）。
assert.ok(!/\.po-text:focus \{[^}]*outline:\s*none/.test(bareCss), ":focus 里不许写 outline:none，焦点环会被抹掉");
assert.match(bareCss, /\.po-text:focus-visible \{[^}]*outline:\s*2px/, "文本框要用 :focus-visible 补回焦点环");
for (const cls of ["po-btn", "po-model", "po-act"]) {
  assert.match(bareCss, new RegExp("\\.po-wrap \\." + cls + ":focus-visible \\{[^}]*outline:\\s*2px"),
    "." + cls + " 用了 all:unset，必须补 :focus-visible 焦点框，否则 Tab 到它看不见焦点");
}
assert.ok(!/:focus-visible[^{}]*\{[^}]*outline:\s*none/.test(bareCss), "焦点框不能又被别处盖成 none");
// token 拼错会静默失效（本项目曾连写 5 个不存在的 token）。只许用 asar 里实测存在的名字，
// 外加本插件自己写入的 --po-shift（面板位移，clampPanel 在开面板时 setProperty）。
const KNOWN_TOKENS = new Set([
  "--dsw-alias-label-primary", "--dsw-alias-label-secondary", "--dsw-alias-state-error-primary",
  "--dsw-alias-state-business-primary", "--dsw-alias-border-l1", "--dsw-alias-bg-layer-1",
  "--dsw-alias-interactive-bg-hover", "--dsw-radius-sm", "--dsw-radius-panel",
  "--dsw-elevation-panel", "--dsw-specific-input-major", "--dsw-font-family",
  "--dsw-font-xs-13", "--dsw-font-xxs-12", "--po-shift",
]);
for (const m of bareCss.matchAll(/var\((--[a-z0-9-]+)/g)) {
  assert.ok(KNOWN_TOKENS.has(m[1]), `未知宿主 token，拼错会静默不生效：${m[1]}`);
}

// --- 宿主路由契约 ---
// 契约照抄 WebServer.match()：exact 表按 pathname 精确命中，前导斜杠是硬要求。
const { apply } = await import("../lib/index.js");
let route, dispose;
apply({ inject: (deps, fn) => fn({ effect: (fn2) => { dispose = fn2(); },
  webServer: { register: (r) => { if (r.path === "/prompt-optimizer/api") route = r; return () => { route = undefined; }; } } }) }, { rules: { storeFile: TMP, modelFile: join(TMP_DIR, "main-model.json"), minIntervalMs: 0, catalogTtlMs: 0 } });
assert.equal(route.kind, "exact");
assert.equal(route.path, "/prompt-optimizer/api", "路由路径必须带前导斜杠，否则宿主 match() 匹配不到");

// 最小 req/res：req 是 data/end 事件源，res 收 writeHead + end。
function call(method, url, body) {
  return new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(status) { this.status = status; },
      end(text) { this.payload = JSON.parse(text); resolve(this); } };
    const req = { method, url, headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev, fn) { this[ev] = fn; }, destroy() {} };
    route.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    // handler 是 async；只有走到 readJson 的请求才注册 data/end 监听器，
    // 提前 4xx/405 返回的请求没有，所以喂 body 要放下一轮并守卫。
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(body)); req.end(); } }, 0);
  });
}
const okRoute = await call("POST", "/prompt-optimizer/api", JSON.stringify({ text: "hi" }));
assert.equal(okRoute.status, 503, "路由/解析/校验都过了，才轮到 llm 不可用");
assert.equal(okRoute.payload.error.code, "no-llm");
const badText = await call("POST", "/prompt-optimizer/api", JSON.stringify({ text: 42 }));
assert.equal(badText.status, 400);
assert.equal(badText.payload.error.code, "bad-text");
// L2：超大 body 以前是 req.destroy() 当解析失败处理 —— 客户端拿到的是断连 + 400 bad-json。
// 现在要如实回 413，而且不该把超限的字节继续堆在内存里。
const huge = await call("POST", "/prompt-optimizer/api", JSON.stringify({ text: "x".repeat(2_100_000) }));
assert.equal(huge.status, 413, "超过 2MB 的请求体要回 413，而不是悄悄断连");
assert.equal(huge.payload.error.code, "too-large");
const wrongMethod = await call("DELETE", "/prompt-optimizer/api", "");
assert.equal(wrongMethod.status, 405, "只有 GET/POST 合法");
// GET 是模型目录：llm 不可用时也要返回可解析的空目录，而不是崩掉。
const catRoute = await call("GET", "/prompt-optimizer/api", "");
assert.equal(catRoute.status, 200);
assert.deepEqual(catRoute.payload.value.groups, [], "llm 不可用时目录为空数组");
assert.equal(catRoute.payload.value.default, null, "取不到默认模型就是 null");

// --- pickModel（纯逻辑）---
{
  const { pickModel } = await import("../lib/optimize.js");
  assert.equal(pickModel(undefined), null);
  assert.equal(pickModel({}), null);
  assert.equal(pickModel({ model: "x" }), null, "model 不是对象时当没传");
  assert.equal(pickModel({ model: { provider: "p" } }), null, "缺 model 时当没传");
  assert.equal(pickModel({ model: { provider: "", model: "m" } }), null, "空 provider 当没传");
  assert.deepEqual(pickModel({ model: { provider: " p ", model: " m " } }), { provider: "p", model: "m" }, "要去空白");
}

// --- 风格 / 模板（纯逻辑）---
{
  const { pickStyle, pickTemplate, buildSystemPrompt, STYLES } = await import("../lib/optimize.js");
  assert.deepEqual(STYLES, ["standard", "review", "concise", "role"]);
  assert.equal(pickStyle({}), "standard", "缺省就是标准");
  assert.equal(pickStyle({ style: " REVIEW " }), "review", "去空白 + 小写");
  assert.equal(pickStyle({ style: "bogus" }), "standard", "未知风格回落标准，不许报错");
  assert.equal(pickStyle({ style: 42 }), "standard");
  assert.equal(pickTemplate({}), false, "模板默认关");
  assert.equal(pickTemplate({ template: true }), true);
  assert.equal(pickTemplate({ template: "yes" }), false, "只认布尔 true");
  assert.equal(buildSystemPrompt("standard", false), SYSTEM_PROMPT, "默认组合必须与旧版逐字一致");
  assert.match(buildSystemPrompt("review", false), /审查型/);
  assert.match(buildSystemPrompt("concise", false), /精简/);
  assert.match(buildSystemPrompt("role", false), /角色设定/);
  assert.match(buildSystemPrompt("standard", true), /\{\{变量名\}\}/, "模板模式要说明变量写法");
  assert.ok(!buildSystemPrompt("standard", false).includes("模板模式"));
}

// --- 多轮「继续改」（纯逻辑）---
{
  assert.equal(checkIterate({}), null, "没有 instruction 不算继续改，走单轮");
  assert.equal(checkIterate({ instruction: "   " }), null, "空白 instruction 也不算继续改");
  assert.equal(checkIterate({ instruction: 42 }), null, "非字符串 instruction 当没传");
  assert.deepEqual(checkIterate({ previous: " 旧版 ", instruction: " 更简洁 " }),
    { ok: true, previous: "旧版", instruction: "更简洁" }, "继续改要回 trim 后的两段");
  const noPrev = checkIterate({ instruction: "更简洁" });
  assert.equal(noPrev.status, 400);
  assert.equal(noPrev.error.code, "empty-previous", "明确是继续改却没原稿：要报错，不能拿空原稿去改");
  assert.equal(checkIterate({ previous: "p", instruction: "改".repeat(2001) }).error.code, "instruction-too-long");
  assert.equal(checkIterate({ previous: "改".repeat(8001), instruction: "改" }).error.code, "previous-too-long");
  // 按码点算：2000 个 emoji 恰好不超限（用 .length 会算成 4000 被误拒）
  assert.equal(checkIterate({ previous: "p", instruction: "🙂".repeat(2000) }).ok, true);
  assert.equal(buildIteratePrompt().startsWith(ITERATE_SYSTEM_PROMPT), true, "默认继续改 prompt = iterate 基底");
  assert.ok(!buildIteratePrompt().includes("模板模式"), "没开模板就不带模板段");
  assert.match(buildIteratePrompt("standard", true), /\{\{变量名\}\}/, "模板模式在继续改里同样生效");
  assert.match(buildIteratePrompt("review"), /审查型/, "风格在继续改里同样生效");
  assert.ok(!SYSTEM_PROMPT.includes("只改提示词本身"), "单轮 prompt 不能被继续改的指令串味");
  assert.match(userPromptForIterate("旧版提示词", "更简洁"), /这是现有提示词：[\s\S]*旧版提示词[\s\S]*更简洁/);
}


// --- 宿主必须真的按客户端选的模型去调，并回显实际用的那个 ---
// 上面的 call() 假 ctx 没有 llm.stream，POST 在 503 就返回了，走不到模型解析——
// 所以这里换一个带 stream 的 sctx 重新注册路由，专门覆盖「选模型」这条路径。
{
  let used = null;
  const fakeLlm = {
    // p-empty 没有任何模型：宿主要跳过它，否则下拉框会出现一个空分组
    listProviders: () => [{ id: "p-only", name: "Only" }, { id: "p-empty", name: "Empty" }],
    listModels: async (id) => (id === "p-empty" ? [] : [{ id: "m-only", name: "Only Model" }]),
    stream: (opts) => {
      used = { provider: opts.provider, model: opts.model, system: opts.system, maxTokens: opts.maxTokens, sessionId: opts.sessionId, messages: opts.messages };
      return (async function* () { yield { type: "text-delta", text: "改写后的正文" }; })();
    },
  };
  let r3;
  apply({ inject: (deps, fn) => fn({
    effect: (fn2) => { fn2(); },
    llm: fakeLlm,
    agentDefaultModel: { currentSelection: () => ({ provider: "session-model", model: "session-model" }) },
    agents: { get: () => ({ session: { requestHeader: () => ({ config: { provider: "hdr", model: "hdr" } }) } }) },
    // 真实形状：宿主 ClientSessions 没有 current()（照 dsh-api-session-controller 抄）
    sessions: {},
    webServer: { register: (r) => { if (r.path === "/prompt-optimizer/api") r3 = r; return () => {}; } },
  }) }, { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } });
  assert.equal(r3.path, "/prompt-optimizer/api");
  const callWith = (method, body) => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    const req = { method, url: "/prompt-optimizer/api", headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev, fn) { this[ev] = fn; }, destroy() {} };
    r3.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(body)); req.end(); } }, 0);
  });
  // 不带 model → 跟随会话（requestHeader）
  const followed = await callWith("POST", JSON.stringify({ text: "hi" }));
  assert.equal(followed.status, 200, "llm 可用且不指定 model 时应成功");
  assert.equal(used.provider + "/" + used.model, "hdr/hdr", "默认跟随会话模型");
  assert.equal(used.system, SYSTEM_PROMPT, "系统提示词必须原样传给模型");
  // 4096 起步：推理模型（deepseek-v4.1-flash）会把 1024 全吃在 reasoning_content 上，
  // 正文一个字符都不剩 —— 实测直连 opencode-go 就是这样。
  assert.ok(used.maxTokens >= 4096, "推理模型的输出预算不能太小");
  // opencode 系 provider（pi-ai 的 withOpenCodeSessionHeader）只在 sessionId 非空时补
  // x-opencode-session 头，缺头就是上游 400 MissingSessionID —— 用户报的 400 就是这个。
  assert.equal(typeof used.sessionId, "string", "sessionId 必须传给 llm.stream（缺头会 400）");
  assert.ok(used.sessionId.length > 0, "sessionId 不能是空串，空串等于没传");
  assert.deepEqual(followed.payload.value.model, { provider: "hdr", model: "hdr" }, "响应要回显实际用的模型");
  assert.equal(followed.payload.value.text, "改写后的正文");
  // 带 model → 用客户端选的那个，不能被会话回落盖掉
  const picked = await callWith("POST", JSON.stringify({ text: "hi", model: { provider: "p-only", model: "m-only" } }));
  assert.equal(picked.status, 200);
  assert.equal(used.provider + "/" + used.model, "p-only/m-only", "客户端选的模型必须优先于会话模型");
  assert.deepEqual(picked.payload.value.model, { provider: "p-only", model: "m-only" });
  // 风格 / 模板 → system prompt 跟着变；默认组合与旧版逐字一致
  const styled = await callWith("POST", JSON.stringify({ text: "hi", style: "review", template: true }));
  assert.equal(styled.status, 200);
  assert.match(String(used.system), /审查型/, "风格要进 system prompt");
  assert.match(String(used.system), /模板模式/, "模板模式要进 system prompt");
  assert.equal(styled.payload.value.style, "review", "响应要回显实际用的风格");
  assert.equal(styled.payload.value.template, true);
  const plainRun = await callWith("POST", JSON.stringify({ text: "hi" }));
  assert.equal(plainRun.status, 200);
  assert.equal(used.system, SYSTEM_PROMPT, "不传风格/模板时必须与旧版 system prompt 逐字一致");
  // 多轮「继续改」：previous+instruction 同时存在 → 换 iterate prompt，user 消息带两段，仍只调一次
  const iter = await callWith("POST", JSON.stringify({ text: "输入框草稿", previous: "旧版提示词", instruction: "更简洁" }));
  assert.equal(iter.status, 200, "带 previous+instruction 应成功");
  assert.match(String(used.system), /只改提示词本身/, "继续改要用 iterate prompt");
  assert.notEqual(used.system, SYSTEM_PROMPT, "继续改不能复用单轮 system prompt");
  const iterUser = String(used.messages?.[0]?.content?.[0]?.text ?? "");
  assert.match(iterUser, /旧版提示词/, "user 消息要带上一版结果");
  assert.match(iterUser, /更简洁/, "user 消息要带那句修改要求");
  assert.ok(!iterUser.includes("输入框草稿"), "继续改不读输入框草稿");
  const iterStyled = await callWith("POST", JSON.stringify({ text: "x", previous: "旧版", instruction: "更简洁", style: "review" }));
  assert.equal(iterStyled.status, 200);
  assert.match(String(used.system), /审查型/, "继续改也要吃风格");
  // instruction 空白 → 不是继续改，退回单轮（老行为逐字不变）
  const blankIns = await callWith("POST", JSON.stringify({ text: "hi", previous: "旧版", instruction: "   " }));
  assert.equal(blankIns.status, 200);
  assert.equal(used.system, SYSTEM_PROMPT, "instruction 是空白时按单轮改写走");
  // 只有 instruction、没有 previous → 400，不能拿空原稿去改
  const noPrev = await callWith("POST", JSON.stringify({ text: "hi", instruction: "更简洁" }));
  assert.equal(noPrev.status, 400);
  assert.equal(noPrev.payload.error.code, "empty-previous");
  // 超长（按码点）：instruction 2001、previous 8001
  const longIns = await callWith("POST", JSON.stringify({ text: "hi", previous: "旧版", instruction: "改".repeat(2001) }));
  assert.equal(longIns.status, 413);
  assert.equal(longIns.payload.error.code, "instruction-too-long");
  const longPrev = await callWith("POST", JSON.stringify({ text: "hi", previous: "改".repeat(8001), instruction: "更简洁" }));
  assert.equal(longPrev.status, 413);
  assert.equal(longPrev.payload.error.code, "previous-too-long");
  // 模型只吐空白 → 502（别把空面板交给用户）
  fakeLlm.stream = () => (async function* () { yield { type: "text-delta", text: "   " }; })();
  const blank = await callWith("POST", JSON.stringify({ text: "hi" }));
  assert.equal(blank.status, 502);
  assert.equal(blank.payload.error.code, "empty-response");
  // 适配器失败不抛异常，只折成终止块 {type:"finish", reason:{kind,failure}}：以前只认
  // text-delta，于是 429 / 超时 / 模型不存在全都被显示成同一句「model returned no text」。
  fakeLlm.stream = () => (async function* () {
    yield { type: "finish", reason: { kind: "error", failure: { code: "RATE_LIMITED", message: "upstream 429" } } };
  })();
  const failed = await callWith("POST", JSON.stringify({ text: "hi" }));
  assert.equal(failed.status, 502);
  assert.equal(failed.payload.error.code, "RATE_LIMITED", "要把 finish 块里的 failure.code 透给客户端");
  assert.match(failed.payload.error.message, /upstream 429/);
  // 推理模型把预算吃光 → finish{max-tokens}，正文为空，也要认出来
  fakeLlm.stream = () => (async function* () { yield { type: "finish", reason: { kind: "max-tokens" } }; })();
  const truncated = await callWith("POST", JSON.stringify({ text: "hi" }));
  assert.equal(truncated.status, 502);
  assert.equal(truncated.payload.error.code, "max-tokens");
  // 第一次空响应 → 自动重试一次（用户现在的土办法就是「再点一下」）
  let tries = 0;
  fakeLlm.stream = () => (async function* () {
    tries += 1;
    if (tries === 1) return;
    yield { type: "text-delta", text: "第二次成功" };
  })();
  const retried = await callWith("POST", JSON.stringify({ text: "hi" }));
  assert.equal(retried.status, 200, "第一次空响应要自动重试一次");
  assert.equal(retried.payload.value.text, "第二次成功");
  // 目录：这回 llm 可用，要真列出模型
  const cat = await callWith("GET", "");
  assert.equal(cat.payload.value.groups.length, 1, "零模型的 provider 不该出现在目录里");
  assert.equal(cat.payload.value.groups[0].id, "p-only");
  assert.deepEqual(cat.payload.value.routableProviders, ["p-only"]);
  assert.equal(cat.payload.value.default.provider, "session-model");
}


// --- 用量统计（宿主）：口径 / 累计 / 费用只从配置读 ---
{
  const reg = async (llm, config) => {
    let r;
    const { apply: ap } = await import("../lib/index.js");
    ap({ inject: (deps, fn) => fn({
      effect: (f) => { f(); },
      llm,
      // 没有它 resolveTarget 会返回 null → 503 no-route，根本走不到查询用量的那段
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") r = x; return () => {}; } },
    }) }, { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0, ...(config?.rules ?? {}) } });
    return r;
  };
  const call = (r, method, body) => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t2) { this.payload = JSON.parse(t2); resolve(this); } };
    const req = { method, url: "/prompt-optimizer/api", headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev2, fn) { this[ev2] = fn; }, destroy() {} };
    r.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(body)); req.end(); } }, 0);
  });
  const withUsage = (u, text) => (async function* () {
    yield { type: "usage", usage: u };
    if (text) yield { type: "text-delta", text };
  })();

  // 没配单价：只报 token
  const plain = await reg({ listProviders: () => [], listModels: async () => [],
    stream: () => withUsage({ inputTokens: 1_000_000, outputTokens: 0 }, "结果") });
  const p0 = (await call(plain, "GET", "")).payload.value.usage;
  assert.equal(p0.cost, null, "没配单价 → cost 必须是 null，不许编造价格");
  assert.equal(p0.priceSource, null, "没配单价 → priceSource 也是 null（没有来源就没有数字）");
  assert.equal(p0.scope, "persistent", "统计范围是「跨重启累计」");
  assert.equal(p0.storeName, "usage.json", "M3：只回账本文件名，不外露绝对路径");
  assert.ok(typeof p0.since === "number" && p0.since <= Date.now(), "since = 台账起点（模块加载时刻）");
  const r1 = await call(plain, "POST", JSON.stringify({ text: "hi" }));
  assert.equal(r1.status, 200);
  const p1 = r1.payload.value.usage;
  assert.equal(p1.input - p0.input, 1_000_000, "宿主 usage 块的输入 token 要入账");
  assert.equal(p1.output - p0.output, 0);
  assert.equal(p1.attempts - p0.attempts, 1, "一次尝试记一次");
  assert.equal(p1.requests - p0.requests, 1, "成功返回正文记一次 requests");
  assert.equal(p1.failed - p0.failed, 0);
  // L1：落盘改成异步之后，语义必须保持「响应发出时账已经写好」——响应到手立刻读文件核对。
  // 谁把它改成 fire-and-forget（或漏了 await），这一条会先红。
  assert.equal(JSON.parse(readFileSync(TMP, "utf8")).requests, p1.requests,
    "L1：响应发出时台账必须已落盘（异步写也要 await 完再回）");
  assert.equal(p1.total, p1.input + p1.output + p1.cacheRead + p1.cacheWrite, "合计 = 输入+输出+缓存读+缓存写");
  const g1 = (await call(plain, "GET", "")).payload.value.usage;
  assert.ok(g1.total >= p1.total, "GET 也回带同一本账（人工核对通道）");

  // 配了单价：单位「货币 / 百万 token」
  const priced = await reg({ listProviders: () => [], listModels: async () => [],
    stream: () => withUsage({ inputTokens: 1_000_000, outputTokens: 0 }, "结果") },
    { rules: { price: { input: 3, output: 15, currency: "CNY" } } });
  const before = (await call(priced, "GET", "")).payload.value.usage;
  assert.equal(before.price.currency, "CNY");
  assert.match(before.priceSource, /config\.rules\.price/, "单价来源要写明白，不留孤立数字");
  const priced200 = await call(priced, "POST", JSON.stringify({ text: "hi" }));
  const after = priced200.payload.value.usage;
  assert.ok(Math.abs(after.cost.total - before.cost.total - 3) < 1e-9, "每百万输入 token × 单价 3");
  assert.ok(Math.abs(after.cost.input - before.cost.input - 3) < 1e-9, "分项费用也要能算");
  assert.equal(after.cost.cacheRead - before.cost.cacheRead, 0, "没配的字段按 0 算，不炸 NaN");

  // 失败/空响应重试：两次尝试各记各的（第一次白花的也在账上）
  let n = 0;
  const flaky = await reg({ listProviders: () => [], listModels: async () => [],
    stream: () => {
      n += 1;
      return n === 1
        ? withUsage({ inputTokens: 100, outputTokens: 0 })
        : withUsage({ inputTokens: 10, outputTokens: 50 }, "第二次成功");
    } });
  const b2 = (await call(flaky, "GET", "")).payload.value.usage;
  const retried = await call(flaky, "POST", JSON.stringify({ text: "hi" }));
  assert.equal(retried.status, 200, "第二次尝试出正文就算成功");
  assert.equal(retried.payload.value.text, "第二次成功");
  const f2 = retried.payload.value.usage;
  assert.equal(f2.attempts - b2.attempts, 2, "两次尝试都记账（含第一次白花的那笔）");
  assert.equal(f2.input - b2.input, 110, "两次尝试的输入 token 都要累计");
  assert.equal(f2.output - b2.output, 50);
  assert.equal(f2.requests - b2.requests, 1, "成功仍只算一次");
}

// --- 用量台账：重启不清零（用户 2026-10：「改成一直统计」）---
{
  const saved = JSON.parse(readFileSync(TMP, "utf8"));
  assert.ok(saved.input > 0 && saved.since > 0, "每次改写收尾都要把账写盘");

  // 换一个全新的模块实例（query 让 ESM 缓存失效 ≈ DSH 重启），读同一个文件
  const boot = async (query, config, ctxExtra) => {
    let r;
    const { apply: ap } = await import("../lib/index.js" + query);
    // ctxExtra 要挂在外层 ctx 上：storeFileFor 读的是 apply(ctx, config) 的 ctx
    // （profileContext 服务比 slot/webServer 更靠外），不是 inject 回调里的 sctx。
    ap({
      inject: (deps, fn) => fn({
        effect: (f) => { f(); },
        llm: { listProviders: () => [], listModels: async () => [] },
        webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") r = x; return () => {}; } },
      }),
      ...ctxExtra,
    }, config);
    return r;
  };
  const call2 = (r, method) => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t2) { this.payload = JSON.parse(t2); resolve(this); } };
    const req = { method, url: "/prompt-optimizer/api", headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev2, fn) { this[ev2] = fn; }, destroy() {} };
    r.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from("")); req.end(); } }, 0);
  });

  const rebooted = await boot("?reboot=1", { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } });
  const back = (await call2(rebooted, "GET")).payload.value.usage;
  assert.equal(back.input, saved.input, "重启后接着盘上的账继续累计，不能清零");
  assert.equal(back.attempts, saved.attempts);
  assert.equal(back.since, saved.since, "台账起点沿用第一笔账的时刻，不是本次启动");
  assert.equal(back.scope, "persistent");

  // 没配 storeFile → 用宿主发布的 profileContext.dir（每个 profile 一本账）
  const byProfile = await boot("?reboot=2", {}, { get: (n) => (n === "profileContext" ? { dir: TMP_DIR } : undefined) });
  assert.equal((await call2(byProfile, "GET")).payload.value.usage.storeName,
    "prompt-optimizer-usage.json", "默认落在 profile 目录里（只回文件名）");

  // 文件被删/损坏 → 从零开始，不许抛
  rmSync(TMP, { force: true });
  const clean = await boot("?reboot=3", { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } });
  const zero = (await call2(clean, "GET")).payload.value.usage;
  assert.equal(zero.input, 0, "账本丢了就从零开始，不影响改写");
  assert.equal(zero.scope, "persistent");

  // L4：账本被手改/截断成离谱数值时，面板不能跟着变成噪声
  const badFile = join(TMP_DIR, "bad-usage.json");
  writeFileSync(badFile, JSON.stringify({ input: 1e308, output: -5, requests: 3, since: 1e308 }));
  const bad = await boot("?reboot=4", { rules: { storeFile: badFile, minIntervalMs: 0, catalogTtlMs: 0 } });
  const fixed = (await call2(bad, "GET")).payload.value.usage;
  assert.ok(Number.isFinite(fixed.input) && fixed.input <= 1e15, "L4：超大计数要夹上限，不能把 1e308 显示出来");
  assert.equal(fixed.output, 0, "L4：负数一律归零");
  assert.equal(fixed.requests, 3, "L4：合法的值仍要照原样读回来");
  assert.ok(fixed.since <= Date.now(), "L4：since 不能是未来的时间戳");
}
// --- H1：路由自己判来源（宿主鉴权墙管不到插件自注册的路由）---
{
  let route;
  const { apply: h1apply } = await import("../lib/index.js?h1");
  h1apply({
    inject: (deps, fn) => fn({
      effect: (f) => { f(); },
      llm: { listProviders: () => [], listModels: async () => [] },
      webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") route = x; return () => {}; } },
    }),
  }, { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } });

  const hit = (method, headers, body) => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    const req = { method, url: "/prompt-optimizer/api", headers, on(ev, fn) { this[ev] = fn; }, destroy() {} };
    route.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    if (body !== undefined) setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(body)); req.end(); } }, 0);
  });
  const SELF = { host: "127.0.0.1:19387" };
  const json = { "content-type": "application/json" };

  // 跨站 Origin → 403，且不许进到业务逻辑（这里故意连 body 都不发）
  const evil = await hit("POST", { ...SELF, origin: "https://evil.example", ...json });
  assert.equal(evil.status, 403, "跨站 Origin 必须被拒");
  assert.equal(evil.payload.error.code, "origin");
  assert.equal((await hit("GET", { ...SELF, origin: "https://evil.example" })).status, 403, "GET 一样要挡");
  assert.equal((await hit("GET", { ...SELF, origin: "null" })).status, 403, "Origin: null（file:// / 沙箱 iframe）算跨站");

  // no-cors 简单请求（text/plain）的最后一道闸：即使 Origin 被绕过，非 JSON 也不处理
  const noJson = await hit("POST", { ...SELF, "content-type": "text/plain;charset=UTF-8" }, JSON.stringify({ text: "hi" }));
  assert.equal(noJson.status, 415, "POST 只收 application/json");
  assert.equal(noJson.payload.error.code, "content-type");

  // 正常路径不许被误伤：同源 Origin、无 Origin、隧道 https 形态都要走到业务校验（空文本 → 400 empty）
  const sameOrigin = await hit("POST", { ...SELF, origin: "http://127.0.0.1:19387", ...json }, JSON.stringify({ text: " " }));
  assert.equal(sameOrigin.status, 400);
  assert.equal(sameOrigin.payload.error.code, "empty");
  const noOrigin = await hit("POST", { ...SELF, ...json }, JSON.stringify({ text: " " }));
  assert.equal(noOrigin.payload.error.code, "empty", "curl / 本机工具不带 Origin，要放行");
  const tunnel = await hit("POST", { host: "x.trycloudflare.com", origin: "https://x.trycloudflare.com", ...json }, JSON.stringify({ text: " " }));
  assert.equal(tunnel.payload.error.code, "empty", "经隧道以 https 访问（Origin 与 Host 同源）同样放行");
  assert.equal((await hit("GET", { ...SELF })).status, 200, "无 Origin 的 GET 照常回目录+台账");
}

// --- M1：并发/频率上限（这条路由本机任意进程都能直接打）---
{
  // 停在模型调用里，制造一个可控的并发窗口
  let route;
  const gates = [];
  let calls = 0;
  const { apply: m1a } = await import("../lib/index.js?m1a");
  m1a({
    inject: (deps, fn) => fn({
      effect: (f) => { f(); },
      llm: {
        listProviders: () => [], listModels: async () => [],
        stream: () => (async function* () {
          calls += 1;
          await new Promise((r) => gates.push(r));
          yield { type: "text-delta", text: "正文" };
        })(),
      },
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") route = x; return () => {}; } },
    }),
  }, { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } }); // 先关掉频率闸，单独验并发闸

  const post = () => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    const req = { method: "POST", url: "/prompt-optimizer/api",
      headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev, fn) { this[ev] = fn; }, destroy() {} };
    route.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(JSON.stringify({ text: "hi" }))); req.end(); } }, 0);
  });

  const first = post();
  const second = post();
  for (let i = 0; i < 100 && gates.length < 2; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(gates.length, 2, "前两条改写应该都已经占住并发额度");
  const third = await post();
  assert.equal(third.status, 429, "超额并发必须挡在模型调用之前");
  assert.equal(third.payload.error.code, "busy");
  assert.equal(calls, 2, "被拒的那条没资格调模型");
  gates.splice(0).forEach((r) => r());
  const [ra, rb] = await Promise.all([first, second]);
  assert.equal(ra.status, 200);
  assert.equal(rb.status, 200, "放行的那两条要能正常出结果");

  // 频率闸：默认 800ms 内第二次点击回 429（人手点不出来，脚本可以）
  let route2;
  const { apply: m1b } = await import("../lib/index.js?m1b");
  m1b({
    inject: (deps, fn) => fn({
      effect: (f) => { f(); },
      llm: { listProviders: () => [], listModels: async () => [],
        stream: () => (async function* () { yield { type: "text-delta", text: "正文" }; })() },
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") route2 = x; return () => {}; } },
    }),
  }, { rules: { storeFile: TMP } }); // 不传 minIntervalMs → 用默认 800
  const post2 = () => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    const req = { method: "POST", url: "/prompt-optimizer/api",
      headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev, fn) { this[ev] = fn; }, destroy() {} };
    route2.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(JSON.stringify({ text: "hi" }))); req.end(); } }, 0);
  });
  const a1 = await post2();
  assert.equal(a1.status, 200);
  const a2 = await post2();
  assert.equal(a2.status, 429, "800ms 内的第二次起手要被频率闸挡住");
  assert.equal(a2.payload.error.code, "busy");
  assert.equal((await post2()).status, 429, "连续第三次仍然是 429，不会因为第二次被拒就放行");
  // 429 不许进账本：被闸门挡下的请求根本没花额度
  const used = (await (async () => {
    const res = { status: 0, payload: undefined, writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve0(this); } };
    let resolve0;
    const p = new Promise((r) => { resolve0 = r; });
    route2.handler({ method: "GET", url: "/prompt-optimizer/api", headers: { host: "127.0.0.1:19387" }, on() {}, destroy() {} }, res);
    return p;
  })()).payload.value.usage;
  assert.equal(used.attempts, used.requests, "被 429 挡下的尝试不许记账（只有成功那次算）");
}

// --- M2：上游错误原文不许原样回显（可能带 provider URL、账号、整段上游 JSON）---
{
  const { redactMessage } = await import("../lib/optimize.js");
  assert.equal(redactMessage("plain failure"), "plain failure", "普通短句原样保留，别把可读性也抹掉");
  assert.equal(redactMessage("connect ECONNREFUSED https://api.internal.example/v1/chat?x=1"),
    "connect ECONNREFUSED <url>", "URL 抹成 <url>");
  assert.equal(redactMessage("401 from ly1257615064@gmail.com"), "401 from <email>", "邮箱抹成 <email>");
  assert.match(redactMessage("upstream said token=sk-abcdef1234567890"), /token=<redacted>/);
  assert.match(redactMessage('{"error":{"message":"invalid api_key=ABCDEF0123456789"}}'), /api_key=<redacted>/);
  const long = redactMessage("x".repeat(500));
  assert.equal(long.length, 201, "超长截断到 200 + 省略号");
  assert.ok(long.endsWith("…"));

  // 集成：宿主以前把上游原文整段透出去（谁读到 message 就拿到 URL/凭据）→ 现在必须是抹过的
  let route;
  const { apply: m2apply } = await import("../lib/index.js?m2");
  m2apply({
    inject: (deps, fn) => fn({
      effect: (f) => { f(); },
      llm: { listProviders: () => [], listModels: async () => [],
        stream: () => (async function* () {
          throw new Error("fetch failed https://api.secret.example/v1?token=sk-deadbeef123456 user@corp.example");
        })() },
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") route = x; return () => {}; } },
    }),
  }, { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } });
  const res = await new Promise((resolve) => {
    const r = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    const req = { method: "POST", url: "/prompt-optimizer/api",
      headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev, fn) { this[ev] = fn; }, destroy() {} };
    route.handler(req, r).catch((e) => resolve({ status: 500, payload: { error: { message: String(e) } } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(JSON.stringify({ text: "hi" }))); req.end(); } }, 0);
  });
  assert.equal(res.status, 502, "上游抛错要落到 502 分支");
  const msg = res.payload.error.message;
  assert.ok(!/https?:\/\//.test(msg), "不许把 provider URL 回给面板");
  assert.ok(!/sk-deadbeef/.test(msg), "凭据片段必须抹掉");
  assert.ok(!/@corp\.example/.test(msg), "邮箱必须抹掉");
  assert.match(msg, /<url>/);
}

// --- M3：目录 60s 缓存 + GET 不外泄账本绝对路径 ---
{
  let listCalls = 0;
  let route;
  const { apply: m3apply } = await import("../lib/index.js?m3");
  m3apply({
    inject: (deps, fn) => fn({
      effect: (f) => { f(); },
      llm: { listProviders: () => { listCalls += 1; return [{ id: "p", name: "P" }]; },
        listModels: async () => [{ id: "m", name: "M" }],
        stream: () => (async function* () { yield { type: "text-delta", text: "正文" }; })() },
      agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
      webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") route = x; return () => {}; } },
    }),
  }, { rules: { storeFile: TMP, minIntervalMs: 0 } }); // 不传 catalogTtlMs → 验默认 60s

  const get = () => new Promise((resolve) => {
    const res = { status: 0, payload: undefined, headers: null,
      writeHead(st, h) { this.status = st; this.headers = h; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    route.handler({ method: "GET", url: "/prompt-optimizer/api",
      headers: { host: "127.0.0.1:19387" }, on() {}, destroy() {} }, res);
  });

  const realNow = Date.now;
  let fakeNow = realNow();
  let first;
  try {
    Date.now = () => fakeNow;
    first = await get();
    assert.equal(first.status, 200);
    // L9：这个 GET 会回带台账（token/费用），不许被浏览器/中间代理缓存住
    assert.equal(first.headers["cache-control"], "no-store", "L9：GET 响应要 no-store");
    assert.equal(listCalls, 1, "第一次 GET 要真的问一次目录");
    assert.equal(first.payload.value.groups[0].models[0].id, "m");
    await Promise.all([get(), get()]);
    assert.equal(listCalls, 1, "60s 内（含并发）沿用缓存，不再扇出问宿主");
    fakeNow += 61_000;
    await get();
    assert.equal(listCalls, 2, "过了 TTL 才重新拉");
  } finally { Date.now = realNow; }

  const usage = first.payload.value.usage;
  assert.equal(usage.store, undefined, "响应里不许再带账本绝对路径");
  assert.equal(usage.storeName, "usage.json", "只给文件名");
  assert.ok(!/[\\/]/.test(usage.storeName) && usage.storeName.length > 0, "文件名不许含路径分隔符");
}

// --- L6：两侧的「不可见字符」字符类必须逐字一致 ---
// 「看起来是空白」在客户端（INVISIBLE_RE）和宿主（isBlankText）各有一份手抄常量：
// 一边补了新的零宽字符、另一边没跟，就会出现「按钮发了请求、宿主回 empty」这种半吊子行为。
// 直接把两份源码里的字符类抠出来比对，谁改漏谁红。
{
  const hostSrc = await readFile(new URL("../lib/optimize.js", import.meta.url), "utf8");
  const classesIn = (src) => [...new Set([...src.matchAll(/\[[^\]\n]*\\u200b[^\]\n]*\]/g)].map((m) => m[0]))];
  const hostClasses = classesIn(hostSrc);
  const clientClasses = classesIn(clientSrc);
  assert.ok(hostClasses.length > 0, "宿主侧要能找到零宽字符类");
  assert.ok(clientClasses.length > 0, "客户端侧要能找到零宽字符类");
  assert.deepEqual(clientClasses, hostClasses, "L6：两侧的不可见字符类必须一致");
}

// --- L7：卸载要取消在途请求 ---
{
  let seen = null;
  let land = null;
  sandbox.fetch = (url, init) => {
    // 只截 POST：点开面板会先 fire-and-forget 拉一次目录（GET），那个不参与本用例。
    if (init?.method === "POST") seen = init?.signal;
    return new Promise((_, reject) => { land = reject; });
  };
  const t = fresh(INPUT);
  const pending = btn(t).onClick(); // 故意不 await：让 POST 挂在 fetch 里
  await flush();
  assert.ok(seen, "L7：POST 必须带 AbortSignal（不带就无从取消）");
  assert.equal(seen.aborted, false, "没卸载就不该提前取消");
  for (const e of ui.effects) if (e && typeof e.cleanup === "function") e.cleanup(); // 模拟卸载
  assert.equal(seen.aborted, true, "L7：组件卸载要掐掉在途请求");
  land?.(new Error("aborted")); // 让挂着的 promise 落地，别留悬空 rejection
  await pending.catch(() => {});
  sandbox.fetch = fakeFetch;
}

// --- 插件详情页的「模型」设置：默认跟随会话模型，可指定其他模型（全局）---
{
  const page = await mountClient();
  // summary 视图只回一段文字（宿主不会为摘要拉数据），默认就是用户要的「跟随会话模型」
  const summary = page.settings.Comp({ view: "summary" });
  assert.equal(typeof summary, "string", "summary 视图必须回一段文字");
  assert.match(summary, /跟随会话模型/, "默认值必须是「跟随会话模型」");

  // page 视图：真实表单（假 React 会真跑 useEffect）。hook 槽位只在第一次挂载时清空，
  // 之后的重渲染沿用 —— 与真 React 一致，useEffect([]) 不会每次重渲染都重跑。
  const renderCard = () => {
    const el = page.settings.Comp({ view: "page" });
    assert.ok(el && typeof el.type === "function", "page 视图要回表单组件");
    ui.cur = 0; ui.refCur = 0; ui.effectCur = 0; ui.pending = [];
    inRender = true;
    let tree2;
    try { tree2 = el.type(); } finally { inRender = false; }
    commitEffects();
    return tree2;
  };
  const cardSel = (tree) => deepFind(tree, (k) => k && k.type === "select");
  settingsModel = null;
  calls.length = 0;
  ui.s.length = 0; ui.refs.length = 0; ui.effects.length = 0;
  let card = renderCard();
  await flush(); await flush();
  card = renderCard();
  assert.ok(cardSel(card), "设置卡片里要有模型下拉框");
  assert.equal(cardSel(card).props.value, "", "默认选中「跟随会话模型」");
  assert.equal(cardSel(card).kids[0].kids[0], "跟随会话模型", "第一项必须是跟随会话模型");
  assert.ok(cardSel(card).kids.length >= 3, "目录里的模型都要能选");

  // 选一个模型 → 立刻保存（这张表单没有暂存态，所以离开页面不会丢掉未保存的改动）
  cardSel(card).props.onChange({ target: { value: "deepseek-official/deepseek-reasoner" } });
  await flush(); await flush();
  const saved = calls.filter((c) => c.method === "POST" && c.url.endsWith(SETTINGS_PATH));
  assert.equal(saved.length, 1, "选中即保存（POST 到设置路由）");
  assert.deepEqual(saved[0].body, { model: { provider: "deepseek-official", model: "deepseek-reasoner" } });
  assert.deepEqual(settingsModel, { provider: "deepseek-official", model: "deepseek-reasoner" }, "宿主那边真的存下了");
  assert.match(page.settings.Comp({ view: "summary" }), /deepseek-reasoner/, "摘要跟着当前设置走");

  // 重新进详情页：从宿主读回上次存的设置
  ui.s.length = 0; ui.refs.length = 0; ui.effects.length = 0;
  card = renderCard();
  await flush(); await flush();
  card = renderCard();
  assert.equal(cardSel(card).props.value, "deepseek-official/deepseek-reasoner", "再次打开时要显示已保存的设置");

  // 保存失败要看得见（不许静默）
  const goodFetch = sandbox.fetch;
  sandbox.fetch = async (url, init) => {
    if (String(url).endsWith(SETTINGS_PATH) && (init?.method ?? "GET") === "POST") {
      return { status: 500, json: async () => ({ ok: false, error: { message: "写不进去" } }) };
    }
    return goodFetch(url, init);
  };
  cardSel(renderCard()).props.onChange({ target: { value: "" } });
  await flush(); await flush();
  card = renderCard();
  const errEl = deepFind(card, (k) => k && k.props && k.props.className === "po-settings-err");
  assert.ok(errEl, "保存失败要在卡片上写出来");
  assert.match(String(errEl.kids[0]), /保存失败/);
  sandbox.fetch = goodFetch;
  settingsModel = null;
}

// --- 聊天页设置优先：全局设置只当「本页还没选过」的初始值，且页内保持一致 ---
{
  for (const k of sharedStorage.keys()) sharedStorage.removeItem(k);
  settingsModel = { provider: "deepseek-official", model: "deepseek-reasoner" };
  const page = await mountClient(); // 新页面：目录缓存清空
  let t = fresh(INPUT, page);
  await btn(t).onClick();
  await flush(); await flush(); await flush();
  t = render(INPUT, page);
  assert.equal(deepFind(panel(t), (k) => k && k.type === "select").props.value, "deepseek-official/deepseek-reasoner",
    "本页没选过 → 下拉框落到全局设置");
  const posts = () => calls.filter((c) => c.method === "POST" && !c.url.endsWith(SETTINGS_PATH));
  assert.deepEqual(posts()[0].body.model, { provider: "deepseek-official", model: "deepseek-reasoner" },
    "第一次请求就要按全局设置走（不能先跟随会话再改口）");
  assert.equal("follow" in posts()[0].body, false, "指定了模型就不该再带 follow");

  // 本页改成「跟随会话模型」→ 记住，且请求显式 follow（全局设置不许抢走）
  deepFind(panel(render(INPUT, page)), (k) => k && k.type === "select").props.onChange({ target: { value: "" } });
  await actBtn(render(INPUT, page), "重新生成").props.onClick();
  await flush();
  assert.equal(posts().at(-1).body.follow, true, "本页选了跟随 → follow:true，全局设置不再参与");
  assert.equal("model" in posts().at(-1).body, false);
  assert.equal(sharedStorage.getItem("po.model.default"), "follow", "本页的选择要按会话记在本页里");

  // 换页面（同一个标签页 = 同一份 sessionStorage）：本页的选择还在，全局设置不许盖回去
  const page2 = await mountClient();
  const t2 = fresh(INPUT, page2);
  await btn(t2).onClick();
  await flush(); await flush(); await flush();
  const tree2 = render(INPUT, page2);
  const sel2 = deepFind(panel(tree2), (k) => k && k.type === "select");
  assert.equal(sel2.props.value, "", "刷新/重开后仍是本页选的「跟随会话模型」");
  assert.equal(posts().at(-1).body.follow, true, "仍然显式跟随，不被全局设置盖掉");

  // 指定模型的页选择同样记在本页
  sel2.props.onChange({ target: { value: "deepseek-official/deepseek-chat" } });
  assert.equal(sharedStorage.getItem("po.model.default"), "deepseek-official/deepseek-chat");
  settingsModel = null;
  for (const k of sharedStorage.keys()) sharedStorage.removeItem(k);
}

// --- 真实目录形状：model id 自带斜杠（opencode/xxx）、全局设置存的就是这种 id ---
// 用户真机报「只有跟随会话模型」时，先排除「斜杠把 provider/model 切开」这类塌陷。
{
  for (const k of sharedStorage.keys()) sharedStorage.removeItem(k);
  const savedGroups = CATALOG.value.groups;
  CATALOG.value.groups = [
    { id: "deepseek-account", name: "DeepSeek Account", models: [
      { id: "deepseek-flash", name: "DeepSeek-V4.1-Flash" },
      { id: "deepseek-v4-pro", name: "DeepSeek-V4-Pro" },
    ] },
    { id: "opencode-bridge", name: "OpenCode 免费模型", models: [
      { id: "opencode/beam-free", name: "Beam Free" },
      { id: "opencode/glm-5.3-flash-free", name: "GLM-5.3-Flash Free" },
      { id: "opencode/nemotron-3-ultra-free", name: "Nemotron 3 Ultra Free" },
    ] },
  ];
  settingsModel = { provider: "opencode-bridge", model: "opencode/glm-5.3-flash-free" };
  const page = await mountClient();
  const t0 = fresh(INPUT, page);
  await btn(t0).onClick();
  await flush(); await flush(); await flush();
  const sel = deepFind(panel(render(INPUT, page)), (k) => k && k.type === "select");
  const opts = sel.kids.filter((k) => k && k.type === "option");
  assert.equal(opts.length, 6, "跟随 + 5 个模型都要在（id 含斜杠也不能塌成一项）");
  assert.equal(sel.props.value, "opencode-bridge/opencode/glm-5.3-flash-free", "含斜杠的 model id 也要对得上选中项");
  const post = calls.filter((c) => c.method === "POST" && !c.url.endsWith(SETTINGS_PATH)).at(-1);
  assert.deepEqual(post.body.model, { provider: "opencode-bridge", model: "opencode/glm-5.3-flash-free" },
    "斜杠 id 传给宿主时必须原样拆成 provider + model");
  sel.props.onChange({ target: { value: "opencode-bridge/opencode/nemotron-3-ultra-free" } });
  assert.equal(sharedStorage.getItem("po.model.default"), "opencode-bridge/opencode/nemotron-3-ultra-free");
  CATALOG.value.groups = savedGroups;
  settingsModel = null;
  for (const k of sharedStorage.keys()) sharedStorage.removeItem(k);
}

// --- 模型被删（用户 2026-10-31 报：删了模型就报错，点「跟随会话模型」也不行）---
// 目录里已经没有的模型不能再发：select 的 value 匹配不到 option 时界面看着停在
// 「跟随会话模型」，点它不触发 change，死模型就一直发出去。两处来源都要退回跟随。
{
  for (const k of sharedStorage.keys()) sharedStorage.removeItem(k);
  const savedGroups = CATALOG.value.groups;
  CATALOG.value.groups = [
    { id: "deepseek-official", name: "DeepSeek", models: [{ id: "deepseek-chat", name: "DeepSeek Chat" }] },
  ];
  const lastPost = () => calls.filter((c) => c.method === "POST" && !c.url.endsWith(SETTINGS_PATH)).at(-1);

  // ① 全局设置里存的是已删模型
  settingsModel = { provider: "deepseek-official", model: "deepseek-reasoner" };
  const page = await mountClient();
  await btn(fresh(INPUT, page)).onClick();
  await flush(); await flush(); await flush();
  const sel = deepFind(panel(render(INPUT, page)), (k) => k && k.type === "select");
  assert.equal(sel.props.value, "", "已删模型要退回「跟随会话模型」，下拉框才有选中项");
  assert.equal(lastPost().body.follow, true, "死模型不许发出去，改发 follow:true");
  assert.equal("model" in lastPost().body, false);
  assert.equal(
    deepFind(panel(render(INPUT, page)), (k) => k && k.props && k.props.className === "po-vars" && String(k.kids[0]).includes("不可用")),
    undefined, "静默退回，不额外加提示行",
  );

  // ② 本页记住的是已删模型：同样退回，并把那个死选择从本页清掉
  sharedStorage.setItem("po.model.default", "deepseek-official/deepseek-reasoner");
  const page2 = await mountClient();
  await btn(fresh(INPUT, page2)).onClick();
  await flush(); await flush(); await flush();
  assert.equal(lastPost().body.follow, true, "本页记住的死模型也不许发");
  assert.equal(sharedStorage.getItem("po.model.default"), "follow", "死选择要清掉，否则下次打开又踩一遍");


  CATALOG.value.groups = savedGroups;
  settingsModel = null;
  for (const k of sharedStorage.keys()) sharedStorage.removeItem(k);
}

// --- 全局模型设置（宿主）：读写 + 优先级「聊天页 > 全局 > 会话」---
{
  const settingsFile = join(TMP_DIR, "pref-model.json");
  const prefUsage = join(TMP_DIR, "pref-usage.json");
  rmSync(settingsFile, { force: true });
  rmSync(prefUsage, { force: true });
  const boot = async (query, extra) => {
    let api, settings;
    let used = null;
    const { apply: ap } = await import("../lib/index.js" + query);
    ap({
      inject: (deps, fn) => fn({
        effect: (f) => { f(); },
        llm: {
          listProviders: () => [{ id: "p-only", name: "Only" }],
          listModels: async () => [{ id: "m-only", name: "Only Model" }],
          stream: (opts) => {
            used = { provider: opts.provider, model: opts.model };
            return (async function* () { yield { type: "text-delta", text: "正文" }; })();
          },
        },
        agentDefaultModel: { currentSelection: () => ({ provider: "sess", model: "sess" }) },
        agents: {},
        sessions: {},
        webServer: { register: (r) => {
          if (r.path === "/prompt-optimizer/settings") settings = r;
          else if (r.path === "/prompt-optimizer/api") api = r;
          return () => {};
        } },
      }),
    }, { rules: { storeFile: prefUsage, modelFile: settingsFile, minIntervalMs: 0, catalogTtlMs: 0, ...extra } });
    return { api, settings, used: () => used };
  };
  const hit = (route, method, body) => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    const req = { method, url: route.path, headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev, fn) { this[ev] = fn; }, destroy() {} };
    route.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: { message: String(e) } } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(body)); req.end(); } }, 0);
  });

  const s1 = await boot("?pref=1", {});
  assert.ok(s1.settings, "设置路由必须注册");
  assert.equal(s1.settings.path, "/prompt-optimizer/settings");
  assert.equal((await hit(s1.settings, "GET", "")).payload.value.model, null, "默认 = 跟随会话模型");
  const saved = await hit(s1.settings, "POST", JSON.stringify({ model: { provider: "p-only", model: "m-only" } }));
  assert.equal(saved.status, 200);
  assert.deepEqual(saved.payload.value.model, { provider: "p-only", model: "m-only" });
  assert.deepEqual(JSON.parse(readFileSync(settingsFile, "utf8")), { model: { provider: "p-only", model: "m-only" } },
    "设置要落盘（与台账同一套目录规则）");
  assert.deepEqual((await hit(s1.api, "GET", "")).payload.value.model, { provider: "p-only", model: "m-only" },
    "目录 GET 也回带全局设置，面板据此决定初始值");

  const fallback = await hit(s1.api, "POST", JSON.stringify({ text: "hi" }));
  assert.equal(fallback.status, 200);
  assert.equal(s1.used().provider + "/" + s1.used().model, "p-only/m-only", "两者都没带（老客户端）→ 全局设置兜底");
  const follow = await hit(s1.api, "POST", JSON.stringify({ text: "hi", follow: true }));
  assert.equal(follow.status, 200);
  assert.equal(s1.used().provider + "/" + s1.used().model, "sess/sess", "follow:true 不许被全局设置盖掉");
  const picked = await hit(s1.api, "POST", JSON.stringify({ text: "hi", model: { provider: "x", model: "y" } }));
  assert.equal(picked.status, 200);
  assert.equal(s1.used().provider + "/" + s1.used().model, "x/y", "聊天页选的模型优先级最高");

  const s2 = await boot("?pref=2", {});
  assert.deepEqual((await hit(s2.settings, "GET", "")).payload.value.model, { provider: "p-only", model: "m-only" },
    "重启（新模块实例）后设置还在");
  const cleared = await hit(s2.settings, "POST", JSON.stringify({ model: null }));
  assert.equal(cleared.payload.value.model, null, "清回「跟随会话模型」");
  assert.equal((await hit(s2.settings, "POST", JSON.stringify({ model: "乱七八糟" }))).payload.value.model, null,
    "残缺/非法形状一律当跟随，不许把整串当模型存下来");

  // 清除累计统计（设置页的「清除统计」）：token 与成功/尝试/失败全部归零，并且落盘
  const beforeClear = (await hit(s2.settings, "GET", "")).payload.value.usage;
  assert.ok(beforeClear.requests > 0, "清除前应该已经有账（前面几条改写）");
  const clearedUsage = await hit(s2.settings, "POST", JSON.stringify({ clear: "usage" }));
  assert.equal(clearedUsage.status, 200);
  assert.equal(clearedUsage.payload.value.cleared, true);
  const afterClear = clearedUsage.payload.value.usage;
  assert.equal(afterClear.input, 0, "清除后输入归零");
  assert.equal(afterClear.output, 0);
  assert.equal(afterClear.requests, 0);
  assert.equal(afterClear.attempts, 0);
  assert.equal(afterClear.failed, 0);
  assert.ok(afterClear.since >= beforeClear.since, "起算时间重置到清除那一刻");
  assert.equal(JSON.parse(readFileSync(prefUsage, "utf8")).input, 0, "清除要落盘（重启后不该复活）");

  const s3 = await boot("?pref=3", { modelFile: TMP_DIR });
  const broken = await hit(s3.settings, "POST", JSON.stringify({ model: { provider: "p", model: "m" } }));
  assert.equal(broken.status, 500, "写不进去要如实报错，不许假装存上了");
  assert.equal(broken.payload.error.code, "save-failed");

  const evil = await new Promise((resolve) => {
    const r = { status: 0, payload: undefined, writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    s1.settings.handler({ method: "GET", url: "/prompt-optimizer/settings",
      headers: { host: "127.0.0.1:19387", origin: "https://evil.example" }, on() {}, destroy() {} }, r);
  });
  assert.equal(evil.status, 403, "跨站 Origin 一样要挡住设置路由");
}

// --- #3：客户端中途走了（关面板/切会话 → fetch abort）要真的停手，别再烧 60s ---
{
  let r;
  const { apply: ap } = await import("../lib/index.js");
  let attempts = 0, sawSignal = null;
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    stream: (opts) => (async function* () {
      attempts += 1;
      sawSignal = opts.signal;
      // 留一点时间让 res 的 close 先到（真机是浏览器 abort 后 socket 立刻关）
      await new Promise((res2) => setTimeout(res2, 5));
      if (opts.signal?.aborted) { yield { type: "finish", reason: { kind: "aborted" } }; return; }
      yield { type: "text-delta", text: "不该走到这里" };
    })(),
  };
  ap({ inject: (deps, fn) => fn({
    effect: (f) => { f(); },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") r = x; return () => {}; } },
  }) }, { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } });

  const listeners = {};
  const res = { status: 0, payload: undefined, destroyed: false, writableEnded: false,
    on(ev, fn) { (listeners[ev] ??= []).push(fn); },
    off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
    writeHead(st) { this.status = st; },
    end(t) { this.payload = JSON.parse(t); this.writableEnded = true; },
  };
  const req = { method: "POST", url: "/prompt-optimizer/api",
    headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
    on(ev, fn) { this[ev] = fn; }, destroy() {} };
  const done = r.handler(req, res);
  setTimeout(() => {
    req.data(Buffer.from(JSON.stringify({ text: "hi" })));
    req.end();
    // 请求已经在跑了：模拟客户端 abort（浏览器关面板/切会话 → fetch 取消 → socket 关）
    setTimeout(() => {
      res.destroyed = true;
      for (const fn of listeners.close ?? []) fn();
    }, 0);
  }, 0);
  await done;
  assert.equal(attempts, 1, "客户端走了就别再重试第二次（纯烧额度）");
  assert.ok(sawSignal, "AbortSignal 要传给 llm.stream，否则取消不了");
  assert.equal(sawSignal.aborted, true, "res close 必须 abort 当前这一次尝试");
  assert.equal(res.payload, undefined, "socket 已销毁就不许再往上写（write-after-end 会抛）");
}

// --- #7：finish 不是 stop 却有正文 → 标 incomplete，别把半截当完整 ---
{
  let r;
  const { apply: ap } = await import("../lib/index.js");
  let mode = "max-tokens";
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    stream: () => (async function* () {
      yield { type: "text-delta", text: "半截提示词" };
      yield { type: "finish", reason: { kind: mode } };
    })(),
  };
  ap({ inject: (deps, fn) => fn({
    effect: (f) => { f(); },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    webServer: { register: (x) => { if (x.path === "/prompt-optimizer/api") r = x; return () => {}; } },
  }) }, { rules: { storeFile: TMP, minIntervalMs: 0, catalogTtlMs: 0 } });
  const hit = (body) => new Promise((resolve) => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; },
      end(t) { this.payload = JSON.parse(t); resolve(this); } };
    const req = { method: "POST", url: "/prompt-optimizer/api",
      headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      on(ev, fn) { this[ev] = fn; }, destroy() {} };
    r.handler(req, res).catch((e) => resolve({ status: 500, payload: { error: String(e) } }));
    setTimeout(() => { if (typeof req.data === "function") { req.data(Buffer.from(body)); req.end(); } }, 0);
  });
  const cut = await hit(JSON.stringify({ text: "hi" }));
  assert.equal(cut.status, 200, "有正文还是要交给用户（可编辑）");
  assert.equal(cut.payload.value.incomplete, true, "max-tokens 截断必须标出来");
  assert.equal(cut.payload.value.finish, "max-tokens");
  mode = "stop";
  const good = await hit(JSON.stringify({ text: "hi" }));
  assert.equal(good.status, 200);
  assert.equal(good.payload.value.incomplete, false, "正常 stop 不该标不完整");
  // #38：只有 stop 算完整。本插件不挂工具，tool-calls 说明模型想调工具、正文多半只是前缀，
  // 不能当完整结果交出去（客户端文案写「可能不完整」，不写「被截断」）。
  mode = "tool-calls";
  const toolish = await hit(JSON.stringify({ text: "hi" }));
  assert.equal(toolish.status, 200);
  assert.equal(toolish.payload.value.incomplete, true, "tool-calls 也要标不完整");
  assert.equal(toolish.payload.value.finish, "tool-calls");
}

// --- #32：客户端在发请求体途中断开，readJson 必须立刻落地（不许等 70s 自愈） ---
{
  let api, settings;
  const { apply: ap } = await import("../lib/index.js");
  ap({ inject: (deps, fn) => fn({
    effect: (f) => { f(); },
    agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    webServer: { register: (x) => {
      if (x.path === "/prompt-optimizer/api") api = x;
      if (x.path === "/prompt-optimizer/settings") settings = x;
      return () => {};
    } },
  }) }, { rules: { storeFile: TMP, modelFile: join(TMP_DIR, "req-close-model.json"), minIntervalMs: 0, catalogTtlMs: 0 } });

  const mkRes = () => ({ status: 0, payload: undefined,
    writeHead(st) { this.status = st; },
    end(t) { this.payload = JSON.parse(t); this.writableEnded = true; } });
  const mkReq = (body) => {
    const req = { method: "POST", url: "/prompt-optimizer/api",
      headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
      handlers: {},
      on(ev, fn) { req.handlers[ev] = fn; }, destroy() {} };
    return req;
  };

  // a) 正常请求：end 之后迟到的 close 不能把已经写好的响应改掉
  {
    const res = mkRes();
    const req = mkReq();
    const p = api.handler(req, res);
    await flush();
    req.handlers.data(Buffer.from(JSON.stringify({ text: "hi" })));
    req.handlers.end();
    await p;
    assert.equal(res.status, 503, "没有 llm 时照样走到 no-llm");
    req.handlers.close?.(); // Node 收完请求体后 close 也会来
    assert.equal(res.status, 503, "迟到�� close 不许改写已完成的响应");
    assert.equal(res.payload.error.code, "no-llm");
  }
  // b) 传体途中断开：只来 close，没有 end/error
  {
    const res = mkRes();
    const req = mkReq();
    const p = api.handler(req, res);
    await flush();
    req.handlers.close?.(); // 客户端走了
    const settled = await Promise.race([
      p.then(() => "settled"),
      new Promise((ok) => setTimeout(() => ok("hang"), 300)),
    ]);
    assert.equal(settled, "settled", "中途断开必须立刻落地，不能挂到 70s 自愈");
    assert.equal(res.status, 400, "按坏请求收尾（body 没读完）");
    assert.equal(res.payload.error.code, "bad-json");
  }
  // c) 断开之后额度要立刻放开：紧接着的请求不该 429
  {
    const res = mkRes();
    const req = mkReq();
    const p = api.handler(req, res);
    await flush();
    req.handlers.close?.();
    await p;
    const res2 = mkRes();
    const req2 = mkReq();
    const p2 = api.handler(req2, res2);
    await flush();
    req2.handlers.data(Buffer.from(JSON.stringify({ text: "hi" })));
    req2.handlers.end();
    await p2;
    assert.equal(res2.status, 503, "取消后 inflight 必须已经释放（否则这里会是 429）");
  }
}

// --- #37：用户自己取消的请求不许记成 failed ---
{
  let api, settings;
  const { apply: ap } = await import("../lib/index.js");
  const llm = {
    listProviders: () => [],
    listModels: async () => [],
    stream: (opts) => (async function* () {
      await new Promise((r) => setTimeout(r, 5));
      if (opts.signal?.aborted) { yield { type: "finish", reason: { kind: "aborted" } }; return; }
      yield { type: "text-delta", text: "x" };
    })(),
  };
  ap({ inject: (deps, fn) => fn({
    effect: (f) => { f(); },
    llm,
    agentDefaultModel: { currentSelection: () => ({ provider: "p", model: "m" }) },
    webServer: { register: (x) => {
      if (x.path === "/prompt-optimizer/api") api = x;
      if (x.path === "/prompt-optimizer/settings") settings = x;
      return () => {};
    } },
  }) }, { rules: { storeFile: TMP, modelFile: join(TMP_DIR, "cancelled-model.json"), minIntervalMs: 0, catalogTtlMs: 0 } });

  const usage = async () => {
    const res = { status: 0, payload: undefined,
      writeHead(st) { this.status = st; }, end(t) { this.payload = JSON.parse(t); } };
    await settings.handler({ method: "GET", url: "/prompt-optimizer/settings",
      headers: { host: "127.0.0.1:19387" }, on() {}, destroy() {} }, res);
    return res.payload.value.usage;
  };
  const before = await usage();
  const listeners = {};
  const res = { status: 0, payload: undefined, destroyed: false, writableEnded: false,
    on(ev, fn) { (listeners[ev] ??= []).push(fn); },
    off(ev, fn) { listeners[ev] = (listeners[ev] || []).filter((f) => f !== fn); },
    writeHead(st) { this.status = st; },
    end(t) { this.payload = JSON.parse(t); this.writableEnded = true; },
  };
  const req = { method: "POST", url: "/prompt-optimizer/api",
    headers: { host: "127.0.0.1:19387", "content-type": "application/json" },
    on(ev, fn) { req[ev] = fn; }, destroy() {} };
  const done = api.handler(req, res);
  setTimeout(() => {
    req.data(Buffer.from(JSON.stringify({ text: "hi" })));
    req.end();
    setTimeout(() => {
      res.destroyed = true;
      for (const fn of listeners.close ?? []) fn(); // 客户端关面板 → fetch abort
    }, 0);
  }, 0);
  await done;
  const after = await usage();
  assert.equal(after.failed - before.failed, 0, "用户自己取消的请求不算失败");
  assert.equal(after.attempts - before.attempts, 1, "那次真实调用仍要算一次尝试（额度是真花了的）");
}

console.log("ok - prompt-optimizer self-test passed");
