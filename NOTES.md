# 备忘：踩过的坑与可复用的机制

当前实现（`client.js`）走官方槽位 `shell.overlay`，读 `uiSession.sessionStatus` 里的
`pendingInteraction`。下面这些是早先版本踩出来的东西，留着以后少走一遍。

## 1. 为什么不再自己量 DOM 定位

`position: fixed` + 量 composer 的 `getBoundingClientRect()` 这条路，在**审批接管 composer 时**
会量到 `0×0`——官方不是卸载 composer，而是「把默认 composer 盖在下面」（见
`dsh-client-ui-conversation/README.md`："The shell keeps the default composer mounted beneath a takeover."）。
量不到就用缓存值覆盖，于是出现「位置定死」。

官方文档对这类做法有明文禁令：

> Do not read another plugin's DOM, stylesheet, or component source to estimate placement;
> choose a slot that already allocates space.
> —— `dsh-agent-preset/skills/cordis-plugin-development/references/ui-plugin.md`

试过、都失败的兜底：

| 做法 | 失败原因 |
|---|---|
| 记住上次量到的 `goodLeft` 当缓存 | 窗口变宽后缓存过期，反复写回旧值，看起来纹丝不动 |
| `drift = (innerWidth - goodInner) / 2` | 只跟窗口宽度，不跟侧栏开合 |
| 记住 composer 祖先节点 + 相对偏移 | React 重渲染换掉整棵子树，`isConnected=false`，引用作废 |
| 每帧找「最高的滚动容器」 | 选中了滑出屏幕的面板（`col l=1720`，窗口才 1707 宽） |

## 2. 槽位在哪

- `shell.overlay`：覆盖整帧的浮层槽位，位置自己定。当前卡片用它（右侧贴边）。
- `shell.bottom`：整宽通栏，位于三栏下方，默认空、内容为空时不占高度。**纵向好用，但横向会横跨全屏**，按钮和文字被撑散到屏幕两端。
- `conversation.composer`：官方审批卡自己注册的位置（`priority: 1`，`select: ({ pendingInteraction }) => pendingInteraction instanceof PendingApproval ? …`）。
- `conversation.composer.dock`：底部状态栏那条，**审批接管时会被一起盖掉**，不能用来放审批。
- `settings.section`：设置页的一节（`label` 必须传函数，如 `label: () => '审批浮层'`）。

注册时 `factory` 要接收 `require` 形参（`factory: (require) => {...}`），写成 `() => {}` 会报 `require is not defined`。

## 3. 双实例踩坑

旧代码在挂载时直接覆盖 `window.__approvalFloatTeardown`（变量名沿用早期版本），
**旧实例的 `setInterval` 从此没人能停**。每刷新一次多一个幽灵实例，几个定时器抢同一个
`root` 的样式（日志里同时出现两个 `client=` 标记）。

```js
function apply(ctx) {
  try { window.__approvalFloatTeardown?.() } catch {}   // 接管前先清掉上一个
  try { mount(ctx) } catch (error) { … }
}
// 卸载时只清自己，别把接管后的新实例拆了
const ownTeardown = window.__approvalFloatTeardown
ctx.effect(() => () => { if (window.__approvalFloatTeardown === ownTeardown) ownTeardown?.() })
```

## 4. 怎么判断插件到底加载了没

- 宿主半边（`index.js`）默认什么都不做；只有以 `DSH_APPROVAL_CARD_DEBUG=1` 启动时才会写
  `~/.dsh/approval-card-debug.log`，其中 `host-apply` 那行只在应用启动时出现一次，
  **不能**用来判断客户端插件是否加载。
- 判断依据是浏览器控制台的 `[dsh-approval-card] mounted mode-ready build=…`。有这条就是加载了。
- 改客户端代码 **Ctrl+R 即可**；只有改 `index.js` / `package.json` 才需要退出应用重启。
  （曾把「刷新后没反应」误判成「刷新会卸载插件」，真因是那次部署的文件有 `SyntaxError`——
  `let reportedState` 重复声明，整包解析失败。）

## 5. React 组件别在渲染里重建

```js
// 错：每次渲染都是新的函数引用 → React 视为类型变化 → 卸载重挂 → useState 全丢
React.createElement(createQuestionPane(), props)

// 对：在组件外只创建一次
const QuestionPane = createQuestionPane()
React.createElement(QuestionPane, props)
```

表现为「点好几下也选不中」，因为 800ms 的轮询每次都把选中状态清空。

## 6. 已移除的旧实现

清理时删掉的三套呈现方案，结论留在这里，代码不随包发布。

| 方案 | 做法 | 为什么删 |
|---|---|---|
| **fixed 浮层** | `position:fixed` + 每帧量 composer 的 `getBoundingClientRect()`，带几何缓存与兜底居中 | 审批接管时 composer 被盖住，量到 `0×0`；缓存值反而把位置钉死 |
| **bar 底部横条** | `[data-mode="bar"]` 一整套 CSS + `push` 布局（给 `div#root` 设 `height: calc(100vh - 条高)`） | 横条横跨全屏，按钮和文字被撑散，视线要横跨整个窗口 |
| **第三方气泡接入** | 把按钮插进另一个插件的浮层容器 | 气泡按 TTL 自己收起，可达性押在它身上不可靠；容器是百分比定位 + `nowrap`，多行会溢出 |

顺带删掉的死常量：`ROOT_ID` / `STYLE_ID` / `DOCK_CLASS` / `MODE_KEY` / `POS_KEY` / `GEOM_KEY` /
`TICK_MS` / `EDITOR_PROBE` / `DOCK_ROWS` / `REPORT_MS` / `FONT` / `CSS`（约 150 行），
以及 112 行裸 CSS 字符串。

保留的：`labelOf`（会话展示名）、`reasonOf`（原因文本）、`report`（调试回贴，默认关闭）、
`BUILD_TAG` / `CLIENT_TAG`（日志对版本）、`ID_CHARS`。
