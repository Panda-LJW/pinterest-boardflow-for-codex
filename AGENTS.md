# Pinterest BoardFlow — 协作约定

## 分工
- 熊猫：提需求、定方向、最终审批。
- Claude：需求分析、方案、审美判断、验收（看最终截图与行为，不逐行审代码）、和熊猫沟通、git push / PR。
- Codex：写代码、改文件、调试、跑测试。执行中的常规技术问题自行处理，不逐步汇报。

## 项目速览
- `extensions/pinterest-inbox-downloader/`：Chrome 下载器（MV3），在 Pinterest 页面右上角显示面板。
- `plugins/pinterest-reference-panel/`：Codex / Claude Code 插件。`src/` 为 MCP 服务与后台服务（TypeScript，esbuild 打包到 `dist/server.bundle.js`，该文件要随代码一起提交）；`assets/local-panel.{html,css,js}` 是本地瀑布流看板页面。
- 测试：仓库根目录 `npm test`（会先构建插件）。改了 `src/` 后必须重新构建，`dist/server.bundle.js` 要与源码一致。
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
