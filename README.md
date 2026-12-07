<p align="center">
  <img src="assets/mascot.png" width="120" height="120" alt="GitGo for Antigravity" />
</p>

<h1 align="center">GitGo for Antigravity</h1>

<p align="center">
  Google Antigravity 原生可视化 Git 插件（MCP App · SEP-1865）<br />
  仅需 Git 与 Node.js ≥ 18 · 支持 <code>zh-CN / en / ja</code> · macOS / Linux / Windows
</p>

<p align="center">
  <a href="https://github.com/WeirArise/GitGo-for-Antigravity/actions/workflows/ci.yml">
    <img src="https://github.com/WeirArise/GitGo-for-Antigravity/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <a href="https://github.com/WeirArise/GitGo-for-Antigravity/releases/latest">
    <img src="https://img.shields.io/github/v/release/WeirArise/GitGo-for-Antigravity?color=2563eb&label=Release" alt="Release" />
  </a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-10b981" alt="Platforms" />
  <a href="LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-64748b.svg" alt="License: MIT" />
  </a>
</p>

---

## 演示

<p align="center">
  <a href="assets/demo.mp4" title="查看 720p 完整演示视频">
    <img src="assets/demo-preview.gif" alt="GitGo for Antigravity 功能演示" width="100%" />
  </a>
</p>

<p align="center">
  <sub>全页宽屏 + 440px 右侧边栏双态适配 · <a href="assets/demo.mp4">720p 完整视频（MP4，62s）</a></sub>
</p>

## 核心能力

- **工作区 + 历史协作双模式**：文件/代码块/行级暂存、并排 Diff（大文件分块与锁文件自动折叠）、冲突解决、拖拽交互式变基、无损安全快照与撤销预览。
- **提交图谱与大仓库优化**：WIP 未提交虚拟节点、Conventional Commits 高亮、分支悬浮说明与双提交对比；支持虚拟滚动与离主线程 Web Worker 布局计算。
- **多会话自动跟随与远程仓库**：结合 `conversation_id` 与生命周期 Hook 自动绑定当前对话仓库，支持多仓库总览与 SSH 远程项目。
- **协作闭环与双向 AI**：内置 GitHub / GitLab（含自建）/ Bitbucket 的 MR/PR 与 CI 流水线；面板可一键发给对话审阅，并向 Agent 提供 `open_git_control` 与 4 个只读工具（`status` / `diff` / `reviews` / `pipelines`）。
- **可选零依赖 Rust 加速**：[rust/gitgo-native](rust/gitgo-native)（纯 `std`、`#![forbid(unsafe_code)]`）加速 Hook、多仓巡检与状态快照；无原生二进制时自动回退纯 Node.js。

## 安装

### 推荐：交给 AI Agent 自动安装并验证

将下面提示词直接发送给 Antigravity（或 Claude Code / Codex），Agent 会按当前系统自动选择三端预构建包安装并完成可用性自检：

```text
请帮我安装并验证开源插件 GitGo for Antigravity（https://github.com/WeirArise/GitGo-for-Antigravity）：
1. 环境检查：确认 git 与 node (>= 18) 可用，识别当前系统与架构（darwin/linux/win32，arm64/x64）；如缺依赖直接说明并停止。
2. 安装至插件目录（macOS/Linux: ~/.gemini/config/plugins/git-control；Windows: %USERPROFILE%\.gemini\config\plugins\git-control；若已存在请先保留其中的 .data 目录）：
   - 优先从 GitHub Releases (latest) 下载对应平台开箱包（darwin/linux 为 .tar.gz，win32 为 .zip）并解压至插件上级目录；
   - 若 Release 无法下载，再依次回退：macOS/Linux 运行 install.sh，Windows 运行 install.ps1，或 git clone 后执行 npm install --omit=dev（Windows 需确保 mcp_config.json 使用 node 启动 server/mcp-server.mjs）。
3. 安装后必须完成自检，确认真正可用后再汇报：
   - 校验 plugin.json、panel/graph.html、server/mcp-server.mjs 与 node_modules/@modelcontextprotocol 均存在；
   - Unix 下确认 bin/git-control-server、hooks/sync-workspace.sh 及存在的 bin/native/gitgo-native-* 具有可执行权限；
   - 执行 `node --check server/mcp-server.mjs` 并运行一次原生二进制 `--version`（若存在）；
   - 汇报安装路径、运行模式（Rust 加速 / 纯 Node.js）以及在 Antigravity 插件管理中启用「Git 管理」的下一步。
```

<details>
<summary>English prompt for AI Agent</summary>

```text
Please install and verify GitGo for Antigravity (https://github.com/WeirArise/GitGo-for-Antigravity):
1. Verify `git` and `node` (>= 18) are available and detect OS/arch (`darwin`/`linux`/`win32`, `arm64`/`x64`).
2. Install into `~/.gemini/config/plugins/git-control` (or `%USERPROFILE%\.gemini\config\plugins\git-control` on Windows), preserving any existing `.data/` directory:
   - Prefer downloading the matching turnkey package from GitHub Releases (`latest`: `.tar.gz` for macOS/Linux, `.zip` for Windows) and extracting into the parent `plugins/` directory.
   - If Releases are unreachable, fall back to `install.sh` (macOS/Linux), `install.ps1` (Windows), or `git clone` + `npm install --omit=dev` (ensuring `mcp_config.json` launches `node` directly on Windows).
3. Verify the installation before reporting done:
   - Confirm `plugin.json`, `panel/graph.html`, `server/mcp-server.mjs`, and `node_modules/@modelcontextprotocol` exist.
   - On Unix, ensure `bin/git-control-server`, `hooks/sync-workspace.sh`, and any `bin/native/gitgo-native-*` are executable.
   - Run `node --check server/mcp-server.mjs` (and `gitgo-native --version` if present), then report the install path, active mode (Rust native or pure Node.js), and how to enable "Git 管理" in Antigravity.
```

</details>

安装完成后，在 Antigravity 插件管理中启用 **Git 管理**，即可从侧边栏 `+`、左侧导航或对话指令打开。

### 手动安装

- **直接下载三端开箱包（免 `npm install` / 免 Rust）**：前往 [GitHub Releases (Latest)](https://github.com/WeirArise/GitGo-for-Antigravity/releases/latest) 下载对应压缩包（`darwin-arm64/x64`、`linux-x64/arm64`、`win32-x64`），解压到 `~/.gemini/config/plugins/`（Windows 为 `%USERPROFILE%\.gemini\config\plugins\`）。
- **一键脚本**：
  - macOS / Linux：`curl -fsSL https://raw.githubusercontent.com/WeirArise/GitGo-for-Antigravity/main/install.sh | bash`
  - Windows PowerShell：`irm https://raw.githubusercontent.com/WeirArise/GitGo-for-Antigravity/main/install.ps1 | iex`
- **源码安装**：
  ```bash
  git clone https://github.com/WeirArise/GitGo-for-Antigravity.git ~/.gemini/config/plugins/git-control
  cd ~/.gemini/config/plugins/git-control && npm install --omit=dev
  # 可选：本机有 cargo 时编译原生加速引擎
  npm run build:native
  ```

<details>
<summary><strong>使用提示、升级与卸载</strong></summary>

- **常用快捷键**：`⌘ / Ctrl + 点击` 两条提交对比 Diff；`⌘ / Ctrl + .` 打开命令面板；点击顶栏 `跟随 / 已固定` 切换仓库锁定。
- **升级与卸载**：重新让 Agent 安装或运行安装脚本即可升级（保留用户数据）；删除 `~/.gemini/config/plugins/git-control` 即可卸载（配置保存在 `~/.gemini/antigravity/plugin_data/git-control`）。
- **自建 GitLab / 切换 AI 引擎**：均在面板 **设置** 中配置，Token 以 `0600` 权限仅存本地。

</details>

<details>
<summary><strong>项目结构与本地开发</strong></summary>

```text
GitGo-for-Antigravity/
├── plugin.json / mcp_config.json / hooks.json   # 插件清单、MCP 配置与生命周期 Hook
├── server/{config,sources,discovery,warm-cache,mcp-tools,mcp-server}.mjs
├── worker/{main,hosts,native-bridge}.mjs        # Git / Forge / SSH / Rust 常驻守护桥接
├── hooks/sync-workspace.{sh,mjs}                # 工作区同步 Hook
├── panel/{css/,js/,app.js,agy-bridge.mjs}       # 前端源码（打包为单文件 panel/graph.html）
├── rust/gitgo-native/                           # 零外部依赖 Rust 加速模块
└── tools/{build,build-native,package-release,test-*}.mjs
```

```bash
npm run build             # 构建 panel/graph.html（LightningCSS + esbuild）
npm run typecheck         # TypeScript 严格类型检查
npm run test:unit         # 前端纯引擎单元测试
npm run test:integration  # 服务端/MCP/SSH 零依赖集成测试
npm run build:native && npm run test:parity  # 编译 Rust 并运行 JS↔Rust 等价门禁
```

</details>

## 贡献者与许可

- [@WeirArise](https://github.com/WeirArise) · [Google Antigravity](https://github.com/google-antigravity) · [Claude Code](https://claude.com/claude-code) · [Grok](https://x.ai)

基于 [MIT License](LICENSE) 开源发布。
