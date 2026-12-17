# Orca Newsroom（知讯）

面向开发者的开源个人全球资讯系统。支持多源聚合（RSS/Atom、简报、热榜、开发者动态）、早晚报智能编辑、重大事件零闲耗即时推送、事件时间线追踪、Obsidian 长期知识沉淀与跨设备单活冷迁移。

- **优先深度适配**：[Orca](https://orca.dev) 自定义 Bot + Codex + MCP + Obsidian
- **解耦与可扩展**：通过 `SourceAdapter`、`AgentRunner`、`DeliveryChannel`、`VaultSyncAdapter` 四大抽象解耦，内置 **Orca Home Chat**、**Telegram Bot**、**飞书 Webhook**、**通用 Webhook** 通道，以及 **Git** 与 **S3/R2/OSS 对象存储** 同步适配器。
- **跨设备单活冷迁移**：优先适配 Linux 与 macOS（Windows 兼容策略已预留）。运行账本集中在 Server PostgreSQL，本机 SQLite 仅作可重建检索缓存，Obsidian 仓库经私有 Git 仓库或对象存储同步。

## 核心能力与架构

- **Server 端（`apps/newsroom-server`）**：
  - 24/7 运行于任意 VPS 或本机 Docker（提供 `deploy/Dockerfile.server` 与双模 Docker Compose）。
  - 内置周期采集与截稿调度器（`NewsroomScheduler`），支持 Miniflux 增量/修订适配、Hacker News 官方 API、NewsNow、DailyHotApi、Follow Builders、AIHOT 与可选 iDaily Webhook。
  - 提供分级 Bearer Token 鉴权（只读查询 / 同步记账 / Webhook 隔离）、白名单快讯候选入队与同事实去重、跨设备单活租约。
- **Client 端（`apps/newsroom-mcp` + `apps/newsroom-archive`）**：
  - `newsroom-mcp` 提供 13 个只读工具（含 `get_pending_work`）和 3 个受控交接入口（`stage_edition_draft`、`stage_breaking_decision`、`propose_action`）。
  - `newsroom-archive`（CLI：`newsroom`）：原件与定稿校验归档、事件时间线引擎、本人指令原消息核验（Orca `agent read` + 手动兜底 `newsroom approve`）、可重建 SQLite FTS5 索引、离线 B 方案补报、Git / S3 同步与 Orca 一键引导（`newsroom bootstrap-orca`）。
- **主 Skill 与预设（`skills/newsroom` + `presets/zh-dev`）**：
  - 完整包含 8 个工作流（`workflows/`）、核实与分类规则（`rules/`）及输出模板（`templates/`）。
  - 中文程序员默认关注主题、阅读偏好、7 套 Obsidian 模板与示例 OPML，与核心代码完全解耦。

## 仓库结构

```text
orca-newsroom/
├── apps/
│   ├── newsroom-server/       # Fastify + PostgreSQL：定时采集、快照、账本与分级鉴权 API
│   ├── newsroom-mcp/          # Client 端 stdio MCP 服务（13 只读 + 3 受控交接）
│   └── newsroom-archive/      # Client 端归档、事件、核验、补报、同步与 `newsroom` CLI
├── packages/
│   ├── contracts/             # 四大核心抽象接口与领域模型
│   ├── core/                  # frontmatter 解析、NFC 路径清洗、FTS5 索引、Staging 与分段器
│   └── client-sdk/            # Server HTTP API 强类型客户端
├── adapters/
│   ├── sources/               # 可插拔信源适配器（Miniflux / HN / NewsNow / DailyHot / Follow Builders / AIHOT）
│   ├── channels/              # 投递通道适配器（Orca Home Chat / Telegram / 飞书 / 通用 Webhook）
│   └── vault-sync/            # 仓库同步适配器（Git / S3 兼容对象存储）
├── skills/newsroom/           # 主编辑与核实 Skill（workflows / rules / templates）
├── presets/zh-dev/            # 中文程序员默认预设、7 套 Obsidian 模板与 feeds.opml
├── deploy/                    # 生产多阶段 Dockerfile、单机一体化与云端分离式 Compose
├── config/                    # 声明式配置模板（newsroom.example.toml）
└── docs/                      # 设计方案、工程架构与跨设备冷迁移指南
```

## 快速开始

### 1. 开发与测试验证

前置要求：Node.js `>= 22`、pnpm `>= 10`。

```bash
pnpm install
pnpm build
pnpm typecheck
pnpm test
pnpm newsroom --help
```

### 2. 部署 Server 端（Docker Compose）

- **单机一体化**：进入 `deploy/single-host/`，复制 `.env.example` 为 `.env` 并修改密码与 Token，执行 `docker compose up -d`（如需内置热榜容器，加 `--profile hotboards`）。
- **云端独立 Server**：进入 `deploy/split-server/`，复制 `.env.example` 为 `.env`，配合 `Caddyfile.example` 暴露 HTTPS 后执行 `docker compose up -d`。

### 3. 初始化本机与引导 Orca Bot

在项目根目录执行。首次使用时准备专用 Vault、独立的只读与同步凭据，并在 Orca 中为目标 Bot 配置 `skills/newsroom`。CLI 和 MCP 共用 `config/newsroom.toml`，也可通过 `--config` 或 `NEWSROOM_CONFIG` 指定文件。相对数据目录和 Vault 路径以配置文件所在目录为基准。

```bash
# 1. 本机 Server 示例。已有配置时保留原文件
cp -n config/newsroom.example.toml config/newsroom.toml
pnpm newsroom init --vault ~/Documents/NewsroomVault --server http://127.0.0.1:8787 --claim
pnpm newsroom doctor

# 2. 预览绑定和三项日程。仅首次创建时应用
pnpm newsroom bootstrap-orca
pnpm newsroom bootstrap-orca --apply

# 3. 同步原件和归档，查看积压
pnpm newsroom sync
pnpm newsroom backfill
```

**已有安装升级**。更新依赖并重新构建，启动 Server 时确认已应用 `001_initial_schema.sql`。对照 `bootstrap-orca` 预览更新已有工具绑定、日程和 Bot Skill。重复执行 `--apply` 会尝试创建新日程。MCP 只使用读取凭据。运行预检的进程还需要同步凭据和所选通道、仓库的访问权限。

### 4. 出刊与补报

- **日常运行**。早晚报用 `check-primary` 核对主机。每两分钟的快讯预检运行 `check-breaking --process`，处理暂存稿、快讯和回执。只有核实候选、补编或输出补报需要模型时才返回 0。可用 `pnpm newsroom process` 手动执行同一轮处理。单独运行 `check-breaking` 只查询候选。
- **确认送达**。Orca 使用 Home Chat，Bot 原样输出工具返回的 `chatCopy`，包含末行标识。归档程序从最近 100 条记录中核对完整助手消息。外部通道逐段确认，明确失败时下次从失败段续发。送达后账本写入失败只重试记账。
- **离线恢复**。`pnpm newsroom backfill --apply` 启动补报。缺稿保留待办，补齐后单期发全文，多期发一份汇总。旧版本已经误标送达的历史期次需先核对原始回执，升级不会自动重发。
- **异常处理**。`process` 返回的 `blocked` 列出需核对的期次，可用 `sync --edition <期次>` 查看冲突。外部通道返回 `unknown` 时先按 `reference` 和 `segment` 查收。确认收到该段后用 `process --confirm-sent <key>`，确认未收到才用 `process --retry-unknown <key>`。Orca 的 `awaiting_chat` 表示仍在等待完整消息，核实确实缺失后可用同一重试命令请求重新输出。
- **手动同步**。`sync` 归档并为下一轮处理保留交接记录。`sync --local` 只处理本机稿件与索引，保留待上报的暂存稿。线上同步会按配置执行 Git 或 S3 同步，Git 模式要求 Vault 自身是独立仓库。

### 5. 通道和对象存储

在 TOML 中选择适配器，通过受保护的环境变量或系统凭据库提供对应配置。

| 配置 | 运行条件 |
|---|---|
| `channel.adapter = "orca-chat"` | 指定 `channel.orca.bot_name` 和 `runs_in = "new"`（推荐，独立会话出刊并经 `--results-to chat` 回传 Home Chat）或 `"chat"`，预检进程能回读该 Bot 的 Home Chat 与自动化运行记录 |
| `telegram` | `NEWSROOM_TELEGRAM_BOT_TOKEN`、`NEWSROOM_TELEGRAM_CHAT_ID`，按纯文本分段 |
| `feishu` | `NEWSROOM_FEISHU_WEBHOOK_URL`，核对飞书响应码 |
| `webhook` | `NEWSROOM_DELIVERY_WEBHOOK_URL`，可选 `NEWSROOM_DELIVERY_WEBHOOK_TOKEN`。接收端返回 HTTP 2xx 确认，JSON 中 `ok` 或 `success` 为 false 表示拒收 |
| `vault.sync.adapter = "s3"` | AWS SDK 默认凭据链和 `NEWSROOM_S3_BUCKET`。可设 `NEWSROOM_S3_REGION`、`NEWSROOM_S3_ENDPOINT`、`NEWSROOM_S3_PREFIX`、`NEWSROOM_S3_PATH_STYLE=true` |

S3 模式用 `sync` 增量上传 Markdown。新机先将 Vault 指向空目录，执行 `init --restore --claim`，核对恢复结果后再运行 `sync`。恢复检测到同名不同内容时保留本机文件并中止。详见[迁移指南](./docs/migration-guide.md)。

## 文档

- 产品与总体架构方案：[docs/orca-news.md](./docs/orca-news.md)
- 工程架构、实测边界与实机验收清单：[docs/implementation-plan.md](./docs/implementation-plan.md)
- 跨设备单活冷迁移与恢复指南：[docs/migration-guide.md](./docs/migration-guide.md)

## 开源协议

[MIT](./LICENSE)
