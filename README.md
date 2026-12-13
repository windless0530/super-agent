# Super Agent v2 — 个人多智能体协作工作台

> **整体技术方案与架构设计**：[Super Agent v2 整体技术方案与架构设计（飞书文档）](https://my.feishu.cn/docx/Pa2ndnpjjojIk3xoeazcizHXnYb) · [本地镜像](docs/architecture.md) · [飞书云文档工作台与协作规范](https://my.feishu.cn/docx/Vb9wdFXA7ohdICxZ51CcXkoUnMJ)

基于 Node.js 22+ 与 TypeScript ESM 构建的零重框架多智能体协作工作台（`node:http` + 内置 `node:sqlite` WAL），面向 **2 Core / 8 GB RAM** Ubuntu 宿主机设计，严格控制运行期内存 **≤ 2 GB**。

## 核心能力

- **一等公民 Agent 三层抽象**（`src/agents/`、`src/runtime/`）
  - **可插拔执行底座 `AgentHarness`**：仅暴露 `kind` 与 `execute(ctx)`，内置 `BuiltinLoopHarness`（进程内 `AgentLoop + LLMClient`）、`ClaudeCodeHarness`（`claude -p --output-format json`）、`CodexCliHarness`（`codex exec --json`）、`AgyCliHarness`（`agy --input-format stream-json --output-format stream-json`），并预留 `CloudRunnerHarness` 云端扩展位；支持在 [config/runtime.yaml](config/runtime.yaml) 通过 `models.default_harness` 与 `models.roles.<role>.harness` 灵活切换。
  - **固定角色常驻单例 `Agent`**：进程内为 6 个角色维护常驻单例，不共享可变执行上下文；每次 `agent.run()` 动态创建隔离的 `sessionId`、独立 `ToolRegistry`、独立 `workspaceRoot` 与独立 `AbortController` 并登记在 `activeSessions` 中。
  - **可观测与可控 `AgentRegistry`**：动态聚合 `idle` / `busy` / `degraded`（连续失败 ≥ 3 次触发、成功即清零）状态、累计 `totalRuns` / `failedRuns` / `totalUsage` 与 `lastError`，提供 `getSnapshot()`、`abort(sessionId)` / `abortAll()` 及 HTTP 控制接口（`GET /api/agents`、`POST /api/agents/:id/abort`）。
- **双协作工作流**（`src/collaboration/`）
  - **深度调研工作流**：`planner ⇄ plan_reviewer`（≤ 3 轮），内置零检索硬证据门禁、磁盘检查点、`OPEN-XX` 阻塞项提取与未决分歧保留。
  - **SARA 双阶段研发工作流**：Phase 1 `spec_writer ⇄ dev_reviewer` 冻结 `spec-lock.md`（SHA-256）→ Phase 2 `developer ⇄ SelfTestHandoff 门禁 ⇄ dev_reviewer` → 确定性分支守卫（`feat/<runId>`）、自动提交推送与验收四要素注入。
- **飞书 6-Bot 协同与统一云盘归档**（`src/channels/feishu/`）
  - 单进程 6-Bot `WSClient` 长连接、秒级 `Get` 反应、非侵入澄清、话题 Worker 群与 Feed 标签归类、交互式验收卡片、单文档 FIFO 评论串行改稿。
  - 统一归档至飞书云空间 `Super Agent Workspace`（`00-工作台与规范/` + `10-任务/YYYY-MM/`），文档标题统一为 `SA-YYYYMMDD-NNN | 方案/spec/验收 | <项目标题>`，自动幂等复用目录并补授 Owner `full_access` 权限；默认直出飞书原生 Docx XML（F1 全直角泳道 SVG 画板、G2 色块甘特表、T3 热力对比表 / T4 控件清单表、P1/P3 克制版面、N1 `seq="auto"` 自动多级编号）。
  - 飞书云文档根目录约束：本项目涉及的飞书文档根目录固定为 [Super Agent Workspace](https://my.feishu.cn/drive/folder/WlmhfoHxVlEP6pdbnpYcFZ6onee)（`WlmhfoHxVlEP6pdbnpYcFZ6onee`）；如果有当前一级子目录不能满足需要的场景，在该根目录下审慎新建类似的新一级子目录（如 `20-xxx/`）后再在其中工作。
- **SQLite WAL 持久化与崩溃恢复**（`src/store/sqlite-store.ts`）
  - 14 张核心、控制与审计表（含 `service_runtime_state` 与 `control_commands`），支持 Web / Worker 双进程完全解耦、状态流转 + Outbox 原子事务、有序发信与重启自动恢复。
- **零依赖 Web 项目看板**（`src/server/`）
  - Microsoft Metro 风格 9 状态项目看板，支持 URL 同步筛选、人工验收闸门、飞书会话直达与内置 SVG 资产回退。

## 目录结构

```text
├── assets/                   # Web Dashboard 静态资源（含内置 SVG 兜底）
├── config/
│   ├── runtime.yaml          # 运行时与角色 Harness/模型配置（不含任何密钥）
│   └── intents.yaml          # 意图白名单与各意图专属文档文风 System Prompt（支持热重载）
├── deploy/
│   ├── super-agent-web.service    # 独立 Web Dashboard / HTTP API 服务（~40MB，秒级无感重启）
│   ├── super-agent-worker.service # 后台执行 Worker 服务（6-Bot WS + 双工作流 + Outbox）
│   └── super-agent.service        # 单进程兼容模式（开发/回退用）
├── docs/architecture.md      # 整体技术方案与架构设计文档
├── skills/                   # 仓库内建 Skill 目录
├── src/
│   ├── agents/               # AgentHarness / Agent / AgentRegistry 三层核心
│   ├── config/               # YAML 配置与凭据加载/校验
│   ├── runtime/              # AgentLoop / LLMClient / ToolRegistry / ContextBudget / Semaphore
│   ├── collaboration/        # ResearchWorkflow & DevelopmentOrchestrator (SARA)
│   ├── channels/feishu/      # 6-Bot WSClient / IntentRouter / Clarifier / LarkCliClient / 评论改稿
│   ├── server/               # HTTP 控制面（含鉴权与安全头） & Metro Web Dashboard
│   ├── skills/               # 宿主机 Skill 热重载目录 (HostSkillCatalog)
│   └── store/                # SQLite WAL 持久化与崩溃恢复
└── tests/                    # 单元测试 (tests/unit/) 与端到端测试 (tests/e2e/)
```

## 常用命令

```bash
npm run typecheck   # TypeScript 严格类型检查
npm run lint        # ESLint 检查
npm run build       # 构建至 dist/
npm test            # 运行全部单元测试
npm run test:e2e    # 运行 HTTP & 控制面 E2E 测试
npm run test:all    # 运行全部测试
npm start           # 单进程全量模式（all）
npm run start:web   # 仅启动 Web Dashboard & HTTP API（通过 SQLite WAL 与 Worker 解耦）
npm run start:worker # 仅启动后台执行 Worker（6-Bot WSClient + 工作流 + 控制指令消费）
npm run dev         # 开发模式运行
```

## 安全说明

仓库不存储任何 API Key、App Secret 或 OAuth Token，运行时从本地受控路径只读加载：

- 模型提供商凭据：`~/.config/ai/*.json`
- 飞书 6-Bot 凭据：`~/.config/super-agent/feishu-bots.json`（`0600`）
- HTTP 控制面令牌（可选）：`~/.config/super-agent/api-token`（`0600`）或环境变量 `SUPER_AGENT_API_TOKEN`
- 宿主机权威 Skill 目录：`~/.agents/skills`、`~/.claude/skills`、`./skills`（15s 热重载，只读）

## 文档导航

- [Super Agent v2 整体技术方案与架构设计（飞书云文档，权威主版本）](https://my.feishu.cn/docx/Pa2ndnpjjojIk3xoeazcizHXnYb)
- [Super Agent 飞书云文档工作台与协作规范（飞书云文档）](https://my.feishu.cn/docx/Vb9wdFXA7ohdICxZ51CcXkoUnMJ)
- [Super Agent Workspace（飞书云空间根目录）](https://my.feishu.cn/drive/folder/WlmhfoHxVlEP6pdbnpYcFZ6onee)
- [本地同步镜像：docs/architecture.md](docs/architecture.md)
- [历史参考：v1 个人落地方案（归档）](docs/2026-11-13-落地方案.md)
