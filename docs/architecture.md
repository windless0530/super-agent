# Super Agent v2 整体技术方案与架构设计

> **文档状态**：现行架构权威文档（同步至最新 `main` 实现）
> **技术栈**：Node.js ≥ 22 · TypeScript 5.8 (ESM, `strict`) · `node:http` · `node:sqlite` (WAL) · `@larksuiteoapi/node-sdk` · `lark-cli`
> **历史参考**：v1 Python/botmux 原始落地方案归档于 [docs/2026-11-13-落地方案.md](./2026-11-13-落地方案.md)

---

## 1. 设计目标与工程约束

Super Agent v2 是一个面向个人/小团队的**单进程多智能体协作工作台**，围绕「调研方案闭环」与「工程研发闭环」构建确定性控制面，并原生接入飞书 6-Bot 协作与零依赖 Web 项目看板。

| 维度 | 目标与硬约束 |
|---|---|
| **运行资源预算** | 面向 **2 Core / 8 GB RAM** Ubuntu 宿主机；Node 进程限制 `--max-old-space-size=768`，systemd 约束 `MemoryHigh=1536M` / `MemoryMax=2G` |
| **零重框架依赖** | 仅 2 个运行时依赖（`@larksuiteoapi/node-sdk`、`yaml`）；HTTP 服务基于 `node:http`，持久化基于 Node 22 内置 `node:sqlite` |
| **并发与稳定性** | 全局工作流信号量（`max_concurrent_workflows=1`）+ CLI 子进程信号量（`max_concurrent_cli_subprocesses=2`）+ 单文档串行队列；崩溃后自动从 SQLite 恢复 |
| **一等公民 Agent 抽象** | 执行底座（`AgentHarness`）、固定角色单例（`Agent`）、全局注册中心（`AgentRegistry`）三层解耦，支持按配置热切换底层 Harness 与按会话精准中止 |
| **可审计与人工闸门** | 所有状态流转写入 `workflow_status_transitions` 审计表；调研/研发验收均需人工显式确认（飞书卡片 / 主串指令 / Web Dashboard） |

---

## 2. 系统总体架构

```text
                         ┌──────────────────────────────────────────────┐
                         │               入口与控制平面                   │
                         │  Feishu 6-Bot WSClient   │   Web Dashboard   │
                         │  (im.message / card)     │   & REST API      │
                         └────────────┬─────────────┴─────────┬─────────┘
                                      │                       │
                                      ▼                       ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│                         编排与通道层 (Channels & Collaboration)                     │
│  IntentRouter / IntentClarifier  │  ResearchWorkflow (planner ⇄ plan_reviewer)    │
│  DocCommentEditService (FIFO)    │  DevelopmentOrchestrator (SARA Phase 1 & 2)    │
│  LarkCliClient (Drive & Docs)    │  RepoProvisioner / SelfTestGate / DeliveryGate │
└────────────────────────────────────────────┬──────────────────────────────────────┘
                                             │  agentRegistry.getByRole(role).run(...)
                                             ▼
┌───────────────────────────────────────────────────────────────────────────────────┐
│                     一等公民 Agent 三层抽象 (src/agents/)                           │
│  Layer 3: AgentRegistry (全局单例管理 / 快照聚合 / 按角色或会话中止)                  │
│  Layer 2: Agent (6 个常驻角色单例 · 无共享可变上下文 · activeSessions 并发隔离)       │
│  Layer 1: AgentHarness (极简接口: kind + execute(ctx))                              │
│           ├── BuiltinLoopHarness (AgentLoop + DirectHttpLLMClient)                │
│           ├── ClaudeCodeHarness  (claude -p --output-format json)                 │
│           ├── CodexCliHarness    (codex exec --json)                              │
│           ├── AgyCliHarness      (agy -p --output-format stream-json)             │
│           └── CloudRunnerHarness (预留云端 Runner 扩展位)                           │
└───────────────────────────────┬─────────────────────────────┬─────────────────────┘
                                │                             │
                                ▼                             ▼
┌─────────────────────────────────────────┐   ┌─────────────────────────────────────┐
│       运行时底座 (src/runtime/ & skills) │   │    持久化状态底座 (src/store/)       │
│  ToolRegistry (按会话隔离 + 策略守卫)     │   │  SqliteStore (WAL, 12 张表)          │
│  ContextBudget (滑动窗口 Token 裁剪)     │   │  原子状态流转 + 有序 Outbox + 审计    │
│  Semaphore / KeyedSerialQueue           │   │  崩溃恢复快照 (Crash Recovery)       │
│  HostSkillCatalog (15s 热重载只读技能库)  │   └─────────────────────────────────────┘
└─────────────────────────────────────────┘
```

### 代码目录映射

| 目录 | 职责说明 |
|---|---|
| `src/agents/` | 一等公民 Agent 分层：`types.ts`、`harness.ts`、`agent.ts`、`registry.ts` 及 `harnesses/` 下 5 种可插拔执行后端 |
| `src/runtime/` | 进程内多轮循环 `AgentLoop`、流式 `LLMClient`、工具注册与权限守卫 `ToolRegistry`、`ContextBudget`、支持 `AbortSignal` 的 `Semaphore` / `KeyedSerialQueue` |
| `src/backends/` | 兼容保留的底层后端协议类型与 `DirectHttpBackend`（含 Anthropic/OpenAI SSE 凭证解析） |
| `src/collaboration/` | 双工作流引擎：`ResearchWorkflow`、`DevelopmentOrchestrator`、`RepoProvisioner`、`SelfTestHandoff` 门禁、`DevDeliveryGate` |
| `src/channels/feishu/` | 6-Bot 长连接 `FeishuChannel`、确定性路由 `IntentRouter`、非侵入澄清 `IntentClarifier`、`LarkCliClient`、评论串行改稿 `DocCommentEditService` |
| `src/server/` | 零依赖 `SuperAgentHttpServer` 与 Microsoft Metro 风格 9 状态 `Dashboard` |
| `src/store/` | 基于 `node:sqlite` 的 `SqliteStore`（WAL 模式，12 张表与原子事务） |
| `src/skills/` | 宿主机权威 Skill 目录扫描与热重载 `HostSkillCatalog` |
| `src/config/` | 配置 Schema（`schema.ts`）、YAML 加载与 Harness 解析（`loader.ts`） |

---

## 3. 一等公民 Agent 三层抽象

### 3.1 Layer 1：可插拔 `AgentHarness`

`AgentHarness` 接口定义于 `src/agents/types.ts`，刻意收敛为仅暴露 `kind` 与 `execute(ctx)`，彻底屏蔽底层执行形态差异：

```ts
export interface AgentHarness {
  readonly kind: HarnessKind;
  execute(ctx: HarnessExecutionContext): Promise<HarnessExecutionResult>;
}
```

系统内置 5 种实现并通过 `HarnessRegistry` 统一注册：

| Harness 类 | `kind` | 底层运行形态 | 关键能力 |
|---|---|---|---|
| `BuiltinLoopHarness` | `builtin_loop` | 进程内 `AgentLoop` + `LLMClient`（默认内置） | 消费会话隔离 `ToolRegistry`、滑动窗口上下文裁剪、SSE 空闲超时重试（≤1 次）、长度截断自动续写（≤3 次）、Base64 多模态图片 |
| `ClaudeCodeHarness` | `claude_code` | `claude -p <prompt> --output-format json` 子进程 | 支持 `--settings` / `--model` / `--max-turns` / `--add-dir`、JSON/事件数组/NDJSON 解析、受 `cliSemaphore` 限流、中止时杀进程组 |
| `CodexCliHarness` | `codex_cli` | `codex exec --json -C <workspaceRoot>` 子进程 | 根据 `toolPolicy` 自动切换 `--sandbox read-only` 或 `--full-auto`、解析 `thread.started` / `item.completed` / `turn.completed` 事件流 |
| `AgyCliHarness` | `agy_cli` | `agy -p <prompt> --output-format stream-json` 子进程 | 适配 Gemini 4 系列模型、`--effort` 与 `--json-schema` 透传、实时提取工具轨迹 `toolTrace` |
| `CloudRunnerHarness` | `cloud_runner` | 远端 / 云端 Runner 预留扩展位 | 支持注入自定义 `CloudRunnerTransport` 或配置 `cloud_runner.endpoint` 进行 HTTP JSON 调度；未配置时抛出显式 `CloudRunnerNotConfiguredError` |

**配置路由优先级**（`resolveRoleHarnessKind`）：
1. 角色级显式覆盖：`models.roles.<role>.harness`
2. 旧配置兼容回退：`models.roles.<role>.backend`（`direct_http` → `builtin_loop`，`claude_cli` → `claude_code`，`agy_cli` → `agy_cli`）
3. 全局默认：`models.default_harness`（或 `models.defaults.default_harness`），缺省为 `builtin_loop`

### 3.2 Layer 2：固定角色 `Agent` 单例与并发会话隔离

进程内为 6 个固定角色各常驻一个 `Agent` 单例（`src/agents/agent.ts`）：

- **静态聚合元信息**：`id`、`role`、`displayName`、`harness`、`model`、`budgets`（`maxTurns` / `contextBudgetTokens` / `modelContextWindow` / 超时与重试参数）、`toolPolicy`（`allowWrite` / `allowShell` / `allowedTools` / `deniedTools`）、`defaultSkills`、`externalIdentity`（绑定的飞书 Bot `appId` / `openId` / `larkCliProfile`）。
- **零共享可变上下文**：`Agent` 实例本身不保存工作目录、工具注册表或对话状态；每次调用 `agent.run(input)` 均动态分配：
  1. 唯一 `sessionId`（可由调用方传入或自动生成）
  2. 独立 `ToolRegistry` 实例（带角色策略与路径越界守卫）
  3. 独立 `workspaceRoot`
  4. 独立 `AbortController`（联动外部 `input.signal` 并在 `finally` 中自动解绑）
  - 以上会话上下文登记在实例内的 `activeSessions: Map<string, ActiveSessionRecord>` 中，并发执行互不干扰，且支持按单会话精准中止。

### 3.3 Layer 3：聚合状态、`AgentRegistry` 与控制面

- **动态聚合状态 `Agent.status`**：
  - `busy`：`activeSessions.size > 0`
  - `degraded`：空闲且连续失败次数 `consecutiveFailures >= 3`（任意一次成功运行立即清零恢复 `idle`）
  - `idle`：无活跃会话且连续失败 < 3
- **可观测指标**：持续累计 `totalRuns`、`failedRuns`、`consecutiveFailures`、`totalUsage`（`inputTokens` / `outputTokens` / `thinkingTokens` / `cacheReadTokens` / `totalTokens`）、`lastError`、`lastErrorAt`、`lastRunAt`，通过 `getSnapshot()` 返回深拷贝只读快照。
- **可控能力**：
  - `agent.abort(sessionId, reason?)` / `agent.abortAll(reason?)`
  - `AgentRegistry` 对外暴露只读快照与中止能力，并在应用退出 `app.stop()` 时自动中止全部在途会话；
  - HTTP 控制面提供 `GET /api/agents`、`GET /api/agents/:id` 与 `POST /api/agents/:id/abort`（支持指定 `sessionId` 单会话中止，或不传时中止该角色全部活跃会话）。

---

## 4. 角色编排与双协作工作流

### 4.1 6 角色矩阵（默认配置）

| Role | 飞书 Bot | 默认 Harness | 默认模型 | 工具写权限 | 核心职责 |
|---|---|---|---|---|---|
| `commander` | SA-先知 | `agy_cli` | `gemini-4-hydrogen-medium` | 只读 | 主串入口分流、前置清晰度评估、项目标题提炼、验收卡片推送 |
| `planner` | SA-方案-导师 | `agy_cli` | `gemini-4-neon-high` | 只读（评论改稿时单文档受控提权） | 深度调研与方案撰写、回应方案文档评论改稿 |
| `plan_reviewer` | SA-方案-圣裁 | `agy_cli` | `gemini-4-carbon-high` | 只读 | 独立硬证据审计（核验作者 `toolTrace`）与方案评审 |
| `spec_writer` | SA-研发-导师 | `agy_cli` | `gemini-4-neon-high` | 只读（写产物限定 `phase1-spec/`） | 编写工程 Spec 并冻结 `spec-lock.md`（SHA-256） |
| `developer` | SA-研发-战神 | `claude_code` | `glm-5.4` | 读写 + Shell | 隔离任务分支编码、真实单测、保活可体验环境、交付验收报告 |
| `dev_reviewer` | SA-研发-圣裁 | `agy_cli` | `gemini-4-carbon-high` | 只读（写产物限定 `review/`） | 评审 Spec 与 Phase 2 真实 Git Diff + 自测证据 |

### 4.2 工作流一：深度调研闭环（`ResearchWorkflow`）

1. **多轮对抗评审**：`planner ⇄ plan_reviewer` 最多执行 3 轮，每轮将草稿、审裁 JSON 与累计状态落盘为 `research/research-state.json` 检查点。
2. **零检索硬证据门禁**：服务端确定性检查 `plannerRes.toolTrace.length`；若为 0，即使模型自判通过也会被自动驳回（`ZERO_RETRIEVAL_EVIDENCE`），杜绝纯脑补方案。
3. **待决问题与未决分歧**：自动提取 `OPEN-XX`（含 `[BLOCKING]` 标记）写入 `workflow_runs.open_questions_json`；满 3 轮仍未达成一致时，保留最终草稿并追加 `## 未决分歧` 章节交由人工拍板。
4. **人工验收闸门**：发布飞书云文档后进入 `调研待验收`，推送交互验收卡片，由人工选择「验收通过」「通过并启动研发」「打回返工」或「驳回」。

### 4.3 工作流二：SARA 双阶段研发闭环（`DevelopmentOrchestrator`）

- **Phase 0（仓库与隔离分支预置）**：`RepoProvisioner` 解析仓库地址，克隆至 `<workspace>/<runId>/.dev/<repo>`，强制检出 `feat/<runId>` 任务分支（严禁在 `main`/`master`/`develop` 上开发），并从 `18100–18199` 分配可体验预览端口；若缺少仓库地址则写入 `pending_dev_setups` 挂起等待用户补充。
- **Phase 1（Spec 冻结）**：`spec_writer ⇄ dev_reviewer`（≤ 3 轮），强校验 Spec 必须包含「验收标准与可体验环境产物」及任务分支契约；通过后冻结 `phase1-spec/spec-lock.md` 并持久化 `spec_sha256`，满 3 轮未决则创建 `arbitrations` 挂起人工仲裁。
- **Phase 2（编码自测与交付门禁）**：
  - `developer` 在隔离分支开发并输出结构化 `SelfTestHandoff` JSON；
  - 服务端 `verifySelfTestHandoff` 确定性核验：① `specVersion === specSha256`、② 分支非受保护分支且含 `runId`、③ 全部自测用例 `exitCode === 0`、④ 若需预览则拒绝 `localhost/127.0.0.1` 且执行真实 HTTP 探活；未通过直接打回 `developer` 返修且**不消耗**正式评审轮次；
  - 过门禁后由 `dev_reviewer` 在独立会话审查真实 `git diff` + `SelfTestHandoff` + 冻结 Spec；
  - 通过后由 `DevDeliveryGate` 执行分支守卫、自动提交未暂存变更、`git push -u origin feat/<runId>`，并幂等注入「验收交付四要素」（远程分支与推送状态、远程 Commit/分支链接、本地仓库路径、外部体验环境 URL），进入 `研发待验收`。

---

## 5. 飞书 6-Bot 通道与云文档工作空间规范

### 5.1 消息入口与路由

- **单进程 6-Bot 长连接**：`FeishuChannel` 通过 `@larksuiteoapi/node-sdk` 的 `WSClient` 建立 6 路长连接，对 `commander` 注册 `card.action.trigger` 并每 30 秒静默探测回调健康状态。
- **Owner 白名单与秒级 ACK**：优先按跨应用 `owner_union_id`（回退 `owner_open_id`）鉴权；入库 `inbox_events` 幂等去重后，在任何 LLM 调用前先回复原生 `Get` 表情。
- **确定性路由（`IntentRouter`）**：
  - 新消息先剥离 URL 与 `@mention` 再判定意图，避免 URL 中的 `fix`/`implement` 误触发研发流程；实质性请求默认走 `research`，显式开发动词走 `development`，条件组合句走 `research_then_development`。
  - 已绑定会话优先匹配显式指令（`验收通过`/`启动研发`/`打回返工`/`驳回`）> 待决仲裁 > 待澄清回复 > 方案修订。
- **非侵入式澄清（`IntentClarifier`）**：默认直接开工；仅在存在高影响架构/边界歧义时发起 ≤ 2 轮澄清（每题附推荐默认值），识别「直接开始/按默认开始」立即跳过，最终收敛为 `<intent-contract>`。
- **话题 Worker 群与 Feed 标签**：按阶段创建任务专属话题群并自动归入飞书标签组（`Super Agent | 方案`、`Super Agent | 研发`）。

### 5.2 飞书云文档工作空间规范

所有飞书文档资产统一归档于根目录 `feishu.drive_root_folder`（`Super Agent Workspace`，token `WlmhfoHxVlEP6pdbnpYcFZ6onee`，Owner 拥有 `full_access`，6 Bot 继承容器级 `edit`）：

```text
Super Agent Workspace/ (WlmhfoHxVlEP6pdbnpYcFZ6onee)
├── 00-工作台与规范/
│   ├── Super Agent 飞书云文档工作台与协作规范
│   ├── 架构设计/
│   └── 模板/
└── 10-任务/
    └── YYYY-MM/     ← 按项目编号 SA-YYYYMMDD-NNN 中的年月自动查找复用或创建
```

- **统一根目录与目录扩展约束**：本项目涉及的全部飞书文档必须限定在根目录 [Super Agent Workspace](https://my.feishu.cn/drive/folder/WlmhfoHxVlEP6pdbnpYcFZ6onee)（`WlmhfoHxVlEP6pdbnpYcFZ6onee`）下，严禁在根目录外（个人根目录或 Bot 私有根目录）散落建档；如遇到现有的一级子目录（`00-工作台与规范/`、`10-任务/`）无法满足的新业务场景，应先在该根目录下**审慎规划并新建同风格编号的新一级子目录**（例如 `20-xxx/`），再在对应子目录内开展文档工作。
- **统一标题契约**：`formatTaskDocTitle` 强制格式化为 `<项目编号> | 方案/spec/验收 | <项目标题>`（如 `SA-20261211-002 | 方案 | arXiv技术报告摘要与价值分析`）。
- **幂等目录与原地更新**：`LarkCliClient.ensureMonthlyTaskFolder` 先查询父目录复用已有 `10-任务` 与 `YYYY-MM` 子目录，缺失时通过 `drive +create-folder --folder-token` 创建；同一任务同类型文档在 `document_bindings` 唯一绑定 `file_token`，修订一律原地 `docs +update --command overwrite`。
- **媒体补传与权限兜底**：自动检测 XML/Markdown 并以任务工作目录作为 `cwd` 支持 `@./` 本地图片/画板；遇 Bot 媒体上传权限不足（`99991672`）时在同一 `document_id` 上切 `--as user` 补传，绝不重复建档；发布后自动调用 `drive +member-add` 以 `unionid` 为 Owner 授予 `full_access`。
- **单文档 FIFO 评论改稿**：`DocCommentEditService` 定时轮询已绑定文档未解决评论，过滤 Bot 自身回复与纯确认短语，按 `file_token` 进入 `KeyedSerialQueue` 串行调度对应 `author_role` Agent 改稿并回评摘要。

---

## 6. 持久化模型与崩溃恢复（`SqliteStore`）

使用 Node.js 22 内置 `node:sqlite` 开启 `WAL`、`foreign_keys = ON` 与 `busy_timeout = 5000`，共维护 **12 张表**：

| 表名 | 用途 |
|---|---|
| `workflow_runs` | 任务主表（主键 `SA-YYYYMMDD-NNN`，含 9 状态、阶段、文档 URL、仓库/分支、预览地址、`spec_sha256`、`open_questions_json`） |
| `workflow_status_transitions` | 全量状态与阶段变迁审计轨迹（来源、操作人、原因、元数据） |
| `inbox_events` | 飞书入站事件幂等去重表与线程历史回溯 |
| `outbox_messages` | 有序可靠发信队列（`idempotency_key`、`priority`、`depends_on_id` 顺序依赖与重试） |
| `channel_bindings` | `thread_a` 与 `worker_group` 会话绑定关系 |
| `document_bindings` | `run_id + doc_type` 与飞书 `file_token` 绑定及评论轮询游标 |
| `comment_handled` | 已处理文档评论去重记录 |
| `comment_edit_tasks` | 文档评论改稿任务队列（`queued` / `running` / `done` / `failed`） |
| `arbitrations` | 满 3 轮未决分歧的人工仲裁记录 |
| `pending_clarifications` | 开工前澄清状态与问答记录 |
| `pending_dev_setups` | 缺失目标仓库时的挂起状态 |
| `project_stage_reviews` | 阶段人工验收决策记录（`approve` / `rework` / `fail` / `override_approve` / `reopen` / `start_dev`） |

- **原子事务**：`transitionStageWithOutbox` 在单个 `BEGIN IMMEDIATE` 事务内同步完成状态更新、审计日志写入与 Outbox 消息入队。
- **崩溃恢复**：启动时调用 `getRecoverySnapshot()`，将异常中断的 `running` 评论改稿重置回 `queued` 重新消费，并自动续跑处于 `调研中`/`研发中` 且无挂起仲裁/配置的任务。

---

## 7. HTTP 控制面与 Web Dashboard

服务监听于 `server.host:server.port`（默认 `127.0.0.1:3080`），同时支持根路径与反向代理前缀 `server.base_path`（`/super-agent`）。

### 7.1 核心接口清单

| 方法与路径 | 说明 |
|---|---|
| `GET /`、`GET /dashboard` | 零依赖 Microsoft Metro 风格项目看板（4 维汇总磁贴 + 5 列 9 状态任务表 + URL 同步筛选 + 验收操作弹窗 + 飞书直达） |
| `GET /assets/banner.png`、`GET /assets/favicon.png` | 静态品牌资源（缺失时自动回退内置 SVG） |
| `GET /healthz` | 进程存活、RSS/Heap 内存、并发信号量、6-Bot 连接态与全部 Agent 状态摘要 |
| `GET /api/agents` | 只读查询全部 6 个常驻 Agent 单例快照（`status` / `harness` / `activeSessions` / `totalUsage` / `lastError` 等） |
| `GET /api/agents/:id` | 查询单个 Agent 快照 |
| `POST /api/agents/:id/abort` | 中止指定 `sessionId`（传入 `{"sessionId":"..."}`）或该角色全部活跃会话 |
| `POST /api/chat` | 按指定角色直接调用对应 Agent 单例对话 |
| `GET /api/skills` | 查询宿主机热重载 Skill 目录（支持 `?reload=1` 强制刷新） |
| `GET /api/dashboard/projects` | 按 `date` / `days` / `q` / `status` 查询看板汇总与项目 DTO |
| `POST /api/dashboard/projects/:runId/decision` | 触发阶段人工决策（`approve` / `rework` / `fail` / `override_approve` / `reopen` / `start_dev`） |
| `POST /api/dashboard/projects/:runId/open-feishu` | 通过 `lark-cli` 解析目标任务主串或话题群官方 AppLink |
| `GET / POST /api/workflows`、`GET /api/workflows/:runId`、`GET /api/workflows/:runId/transitions` | 工作流创建、详情、评审与状态变迁审计查询 |
| `GET /api/arbitrations`、`POST /api/arbitrations/:id/resolve` | 人工仲裁列表与裁决 |
| `GET /api/feishu/comment-edits`、`POST /api/feishu/documents/:fileToken/apply-comments` | 文档评论改稿队列查看与手动触发 |
| `POST /api/feishu/replay`、`GET /api/outbox` | 飞书事件回放测试与 Outbox 队列查询 |

---

## 8. 宿主机技能库、安全与部署

### 8.1 宿主机权威 Skill 目录（`HostSkillCatalog`）

- 只读扫描 `config.skills.host_skill_dirs`（`~/.agents/skills`、`~/.claude/skills`、`./skills`），自动跟随符号链接解析 `realPath`，TTL 15 秒热重载，单文件读取上限 64 KB，并防路径穿越。
- 默认预加载 `default_doc_skills`（`lark-doc`、`lark-whiteboard`），运行时绝不覆写权威 Skill 正文。

### 8.2 安全边界

- **零凭据入库**：仓库不含任何 API Key、App Secret 或 OAuth Token；运行时从外部 `0600` 配置文件读取：
  - 模型提供商凭据：`~/.config/ai/*.json`
  - 飞书 6-Bot 凭据：`~/.config/super-agent/feishu-bots.json`
- **最小权限工具隔离**：非 `developer` 角色默认 `allowWrite=false`、`allowShell=false`，只读预检工具 `run_readonly_cli` 通过白名单守卫 `isSafeReadOnlyCommand` 阻止任意命令与 shell 元字符注入，所有文件访问强制校验在 `workspaceRoot` 沙箱内。

### 8.3 部署与验证

- systemd 服务单元位于 [deploy/super-agent.service](../deploy/super-agent.service)，以 `node --max-old-space-size=768 dist/index.js` 常驻运行。
- 完整自动化测试位于 `tests/unit/` 与 `tests/e2e/`（28 项测试），覆盖 Agent 三层抽象与各 Harness、并发隔离与状态机、SQLite 原子事务与崩溃恢复、双工作流门禁、飞书路由与云文档归档，以及 HTTP 控制面与 Dashboard E2E。
