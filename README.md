# Super Agent (v2.0 — Personal Multi-Agent Collaboration Workbench)

Zero-heavy-framework TypeScript ESM multi-agent workbench built on `node:http` and Node.js 22+ built-in `node:sqlite` (WAL), engineered for a **2 Core / 8 GB RAM** Ubuntu host with strict **≤ 2 GB RAM** runtime budget.

## Architecture

- **Three-Layer Decoupled Core**:
  - `AgentBackend / AgentLoop` (`src/backends/`, `src/runtime/`): Unified multi-harness abstraction supporting `agy_cli` (Gemini 4 Hydrogen / Neon / Carbon), `claude_cli` (short-lived Claude Code subprocesses with `~/.config/ai/*.json`), and `direct_http` (Anthropic/OpenAI SSE streaming with idle-timeout reset, hard timeout cap, length-truncation continuation, and base64 multimodal input).
  - `SqliteStore` (`src/store/sqlite-store.ts`): 11 WAL-mode tables (`workflow_runs`, `arbitrations`, `inbox_events`, `outbox_messages`, `channel_bindings`, `document_bindings`, `comment_handled`, `pending_dev_setups`, `comment_edit_tasks`, `project_stage_reviews`, `pending_clarifications`) with atomic stage+outbox transactions and crash recovery.
  - `FeishuChannel` (`src/channels/feishu/`): Single-process 6-Bot `@larksuiteoapi/node-sdk` WSClient long connection (`im.message.receive_v1` + `commander` `card.action.trigger` with 30s silent probe) + short-lived `lark-cli` document/whiteboard publishing (XML/Markdown auto-detection, `@./` `cwd` passthrough, in-place `--as user` media fallback on `99991672`, and per-document FIFO serial comment editing).
- **Dual Collaboration Workflows** (`src/collaboration/`):
  - **Research Workflow**: `planner ⇄ plan_reviewer` (≤ 3 rounds) with mandatory tool-trace hard-evidence audit, disk checkpoints, `OPEN-XX` extraction, and explicit `## 未决分歧` preservation when unresolved.
  - **SARA 2-Phase Development Workflow**: `spec_writer ⇄ dev_reviewer` (frozen `spec-lock.md` SHA-256) → `developer ⇄ SelfTestHandoff Gate ⇄ dev_reviewer` → deterministic Git branch guard (`feat/<runId>`), auto-commit & push, and 4-element acceptance delivery injection.
- **Zero-Dependency Web Dashboard** (`src/server/`):
  - 6-column, 9-state project board with URL-synced filters (`?date=&q=&status=`), stage acceptance gate buttons, and built-in SVG fallback for `assets/web/banner.png` & `assets/web/favicon.png`.

## Commands

```bash
npm run typecheck
npm run lint
npm run build
npm test
npm run test:e2e
npm start
```

## Security

No API keys, App Secrets, or OAuth tokens are stored in this repository. Runtime reads:
- Model provider credentials from `~/.config/ai/*.json`
- Feishu 6-Bot credentials from `~/.config/super-agent/feishu-bots.json` (`0600`)
- Authoritative host skills read-only from `~/.agents/skills`, `~/.claude/skills`, and `./skills` (15s hot reload).
