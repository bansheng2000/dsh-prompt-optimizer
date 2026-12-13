# dsh-prompt-optimizer

在 DSH 聊天输入框右侧加一个按钮，把口语化需求一键改写成结构化提示词。点一下，**面板在图标上方弹出来**：生成的提示词直接可见、可改、可重新生成，确认满意再写回输入框。

## 效果

输入框右侧多一个图标按钮（`conversation.input.right` slot，order 50）。图标是名侦探柯南主题横幅（源图 2500×1677，3:2），缩到 40px 高 → 以 data URI 内联进 `lib/client.js`（client bundle 没有静态文件服务）。CSS 只锁高度、宽度自适应，换源图也不会被压变形。

- 点它 → 读当前草稿 → POST 宿主路由改写 → **面板弹出**，文本框里就是改写结果。
- 面板右上角下拉框选模型，首项「跟随会话模型」即默认（跟随会话当前 provider/model）。**聊天页里的选择优先于插件详情页的全局设置，并在该页内保持不变**（见下文「模型设置」）。
- 面板第二行可以选**风格**（标准 / 审查型 / 精简 / 角色设定）和勾选**可复用模板**：勾上后改写结果会把具体值换成 `{{变量}}`，面板下方列出这条模板里的全部变量。
- 文本框随便改；「重新生成」按**当下草稿**再跑一遍（不是拿面板里的旧文本）。
- 「用这条」把文本框内容写回输入框，然后收起面板。
- 空草稿：面板照弹（让人看见为什么没结果），不发请求，红字说明原因。
- 拿不到输入框接口（`inputActions` 缺失）：提示手动复制，面板**不关**——关了就什么都看不到。
- 拉不到模型目录不影响改写，下拉框退回只有「跟随会话模型」。

## 安装

从 GitHub 装（换一台电脑也是这样）：

```bash
# 1) 在 DSH profile 目录（~/.dsh/profiles/<name>）里加依赖
pnpm add github:bansheng2000/dsh-prompt-optimizer
# 2) 把 "dsh-prompt-optimizer" 加进该 profile package.json 的 dsh.profile.bundles 数组
# 3) 重启 DSH
```

宿主条目 `prompt-optimizer` 由包内 `cordis.patch.yml`（`- insert:` 形态）自动注册，不需要手写宿主配置。装完输入框右侧就有图标按钮。

兼容范围写在本包 `peerDependencies` 的 `@deepseek-ai/dsh-*` 区间（`^0.1.7-rc.1 || ^0.2.0-rc.1`），已在 DSH **0.2.0-rc.2** 与 **0.2.1-rc.2** 实测：宿主路由在线、客户端面板可用、台账跨更新累计不清零。

本地开发：profile 的 `node_modules` 是**真实拷贝不是 symlink**，改完仓库里的 `lib/*.js` 必须重新跑 `pnpm install` 或手工 `Copy-Item` 到 profile 才生效。改宿主侧 `lib/index.js` 还要重启 DSH（客户端 bundle 刷新页面即可）。

## 配置

`cordis.patch.yml` 里 `config.rules`，两个可选键：

| 键 | 默认 | 说明 |
| --- | --- | --- |
| `maxInputChars` | 8000 | 草稿超过该长度直接 413，不调 LLM |
| `timeoutMs` | 60000 | 单次改写超时 |
| `maxTokens` | 4096 | 单次输出预算（推理模型会先把预算花在 reasoning 上，别往下调） |
| `price` | 不设 | 单价，用来算费用；格式见下文「用量统计」。**不设就只显示 token** |
| `modelFile` | 不设 | 全局模型设置文件；不设即 `<profile>/prompt-optimizer-model.json` |

## 模型设置

两级，优先级从高到低：

1. **聊天页里的选择**（面板右上角下拉框）——本页内一律以它为准；刷新/重开面板都记得（按会话记在 `sessionStorage`）。
2. **插件详情页的「模型」设置**（全局）——只决定「本页还没选过」时用哪个模型，默认「跟随会话模型」。
3. 会话当前模型——上面两处都是「跟随会话模型」时才用它。

- 详情页设置：插件页 → 本插件那一行的 **配置** → 「改写用模型」，**选中即保存**，落盘 `<profile>/prompt-optimizer-model.json`（`rules.modelFile` 可换位置），重启 DSH 不丢。
- 默认值是「跟随会话模型」——什么都不配时，行为与以前完全一致。
- 三态协议（`POST /prompt-optimizer/api`）：带 `model: {provider, model}` = 用这个；带 `follow: true` = 一定跟随会话（**不许**被全局设置兜底，这是「页内为准」的保证）；两者都没有（老客户端 / curl）= 全局设置兜底，再回落会话模型。

## 用量统计

分成两块，各管一件事：

**聊天页面板**只显示**这一次改写**的输入/输出：

```
本次 token：输入 1.2K · 输出 567
```

数字超过 1000 就缩成 `K`/`M`/`B`（`1234` → `1.2K`、`2001` → `2K`），**精确值在悬停提示里**。

**插件详情页**（插件 → dsh-prompt-optimizer → 配置）显示**累计**统计，并带一个「清除统计」按钮：

```
累计 token：输入 12.3K · 输出 567 · 合计 2.1M（缓存读 200 / 写 0） · 约 0.0123 CNY
成功 1 / 尝试 2 · 失败 0 · 自 2026-10-27 18:00:00 起算
```

清除只清台账（token 与成功/尝试/失败全部归零、起算时间重置），不动模型设置；下一次改写重新开始累计。

**口径**（宿主 `TokenUsage` 的定义，asar 实测：`usage.totalTokens = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens`）：

- `输入` = 非缓存输入 token（`inputTokens`）、`输出` = 输出 token（`outputTokens`），缓存读/写单独标出，`合计` = 四项之和。
- 输入/输出**分开写**是刻意的：两者单价常差一个数量级，合并成一个「token 数」就看不出钱花在哪。
- `成功 N / 尝试 M`：M > N 说明有白花的调用（空响应自动重试那一次也算一次尝试）。
- **空草稿不算尝试**：空、纯空白、以及「看不见的空白」（零宽字符 `\u200b`/`\u200c`/`\u200d`/`\u2060`/`\u200e`/`\u200f`）在客户端就被拦下，连请求都不发；宿主 `checkRequest` 也不认（直接 `400 empty`）。

**范围与生命周期**：只统计**本插件自己发起的改写请求**（不含你平时的聊天），**跨重启累计**——每次改写收尾把台账写盘，下次启动读回，`since` 始终是第一笔账的时刻。
> 第一次启用带落盘的版本时，`since` 就等于那一刻（盘上本来没账），之前旧版本只存在内存里的数字找不回来；从那以后每次重启都接着上一本账涨。
落盘位置：`<profile>/prompt-optimizer-usage.json`（DSH 桌面端即 `~/.dsh/profiles/desktop/prompt-optimizer-usage.json`）。
路径来自宿主发布的 `profileContext` 服务，**每个 profile 一本账**；取不到该服务的旧宿主退回 `~/.dsh/`。
想换地方（或让多实例各记各的）就配 `rules.storeFile` 指到别的文件：

```yaml
- id: prompt-optimizer
  name: "dsh-prompt-optimizer"
  config:
    rules:
      storeFile: D:/dsh/prompt-optimizer-usage.json
```

写入是「同步 + 临时文件 rename」（一次几百字节、一次点击才写一回），所以不会留下半截文件；写不进去（只读盘、目录被删）也不影响改写，退回进程内累计。
账本文件删掉/损坏就是从零开始，不是错误。悬停提示最后一行的「账本：」会告诉你当前用的是哪个文件，`GET /prompt-optimizer/api` 的 `value.usage.store` 也是同一个路径。

**费用**：代码里**没有任何价格常量**，单价只从 profile 配置读；没配就只显示 token（接口里 `cost: null`、`priceSource: null`），**不猜价**。

```yaml
# <profile>/cordis.patch.yml —— prompt-optimizer 条目的配置覆盖层
- id: prompt-optimizer
  name: "dsh-prompt-optimizer"
  config:
    rules:
      # 单位：currency / 百万 token（与 pi-ai 的 model.cost 同口径）
      price: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3, currency: CNY }
```

填对价钱是你的事：插件不知道你在用哪家 provider、什么价目表。该数字填错只会让账算错，不会影响改写本身。改完配置要**重启 DSH**（bundle 配置是启动期读的）。

**核对**：`GET /prompt-optimizer/api` 会连台账一起返回（`value.usage`），可拿来跟界面上那行对照。

## 文件
- `lib/index.js` — 宿主侧，两条 `kind: "exact"` 路由：`/prompt-optimizer/api`（`GET` → 模型目录 + 全局设置 `value.model` + 用量台账 `value.usage`；`POST {text, model?, follow?, sessionId?, style?, template?}` → `{ok:true, value:{text, model, style, template, used, usage, incomplete, finish}}`，`used` 是**本次**请求（含重试）的用量，`usage` 是累计；`finish` 是模型的终止原因，`incomplete: true` 表示「有正文但 finish 不是 stop」（被 token 预算或取消截断），客户端会提示可能不完整；模型优先级 = 请求里的 `model` > 全局设置 > 会话模型，显式 `follow: true` 跳过全局设置）与 `/prompt-optimizer/settings`（`GET` → `{model, usage}`；`POST {model}` 存设置、`POST {clear:"usage"}` 清台账）。
- `lib/client.js` — 浏览器侧 `window.__ModuleLoader__.load` 工厂：注册两个 slot 条目——`conversation.input.right`（`prompt-optimizer`，输入框右侧按钮）与 `plugins.row.config`（键 `dsh-prompt-optimizer#prompt-optimizer`，插件详情页的「模型」设置，`view: "summary"` 回文字、`view: "page"` 回表单）。样式以 `.po-wrap`（聊天页）与 `.po-settings`（详情页卡片）为作用域根。
- `lib/optimize.js` — 纯逻辑（校验 / 剥围栏 / system prompt 组装 `buildSystemPrompt(style, template)` / `pickModel` / `pickStyle` / `pickTemplate`），不 import 宿主，可单独自测。
- `test/selftest.mjs` — `node test/selftest.mjs`，不连宿主。
- `test/layout-probe.html` + `test/cdp-probe.mjs` — 布局探针：真 Edge headless + CDP，把 client.js 的真 STYLE 灌进页面量面板边界，跨 20 种视口比例（桌面/小窗/平板/超宽矮窗/手机/断点两侧 + 图标位置 x=40/100/300/700）断言不出屏。`node test/cdp-probe.mjs <probe-url> <出图目录>`，截图落在 `test/shots/`（已 gitignore）。

## 宿主契约（踩过的坑）

- 路由路径必须以 `/` 开头：宿主 `WebServer.match()` 按 pathname 查 exact 表，无前导斜杠的 key 永远匹配不上，点击静默无反应。
- CSS 作用域必须落在**自己渲染的真实祖先**（`.po-wrap`）上。`data-plugin-css` 是打在 `<style>` 标签自己身上的去重标记，不在祖先链里，拿它做前缀会让所有规则静默失效。
- `--dsw-*` token 名以 asar 实测为准（423 个），拼错同样静默失效。测试里有白名单挡着。
- 面板不能靠第二个 slot 承载：宿主 `conversation.input.overlay` 锚点是 `height:0;position:absolute`，所以面板绝对定位挂在现有 `.po-wrap` 内。宿主 `.RlGAzG_card` 没有 `overflow:hidden`，不会被裁掉。
- `inputActions.insertText(text, span)` 会自己校验 revision：`span.draftRev !== 当前 rev`、phase 是 submitting/adjudicating、或 span 越界（草稿含引用 chip 时 detect 长度 ≠ 剪贴板长度）都返回 `false`；成功返回 `true`（更老的实现返回 `undefined`）。所以判定只认 `!== false`。
- **写回整段草稿优先 `insertText`，`setDraft` 只是老宿主和「草稿含 chip」的退路。** span 必须覆盖整段 `{start: 0, end: 生成时那份草稿的原始长度}`——`captureInsertion()` 返回的是光标位置（塌缩 span），拿它写回会把结果追加到原文**后面**；长度也不能用 `trim()` 之后的（前导空白会切错位）。`draftRev` 用当次渲染的值：内容逐字相同时（用户改了又撤销）拿旧 rev 会被宿主当冲突拒掉。
- **带引用/附件 chip 的草稿写不回去**（整段 span 在 detect 坐标里映射不上，`insertText` 必返回 false），只能整段 `setDraft`，而那会清掉 chip —— 所以是面板内两段式确认（「仍然写回」/「取消」），不用原生 confirm。
- `setDraft(text)` 的语义是「替换整段草稿」（清空 → 按换行拆段重写 → 光标落到末尾），但**没有返回值**，写完必须自己回读确认（`props.useInput` 下次发布的 `draft`），否则写失败会静默当成功、面板一收用户以为写上了。回读只核对紧邻的那一次渲染，免得隔很久把「没写进去」砸到用户脸上。
- 面板是 `role="dialog" aria-modal="true"`，那就得真有焦点陷阱：`document` 上的 keydown 拦截 Tab，在面板内首尾环回（`:focus` 顺序由 `querySelectorAll` 决定，排除 disabled），Esc 关面板并把焦点还给图标按钮；Esc 只在焦点落在自己这块（或没人认领的 body）时才处理并 `stopPropagation`，否则放行给宿主。
- `req` 的 `'close'` 必须监听：客户端在**发请求体途中**断开时只有 close、没有 error/end，不 `finish` 的话 handler 挂着、`inflight` 释放不了，只能等 `timeoutMs+10s` 自愈，那段时间所有请求都回 429。正常请求结束后 close 也会来，靠 `done` 标志幂等挡掉。
- 取消（`res` close → abort）**不计入台账的 failed**（用户自己关面板不该看起来像上游故障），但那次真实调用仍算一次 `attempts`。`finish.kind` 只有 `stop` 算完整，`tool-calls`/`max-tokens`/`aborted` 都标 `incomplete`（客户端文案写「可能不完整」，不写「被截断」）。
- 客户端 hook 只能在渲染期调用：`props.useInput` 是宿主 `materializeStandardBinding` 生成的 React selector hook（`useSyncExternalStoreWithSelector`），写进 `onClick`/`async` 回调会抛 hook 规则错误并被未处理 rejection 吞掉，表现为「点了没反应」。
- 窄屏不能按图标对齐面板：宿主在 `<=640px` 会重排输入框那一行，图标可能落到屏幕最左，`absolute + right:0` 的面板必然出屏。用 `position:fixed` + `left/right` 双向锚定贴视口，并显式把 base 的 `bottom` 盖成 `auto`。
- **桌面端面板出屏**：面板 `right: 0` 贴图标往左展开 420px，图标离视口左边不够一整面板宽时整块出屏（左侧栏一开必现）。解法是 `transform: translateX(var(--po-shift, 0px))` + 开面板时按锚点**右缘**算左溢出：`8 + panel.offsetWidth - wrap.getBoundingClientRect().right`。两条细节：清零必须 `removeProperty`（赋空串会让 `var()` 解析失败，整条 `transform` 变 invalid）；算溢出必须用锚点**右缘**（`right:0` 时面板左缘 = 锚点右缘 - 面板宽，用 `left` 算会整块偏一个面板宽）。窄屏 `@media` 里补 `transform: none`。
- **DSH 版本闸门（0.2.1-rc.2 起）**：`@deepseek-ai/dsh-app-boot` 的 `unmetRequirements()` 先看 manifest **顶层** `engines.dsh`——存在就**只**按它裁决、peerDependencies 完全忽略；不存在才逐个校验 `@deepseek-ai/dsh` / `@deepseek-ai/dsh-*` 的 peer 区间（`semver.satisfies(runtime, range, { includePrerelease: true })`）。不满足 → `evaluatePluginCompatibility` 出 issue → 该 bundle 启动期整层跳过（不崩、不动数据，表现为插件静默消失，只能靠豁免放行）。写在 `dsh.engines.dsh` 下的区间**不被这个闸门消费**，`dsh.compatibility.dshReleases` 也无人消费（本包已把这两处死元数据从 manifest 移除，只留 peer 区间）。
- **peer 区间要写全**：`^0.1.7-rc.1 || ^0.2.0-rc.1` 覆盖 0.1.7 与整个 0.2.x 线；只写 `^0.1.7-rc.1` 会在用户升级 DSH 后 fail-closed、插件静默消失（预发布版靠 `includePrerelease: true` 参与判定）。

## 变更记录

- **261213.21.45** — 加：多轮「继续改」。面板里对当前结果再提一句修改要求（最多 2000 字，原稿最多 8000 字），以面板里这一版为原稿就地改写，不再读输入框草稿；「重新生成」仍按原草稿整篇重写。风格与模板设置在两条路径上一致生效；没带新字段的旧请求走原逻辑，不受影响。
- **261213.21.30** — 修：改写时 `{{变量}}` 占位符会被改名或填成具体值。system prompt 增加「逐字保留、任何情况下都不许填值」约束。
