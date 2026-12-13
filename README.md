# Orca Newsroom（知讯）

面向开发者的开源个人全球资讯系统。支持多源聚合（RSS/Atom、简报、热榜、开发者动态）、早晚报智能编辑、重大事件即时推送、事件时间线追踪、Obsidian 长期知识沉淀与跨设备单活冷迁移。

- **优先深度适配**：[Orca](https://orca.dev) 自定义 Bot + Codex + MCP + Obsidian
- **不强绑定**：通过 `SourceAdapter`、`AgentRunner`、`DeliveryChannel`、`VaultSyncAdapter` 四大抽象解耦，未来可扩展 Telegram / 飞书 / Discord 等通道、对象存储同步或其他 MCP 客户端。
- **跨设备复制**：采用**单活冷迁移**（Linux / macOS 优先，Windows 后续适配）。运行账本集中在 Server PostgreSQL，本机 SQLite 仅作可重建检索缓存，Obsidian 仓库默认经私有 Git 仓库同步。

## 架构概览

- **Server 端（`apps/newsroom-server`）**：24/7 运行于任意 VPS 或本机 Docker。负责 Miniflux 适配、可插拔信源采集、简报收件、早晚全量榜单快照、白名单快讯候选打标、期次清单冻结与跨设备运行账本（PostgreSQL）。
- **Client 端（`apps/newsroom-mcp` + `apps/newsroom-archive`）**：
  - `newsroom-mcp`：stdio MCP 服务，提供 12 个纯只读检索工具 + 2 个无直接写盘边界的受控交接入口（`stage_edition_draft` / `propose_action`）。
  - `newsroom-archive`（CLI：`newsroom`）：原件同步、定稿校验归档、本人指令原消息核验、可重建 SQLite FTS 索引、Git 同步与 Orca 一键引导（`newsroom bootstrap-orca`）。
- **主 Skill 与预设（`skills/newsroom` + `presets/zh-dev`）**：编辑与核实工作流、中文程序员默认模板与示例 OPML，与核心代码解耦。

## 仓库结构

```text
orca-newsroom/
├── apps/
│   ├── newsroom-server/       # Server 端 API、信源调度、快照与运行账本
│   ├── newsroom-mcp/          # Client 端 stdio MCP 服务
│   └── newsroom-archive/      # Client 端归档、同步、核验与 `newsroom` CLI
├── packages/
│   ├── contracts/             # 四大抽象接口与统一领域模型
│   ├── core/                  # frontmatter 解析、NFC 路径清洗、期次与榜单对比
│   └── client-sdk/            # Server HTTP API 强类型客户端
├── adapters/
│   ├── sources/               # 可插拔信源适配器
│   ├── channels/              # 投递通道适配器（首期 Orca Home Chat）
│   └── vault-sync/            # 仓库同步适配器（首期 Git，预留对象存储）
├── skills/newsroom/           # 自研编辑与核实主 Skill
├── presets/zh-dev/            # 中文程序员默认预设与模板
├── deploy/                    # 单机一体化 / 云端 Server 分离式 Docker Compose
├── config/                    # 声明式配置模板（newsroom.example.toml）
└── docs/                      # 设计方案与分阶段实施计划
```

## 快速开始（开发与测试）

前置要求：Node.js `>= 22`、pnpm `>= 10`。

```bash
# 安装依赖
pnpm install

# 类型检查、构建与测试
pnpm typecheck
pnpm build
pnpm test

# 查看 CLI 帮助
pnpm newsroom --help
```

复制声明式配置模板（注意：`config/newsroom.toml` 与 `.env` 已加入 `.gitignore`，切勿提交真实凭据）：

```bash
cp config/newsroom.example.toml config/newsroom.toml
```

## 设计与计划文档

- 产品与架构总设计方案：[docs/orca-news.md](./docs/orca-news.md)
- 实施计划、Orca 实测结论与 Stage 0–3 路线图：[docs/implementation-plan.md](./docs/implementation-plan.md)

## 开源协议

[MIT](./LICENSE)
