---
name: git-control
description: >-
  打开并使用 Antigravity「Git 管理」（GitGo）可视化插件面板及只读结构化 MCP 工具。当用户想查看当前变更与提交、提交图谱、解决合并冲突、交互式变基、管理分支/标签/储藏/工作树、查看或审批 GitHub/GitLab/Bitbucket 的 MR/PR、排查 CI 流水线日志、浏览多仓库总览或操作 SSH 远程 Git 仓库，以及需要 AI Agent 读取结构化 Git/MR/CI 状态或引导用户定位到指定文件 Diff/提交/冲突时使用。
---

# Git 管理（GitGo for Antigravity）

本插件通过 MCP App 在 Antigravity 的右侧边栏（`aux_pane`）和左侧全页入口（`global`）中提供任务导向双模式可视化 Git 客户端，并向 AI Agent 暴露配套的只读结构化工具与精准面板聚焦能力。

## 交互架构概览

- **任务导向双模式**：默认直入 **工作区模式（当前变更与提交、安全快照、储藏、工作树）**；可一键切换至 **历史与协作模式（提交图谱、MR / PR、CI 流水线、分支、引用日志）**，以及全局的 **多仓库总览** 与 **设置**。
- **自适应宽/窄双态**：全页宽屏保留左侧模式栏 + 可折叠分支栏 + 左右常驻 Diff / 提交检视器；右侧边栏窄屏自动隐藏左侧竖栏以释放横向空间，改为顶部双模式胶囊 + 轻量标签。
- **双向 AI 协作**：侧边栏支持自动同步当前选中文件/提交/MR/冲突到 Antigravity 模型上下文，并支持一键把当前现场发给对话 Agent（全页模式自动优雅降级为本地 CLI 或复制结构化 Prompt）。

## MCP 工具列表（服务器：`git-control_git-control`）

### 1. 打开与精准聚焦面板：`open_git_control`

**重要**：调用 `open_git_control` 时，请始终将当前活动工作区的绝对路径作为 `repo` 传入。当你完成代码修改、解释某次提交、发现冲突或排查 CI 失败后，强烈建议使用精准定位参数直接带用户看到对应检视器：

- `repo`（强烈建议传入）：目标 Git 仓库的绝对路径。
- `mode`（可选）：`workspace`（工作区模式）或 `history`（历史与协作模式）。
- `tab`（可选）：指定视图，支持规范名及常用别名：
  - `changes` / `commit`：当前变更与提交（默认）
  - `history` / `graph`：提交图谱与历史
  - `reviews` / `mr`：MR / PR 审阅列表
  - `pipelines` / `ci`：CI 流水线列表与日志
  - `stash` / `stashes`：储藏与安全快照
  - `worktrees`：工作树
  - `branches`：分支管理
  - `reflog`：操作日志
  - `overview` / `repos`：多仓库总览
  - `settings`：Git 配置与 AI 引擎设置
- **精准定位参数（可选）**：
  - `file`：直接聚焦并打开该相对路径文件的 Diff（如 `"src/app.ts"`）。
  - `commit`：直接聚焦并打开该提交 SHA 的详情检视器。
  - `mr`：直接聚焦并打开指定编号的 MR/PR 审阅抽屉（如 `"42"` 或 `"!42"`）。
  - `pipeline`：直接打开 CI 流水线检视器。
  - `conflict`：设为 `true` 时直接打开合并/变基冲突解决中心。

### 2. AI Agent 只读结构化查询工具

当需要快速掌握仓库状态、审阅改动、查看 MR/PR 或排查 CI 失败时，可直接调用以下只读工具（比拼接原始 shell 命令更紧凑安全）：

- `git_control_status({ repo })`：获取分支、上游、领先/落后、冲突、按 staged / unstaged / untracked 分组的文件列表及最近 5 条提交。
- `git_control_diff({ repo, file?, staged?, commit?, maxLines? })`：读取带行数上限保护（默认 300 行）的结构化 Diff。
- `git_control_reviews({ repo, filter? })`：获取当前仓库的 GitHub / GitLab / Bitbucket MR / PR 摘要列表（`open` / `todo` / `mine` / `all`）。
- `git_control_pipelines({ repo, pipelineId?, includeFailedLogTail? })`：获取近期 CI 流水线，或查询指定流水线的 Job 状态及失败 Job 的末尾 120 行错误日志。

## 推荐的人机协作流

1. **大改动前保底**：提醒或引导用户在工作区点击「安全快照（Checkpoint）」，无损保存当前工作区与暂存区到储藏而不影响正在编辑的文件。
2. **改动后精准交付**：Agent 修改完关键文件后，可调用 `open_git_control({ repo, file: "<核心修改文件>" })` 让用户在侧边栏即时审阅 Diff 并一键提交。
3. **冲突 / CI 排查**：先调用 `git_control_status` 或 `git_control_pipelines({ repo, pipelineId, includeFailedLogTail: true })` 诊断根因，再定位到对应冲突中心或文件。
