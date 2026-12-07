<p align="center">
  <img src="assets/mascot.png" width="128" height="128" alt="GitGo for Antigravity" />
</p>

<h1 align="center">GitGo for Antigravity</h1>

<p align="center">
  Google Antigravity 原生可视化 Git 插件（MCP App · SEP-1865）<br />
  仅需 Node.js ≥ 18 与 Git · 支持 <code>zh-CN / en / ja</code> · 可选零依赖 Rust 加速
</p>

<p align="center">
  <a href="https://github.com/WeirArise/GitGo-for-Antigravity/actions/workflows/ci.yml">
    <img src="https://github.com/WeirArise/GitGo-for-Antigravity/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <a href="https://github.com/WeirArise/GitGo-for-Antigravity/releases/latest">
    <img src="https://img.shields.io/github/v/release/WeirArise/GitGo-for-Antigravity?color=2563eb&label=Release" alt="Release" />
  </a>
  <img src="https://img.shields.io/badge/Platform-macOS%20%7C%20Linux%20%7C%20Windows-10b981" alt="Platforms" />
  <img src="https://img.shields.io/badge/Rust-gitgo--native%20(optional)-f97316" alt="Rust Accelerator" />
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
  <sub>全页视图（图谱 / 工作区与 AI / MR 与 CI / 多仓 3D 切仓）+ 右侧边栏（历史、分支抽屉与自动跟随） · <a href="assets/demo.mp4">720p 完整视频（MP4，62s）</a></sub>
</p>

## 核心亮点

- **双模式与双端适配**：收拢为 **工作区** 与 **历史与协作** 双模式，兼容全页宽屏与 440px 右侧边栏（默认直达历史与协作），切仓时提供 3D 折叠/展开过渡。
- **增强提交图谱**：顶部 WIP 未提交虚拟节点、Conventional Commits 标记高亮、SVG 像素级分支悬浮提示（读取 `branch.<name>.description`）、`⌘ / Ctrl` 双提交对比。
- **完整 Git 工作台**：文件 / 代码块 / 行级暂存、行内与并排 Diff、冲突解决、拖拽交互式变基、Stash / Worktrees / Reflog，内置无损 **安全快照** 与撤销影响预览。
- **多会话自动跟随**：基于 `antigravity.google/conversation_id` 与生命周期 Hook 自动锁定当前对话仓库，支持「跟随 / 已固定」切换、多仓库总览与 SSH 远程项目。
- **平台协作闭环**：内置 GitHub / GitLab（含自建 HTTP & HTTPS）/ Bitbucket 连接管理（本地 `0600` 存储），覆盖 MR/PR 审阅、批量合并队列与 CI 流水线日志。
- **双向 AI 协作**：面板一键调用对话审阅并实时同步精简上下文（`ui/update-model-context`）；向 Agent 提供 `open_git_control` 精准聚焦与 4 个只读工具（`git_control_status` / `git_control_diff` / `git_control_reviews` / `git_control_pipelines`）。
- **可选 Rust 加速**：零外部依赖纯 `std` 模块 [rust/gitgo-native](rust/gitgo-native)（`#![forbid(unsafe_code)]`）接管工作区同步 Hook（冷启动约 `101.6 ms → 10.8 ms`）与目录扫描；无 Rust 环境自动回退纯 Node.js。

## 安装与打开

**一键安装（macOS / Linux）**

```bash
curl -fsSL https://raw.githubusercontent.com/WeirArise/GitGo-for-Antigravity/main/install.sh | bash
```

**一键安装（Windows PowerShell）**

```powershell
irm https://raw.githubusercontent.com/WeirArise/GitGo-for-Antigravity/main/install.ps1 | iex
```

**下载三端预构建软件包（免 `npm install` / 免 Rust 工具链）**

前往 [GitHub Releases (Latest)](https://github.com/WeirArise/GitGo-for-Antigravity/releases/latest) 下载对应平台开箱即用软件包（已内置 `panel/graph.html`、精简运行时依赖与对应平台 `gitgo-native` 加速引擎），直接解压至 Antigravity 插件目录即可：
- **macOS**（`darwin-arm64.tar.gz` / `darwin-x64.tar.gz`）& **Linux**（`linux-x64.tar.gz` / `linux-arm64.tar.gz`）：解压至 `~/.gemini/config/plugins/`
- **Windows**（`win32-x64.zip`，原生调用 `node` 与 `.exe` 无需 Bash）：解压至 `%USERPROFILE%\.gemini\config\plugins\`

**源码手动安装（macOS / Linux / Windows）**

```bash
git clone https://github.com/WeirArise/GitGo-for-Antigravity.git ~/.gemini/config/plugins/git-control
cd ~/.gemini/config/plugins/git-control && npm install --omit=dev
# 可选：本机有 cargo 时编译原生加速模块
npm run build:native
```

安装后在 Antigravity 插件管理中启用 **Git 管理**，可从对话右侧边栏 `+`、左侧全局导航或直接通过对话指令打开。

<details>
<summary><strong>通过 AI Agent 自动安装（复制提示词）</strong></summary>

```text
请安装并配置开源插件 GitGo for Antigravity（https://github.com/WeirArise/GitGo-for-Antigravity）：
1. 检查 git、node (>= 18) 与 npm 是否可用。
2. 安装或更新至 ~/.gemini/config/plugins/git-control（优先执行 curl -fsSL https://raw.githubusercontent.com/WeirArise/GitGo-for-Antigravity/main/install.sh | bash；受限网络或 Windows 下改为 git clone 后执行 npm install --omit=dev，若缺少 panel/graph.html 则执行 npm install && npm run build）。
3. 可选启用 gitgo-native：有 cargo 则运行 npm run build:native，否则尝试从 GitHub Releases (latest) 下载对应平台二进制至 bin/native/；均不可用时保持纯 Node.js 模式，不要中断。
4. 确认 bin/git-control-server 与 hooks/sync-workspace.sh 可执行（Unix），汇报安装路径与运行模式。
```

```text
Please install and set up GitGo for Antigravity (https://github.com/WeirArise/GitGo-for-Antigravity):
1. Verify git, Node.js (>= 18), and npm are available.
2. Install or update into ~/.gemini/config/plugins/git-control (prefer `curl -fsSL https://raw.githubusercontent.com/WeirArise/GitGo-for-Antigravity/main/install.sh | bash`; otherwise git clone and run `npm install --omit=dev`, running `npm install && npm run build` only if `panel/graph.html` is missing).
3. Optionally enable `gitgo-native` via `npm run build:native` (if `cargo` exists) or GitHub Releases (`latest`), falling back cleanly to pure Node.js mode.
4. Ensure `bin/git-control-server` and `hooks/sync-workspace.sh` are executable on Unix, then report the install path and active mode.
```

</details>

<details>
<summary><strong>快捷键、升级卸载与常见问题</strong></summary>

- **快捷键**：`⌘ / Ctrl + 点击` 两条提交对比 Diff；`⌘ / Ctrl + .` 打开命令面板；点击顶部 `跟随 / 已固定` 切换锁定状态。
- **升级与卸载**：重新运行安装脚本（或 `git pull && npm install --omit=dev`）即可升级；删除 `~/.gemini/config/plugins/git-control` 即可卸载（用户配置位于 `~/.gemini/antigravity/plugin_data/git-control`）。
- **无 Rust 环境**：Rust 模块为纯可选加速层，未安装 `cargo` 时自动使用纯 Node.js 模式，功能一致。
- **自建 GitLab / 企业版**：在面板 **设置 → 平台连接 → 添加连接** 填入主机地址、协议（`http` / `https`）与 Token 并测试连接即可。
- **切换 AI 引擎**：默认联动 Antigravity 对话/CLI，可在 **设置 → AI 引擎与模型** 切换模型或改用 `Claude Code` / `Codex`。

</details>

<details>
<summary><strong>项目结构与本地开发</strong></summary>

```text
GitGo-for-Antigravity/
├── plugin.json / mcp_config.json / hooks.json   # 插件清单、MCP 配置与生命周期 Hook
├── server/mcp-server.mjs                        # MCP App Stdio 服务端、只读工具与会话解析
├── worker/{main.mjs,hosts.mjs}                  # Git / Forge API / SSH / AI 分发
├── hooks/sync-workspace.{sh,mjs}                # 工作区同步 Hook（优先调用 Rust 二进制）
├── panel/{app.js,style.css,agy-bridge.mjs}      # 原生 JS + SVG 面板（打包至 graph.html）
├── panel/locales/{zh-CN,ja}.json                # 多语言资源
├── rust/gitgo-native/                           # 零依赖 Rust 加速模块
└── skills/git-control/SKILL.md                  # Antigravity Agent 使用说明
```

```bash
npm run build           # 打包前端 panel/graph.html
npm run build:native    # 编译可选 Rust 加速模块
npm run test:parity     # JS ↔ Rust 等价门禁与 Hook 基准测试
cd rust/gitgo-native && cargo fmt --check && cargo clippy --all-targets -- -D warnings && cargo test
```

</details>

## 贡献者与许可

- [@WeirArise](https://github.com/WeirArise) · [Google Antigravity](https://github.com/google-antigravity) · [Claude Code](https://claude.com/claude-code) · [Grok](https://x.ai)

基于 [MIT License](LICENSE) 开源发布。
