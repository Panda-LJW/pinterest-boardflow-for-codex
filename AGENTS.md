# Pinterest BoardFlow — 协作约定

## 分工
- 熊猫：提需求、定方向、最终审批。
- Claude：需求分析、方案、审美判断、验收（看最终截图与行为，不逐行审代码）、和熊猫沟通、git push / PR。
- Codex：写代码、改文件、调试、跑测试。执行中的常规技术问题自行处理，不逐步汇报。

## 项目速览
- `extensions/pinterest-inbox-downloader/`：Chrome 下载器（MV3），在 Pinterest 页面右上角显示面板；`sidepanel.{html,js,css}` 在网页旁打开本机素材库。
- `plugins/pinterest-reference-panel/`：Codex / Claude Code 插件。`src/` 为 MCP 服务与后台服务（TypeScript，esbuild 打包到 `dist/server.bundle.js`）；`assets/local-panel.{html,css,js}` 是本地瀑布流看板页面。`src/connector.ts` 提供 Chrome Native Messaging 宿主与用户级安装/卸载命令，复用同一个后台服务。
- 测试：仓库根目录 `npm test`（会先构建插件）。改了 `src/` 后必须重新构建，`dist/server.bundle.js` 和 `dist/connector.bundle.js` 均随源码提交。
- 平台：macOS 与 Windows 10/11 都要支持（Windows 能力在 `src/platform.ts`）。CI 在 Ubuntu / macOS / Windows 上跑。
- Codex 本地按插件版本号缓存；需要 Codex 用上新代码时，更新 `.codex-plugin/plugin.json` 的 `version` 构建标记。

## 看板设计规范（熊猫的审美偏好）
- 动效要像苹果系统一样顺滑：用弹簧曲线（代码里的 `SPRING`）、宽高等多个维度同时变化而非分段、内容静止由容器揭开；避免“块块的”、停顿和黏滞感。收起要快。
- 不能有闪烁：延迟出现的元素动画要 `fill: "backwards"`；短暂的保存/加载状态不要改变按钮外观。
- 悬浮控件用半透明毛玻璃（`backdrop-filter` + `color-mix`），圆角胶囊/圆形。
- 留白要克制，图片优先；不要大面积空白卡片。
- 不要逐帧改写根元素上的 CSS 变量或触发整页样式重算（素材可能有数百张）。
- 快捷键在非 Mac 系统显示 Ctrl，文案“废纸篓/访达”在 Windows 显示“回收站”。

## 决策记录
- 2026-12-10：大图预览改为沉浸式全屏看图：去掉白色卡片，深色毛玻璃背景，图片尽量放大；关闭、页码、左右切换浮在边角，标题与操作收进底部悬浮玻璃条。打开时关闭按钮不显示焦点圈（仅键盘焦点显示）。
- 2026-12-11：做成“参考栏”应用，形态为 Chrome 侧边栏（下载器扩展内的 side panel），在任何网页旁展开素材库，可直接拖图进网页对话框；后台服务改由扩展按需拉起（Chrome Native Messaging，一次性安装本机连接器），不依赖 Codex / Claude Code。分两期：第一期复制模式，第二期侧边栏与独立启动。
- 2026-12-11：复制模式。鼠标点击即可复制（卡片悬停、预览、参考篮都有可点按钮）；默认复制图片，路径为备选。快捷键 ⌘C / Ctrl+C 复制图片，⇧⌘C / Ctrl+Shift+C 复制路径。复制图片时剪贴板同时放原图文件引用（粘贴到网页即上传原文件，不压缩）和一份位图：原图最长边 ≤ 2048px 且 ≤ 8MB 时位图用原图字节，否则缩到最长边 2048px 的 JPEG；设置“始终原图”时位图也用原图。多张图片只放文件引用。
- 2026-12-11：参考栏拖入网页由扩展投放桥接收，首次使用需点击“允许拖图到网页”授权。悬停时用同名、同 MIME 的空文件触发网页自己的投放层，松手后交付原文件。网页未接收时尝试粘贴，仍未接收则提示复制。仅处理带 BoardFlow 标记的单图拖拽。
