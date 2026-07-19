# Chat Navigator（对话导航器）

> 长对话不迷路 —— 一款为 ChatGPT 和 Gemini 增强导航能力的 Chrome 扩展。

Chat Navigator 是一款轻量级 Chrome 浏览器扩展，为 ChatGPT 和 Gemini 的对话页面注入**轮次目录**、**关键词搜索**和**附件索引**，让你在数百条消息的长对话中快速定位任意内容。侧栏悬浮于页面之上，可自由拖拽和缩放，所有处理均在本地完成。

## 特色

- 📂 **轮次目录**：自动按用户提问划分对话轮次，生成可展开的跳转目录。
- 🔍 **关键词搜索**：在当前对话内实时搜索消息正文与附件文件名，命中高亮显示。
- 📎 **附件索引**：自动归类 PDF、图片、视频及其他文件类型，点击跳回原消息。
- 🧩 **双平台适配**：ChatGPT / Gemini 自适应切换，DOM 适配器与目录、搜索 UI 解耦。
- 🪟 **自由布局**：拖动标题栏移动侧栏位置，拖拽四条边或四个角自由调整宽高。
- 💾 **状态持久化**：自动保存折叠状态、页签选择、侧栏位置与尺寸；双击标题栏恢复默认布局。
- 🔒 **隐私优先**：仅读取页面已加载内容，不调用任何 API，不向服务器上传或永久保存聊天数据。

## 技术栈

JavaScript (ES6+) · Chrome Extension Manifest V3 · Shadow DOM · MutationObserver · IntersectionObserver · CSS Custom Properties

## 环境要求

- Chrome 88+（支持 Manifest V3）
- 或兼容 Chromium 内核的浏览器（Edge、Arc、Brave 等）

## 快速开始

### 安装

1. 在 Chrome 地址栏打开 `chrome://extensions/`。
2. 打开右上角的「开发者模式」。
3. 点击「加载已解压的扩展程序」。
4. 选择 `chat-navigator` 文件夹。
5. 打开或刷新 ChatGPT / Gemini 的对话页面，右侧即出现 Chat Navigator 侧栏。

如果已加载过旧版本，请在 `chrome://extensions/` 中点击 Chat Navigator 卡片上的「重新加载」按钮，再刷新聊天页面。

### 测试

```bash
npx playwright install chromium
node tests/smoke.cjs
```

smoke 测试使用 Playwright 驱动本地 fixture 页面，覆盖 ChatGPT / Gemini 双平台的消息扫描、搜索、附件索引、拖拽、八向缩放、折叠展开、位置持久化及恢复默认布局。

## 项目结构

```
chat-navigator/
├── manifest.json                  # Chrome 扩展清单 (Manifest V3)
├── content/
│   ├── core.js                    # 命名空间初始化、纯函数工具集、设置读写
│   ├── adapters/
│   │   ├── base.js                # 适配器基类（消息构建、附件检测、文本提取）
│   │   ├── chatgpt.js             # ChatGPT DOM 适配器
│   │   └── gemini.js              # Gemini DOM 适配器
│   ├── scanner.js                 # 对话扫描器（MutationObserver 增量扫描、可见消息追踪）
│   ├── ui.js                      # SidebarUI（Shadow DOM 渲染、拖拽缩放、搜索、目录/文件视图）
│   ├── styles.css                 # 全局样式（亮色/暗色自适应、响应式）
│   └── index.js                   # 入口：适配器选择、路由监听、组件组装启动
├── tests/
│   ├── fixture-chatgpt.html       # ChatGPT 模拟 DOM（4 条消息、3 个附件）
│   ├── fixture-gemini.html        # Gemini 模拟 DOM（4 条消息、2 个附件）
│   └── smoke.cjs                  # Playwright 端到端冒烟测试
├── PRIVACY.md                     # 隐私说明
└── README.md
```

零构建依赖：没有 `npm install` 步骤，整个文件夹可直接由 Chrome 加载。适配器与 UI 解耦，平台改版通常只需修改对应的适配器文件。

## MVP 边界说明

首版索引的是「当前页面已加载到 DOM 中的内容」，不是账号下所有历史对话：

- 不调用 ChatGPT、Gemini 或任何第三方 API。
- 不向服务器上传聊天内容。
- 不把消息正文、搜索词、附件 URL 或文件内容写入浏览器存储。
- 仅通过 `chrome.storage.local` 持久化折叠状态、页签、侧栏位置尺寸和隐私提示状态。
- 文件功能是「附件索引与快速定位」，不是永久备份；页面提供的临时链接可能过期。
- 如果平台对超长会话采用虚拟滚动，尚未加载到 DOM 中的旧消息暂时无法被搜索到。

## 运行须知

首次使用时，建议先用一个包含 10 条以上消息和至少一个附件的对话测试各项功能。如果侧栏显示「暂未识别到消息」，说明平台 DOM 结构可能已改版，请重点检查 `content/adapters/chatgpt.js` 或 `content/adapters/gemini.js` 中的选择器。

## 许可证

[MIT](LICENSE)
