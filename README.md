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
  - `newsroom-mcp`：stdio MCP 服务，提供 12 个纯只读检索工具 + 2 个无直接写盘权限的受控交接入口（`stage_edition_draft` / `propose_action`）。
  - `newsroom-archive`（CLI：`newsroom`）：原件与定稿校验归档、事件时间线引擎、本人指令原消息核验（Orca `agent read` + 手动兜底 `newsroom approve`）、可重建 SQLite FTS5 索引、离线 B 方案补报、Git / S3 同步与 Orca 一键引导（`newsroom bootstrap-orca`）。
- **主 Skill 与预设（`skills/newsroom` + `presets/zh-dev`）**：
  - 完整包含 8 个工作流（`workflows/`）、核实与分类规则（`rules/`）及输出模板（`templates/`）。
  - 中文程序员默认关注主题、阅读偏好、7 套 Obsidian 模板与示例 OPML，与核心代码完全解耦。

## 仓库结构

```text
orca-newsroom/
├── apps/
│   ├── newsroom-server/       # Fastify + PostgreSQL：定时采集、快照、账本与分级鉴权 API
│   ├── newsroom-mcp/          # Client 端 stdio MCP 服务（12 只读 + 2 受控交接）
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
pnpm typecheck
pnpm build
pnpm test
pnpm newsroom --help
```

### 2. 部署 Server 端（Docker Compose）

- **单机一体化**：进入 `deploy/single-host/`，复制 `.env.example` 为 `.env` 并修改密码与 Token，执行 `docker compose up -d`（如需内置热榜容器，加 `--profile hotboards`）。
- **云端独立 Server**：进入 `deploy/split-server/`，复制 `.env.example` 为 `.env`，配合 `Caddyfile.example` 暴露 HTTPS 后执行 `docker compose up -d`。

### 3. 初始化本机与引导 Orca Bot

```bash
# 1. 复制配置并初始化专用 Obsidian 仓库与单活租约
cp config/newsroom.example.toml config/newsroom.toml
pnpm newsroom init --vault ~/Documents/NewsroomVault --server https://<your-server> --claim

# 2. 预览并应用 Orca Bot 工具绑定与早晚报/快讯日程
pnpm newsroom bootstrap-orca
pnpm newsroom bootstrap-orca --apply

# 3. 环境自检与首次同步
pnpm newsroom doctor
pnpm newsroom sync
```

## 文档

- 产品与总体架构方案：[docs/orca-news.md](./docs/orca-news.md)
- 工程架构、实测边界与实机验收清单：[docs/implementation-plan.md](./docs/implementation-plan.md)
- 跨设备单活冷迁移与恢复指南：[docs/migration-guide.md](./docs/migration-guide.md)

## 开源协议

[MIT](./LICENSE)
