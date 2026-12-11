# Changelog

按 npm 上实际发布的版本整理。0.1.2–0.1.4 三次发布时工作区有未提交改动，
`gitHead` 都停在 `b9e8d70`（0.1.1），所以这里按 npm 包内容差异补记。

## 0.1.4 — 2026-11-04

- README（中/英）：截图地址从 `raw.githubusercontent.com` 换成
  `cdn.jsdelivr.net/npm/dsh-approval-card@latest/docs/...`，前者在国内网络下经常加载不出来。
- `peerDependencies` 从 `>=0.2.1-rc.5 <0.3.0` 放宽到 `>=0.2.1-rc.3 <0.3.0`；
  README 同步写明只在 `rc.5` 上实测，`rc.3` / `rc.4` 声明支持但未测，
  卡片不出现时官方审批卡仍照常工作（插件不接管 waterfall）。

## 0.1.3 — 2026-11-04

- 新增 `docs/screenshot.png`、`docs/settings.png`（README 展示用）。
- `package.json` 的 `files` 加入 `docs`，让 npm 包带上截图。
  （包体：8 文件 / 80362 字节 → 10 文件 / 464013 字节。）

## 0.1.2 — 2026-11-04

- 仅版本号变更，包内容与 0.1.1 完全相同（8 文件 / 80362 字节）。

## 0.1.1 — 2026-11-04

- README 图片改用绝对 URL，让 npm 页面能正常渲染。
- 版本号 0.1.0 → 0.1.1。

## 0.1.0 — 2026-11-04

- 首个发布版本：跨会话的审批卡片，读 `uiSession.sessionStatus` 并调用官方 `answer()`，
  不注册自己的 `approval/request` 监听。
