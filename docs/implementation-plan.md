---
title: Orca Newsroom（知讯）工程架构与部署验收清单
date: 2026-12-13
status: 已完成代码基线
tags:
  - 工程架构
  - 部署验收
  - 开源/orca-newsroom
---

# Orca Newsroom（知讯）工程架构与部署验收清单

本文档配合总体设计方案 [orca-news.md](./orca-news.md) 与冷迁移指南 [migration-guide.md](./migration-guide.md) 使用，汇总 **Orca `1.4.309` 能力实测结论、Monorepo 模块清单、跨设备数据分层与生产部署验收项**。

---

## 1. Orca `1.4.309` 能力边界实测结论

已对本机 Orca `1.4.309` 运行时、CLI 命令与版本匹配规范完成只读核验（未创建或修改任何临时 Bot、自动化或用户数据）：

| 核验项 | 实测结论 | 系统架构落点 |
|---|---|---|
| Home Chat 连续直出与多段投递 | `--runs-in new --results-to chat` 的结果便笺路径上限 8,000 UTF-16 代码单元且仅留最后一条；`--runs-in chat` 在 Bot Home Chat 直接执行并保持完整上下文连续。`orca bot reply` 适用于 Slack / GitHub / Linear 事件线程 | **Orca 通道**：采用 `--bot <name> --runs-in chat` 直出 Home Chat，Bot 交接定稿后完整输出工具返回的 `chatCopy`，下一轮归档并回读核实。<br>**多通道抽象**：Telegram / 飞书 / Webhook 通过 `segmentMarkdownForChannel` 主动分段投递 |
| 2 分钟快讯零闲耗唤醒 | `orca automations create` 原生支持 `--trigger "*/2 * * * *"` + `--precheck <command>` + `--precheck-timeout <seconds>`；退出非 0 直接记为 `skipped_precheck`，零模型调用 | Server 端白名单硬规则入队候选；Orca 定时执行 `--precheck "node .../cli.js check-breaking --process"`，执行归档与回执核对，需核实候选、补编或输出补报时返回 `0` 唤醒 Bot |
| 本人指令独立核验闭环 | `orca bot chats --bot <name> --json` 可定位 Home Chat；`orca agent read <id> --limit <n> --json` 可只读获取完整 `role: "user"` 原始消息 | `newsroom-mcp` 仅开放受控提案 `propose_action`；`newsroom-archive` 独立回读真实 `user` 消息核验后落盘（非 Orca 通道降级为 `newsroom approve`） |
| 跨设备一键重建 Orca 集成 | Orca CLI 原生支持 `orca bot tools add` 与 `orca automations create` | `newsroom bootstrap-orca` 支持 dry-run 预览与一键重建 MCP 绑定和日程 |

---

## 2. 开源 Monorepo 模块清单

统一命名：`orca-newsroom`（仓库） / `newsroom-server` / `newsroom-mcp` / `newsroom-archive`（CLI：`newsroom`） / `newsroom` Skill；环境变量前缀统一为 `NEWSROOM_*`。

```text
orca-newsroom/
├── README.md
├── LICENSE
├── pnpm-workspace.yaml
├── package.json
├── tsconfig.base.json
├── .dockerignore
├── docs/
│   ├── orca-news.md                 # 产品、内容规范与总体架构设计
│   ├── implementation-plan.md       # 本工程架构与部署验收清单
│   └── migration-guide.md           # 跨设备单活冷迁移与备份恢复指南
├── packages/
│   ├── contracts/                   # SourceAdapter / DeliveryChannel / AgentRunner / VaultSyncAdapter 接口与模型
│   ├── core/                        # frontmatter、NFC 路径清洗、榜单 diff、FTS5 索引、Staging、快讯过滤与分段器
│   └── client-sdk/                  # Server HTTP API 强类型客户端（分级 Token 认证）
├── adapters/
│   ├── sources/                     # Miniflux / HN API / NewsNow / DailyHotApi / Follow Builders / AIHOT
│   ├── channels/                    # Orca Home Chat / Telegram Bot / 飞书 Webhook / 通用 Webhook
│   └── vault-sync/                  # Git 同步 / S3 兼容对象存储同步（S3 / R2 / OSS）
├── apps/
│   ├── newsroom-server/             # Fastify + PostgreSQL：定时采集与截稿调度、快照、账本、快讯去重与 API
│   ├── newsroom-mcp/                # stdio MCP 服务：13 只读工具 + 3 受控交接工具
│   └── newsroom-archive/            # 归档引擎、事件时间线、原消息核验、B 方案补报与 `newsroom` CLI
├── skills/
│   └── newsroom/                    # 主 Skill（SKILL.md + 8 个 workflows/ + 2 个 rules/ + 2 个 templates/）
├── presets/
│   └── zh-dev/                      # 中文程序员默认关注/偏好、7 套 Obsidian 模板与 feeds.opml
├── deploy/
│   ├── Dockerfile.server            # 生产多阶段非 root 镜像
│   ├── single-host/                 # 全本机一体化 Docker Compose
│   └── split-server/                # 云端 Server 独立部署 Compose + Caddyfile.example
└── config/
    └── newsroom.example.toml        # 声明式配置模板
```

---

## 3. 跨设备单活冷迁移与数据分层

### 3.1 Server 端 PostgreSQL 核心账本（`newsroom` Schema，与 Miniflux `public` 隔离）

- `client_leases`：单活主力机租约（`client_id`、`hostname`、`os`、`claimed_at`、`last_heartbeat_at`）。
- `source_states` 记录最近成功时间和错误信息。
- `article_cursors` 保存每个适配器已完成入库的游标，分别处理新增分页和近期修订。
- `articles`：候选文章与内容修订追踪（按 `source_adapter + external_id` 唯一）。
- `editions`：期次清单、定稿 SHA-256、`archive_status`、`delivery_status`、`delivery_mode`。
- `ranking_snapshots`：早晚全量榜单快照及缓存/上游限量标记。
- `briefs`：原始简报原件、修订版本与 `synced_at` 同步回执。
- `breaking_candidates` & `breaking_deliveries`：白名单快讯候选队列与同事实去重账本。
- `preference_revisions`：偏好与关注主题版本号及变更摘要。

### 3.2 Client 端数据层（Linux / macOS）

- **Obsidian 资讯仓库**：强制 **Unicode NFC 规范化** 与跨平台文件名清洗，默认经私有 Git 仓库或 S3 兼容对象存储跨机同步。
- 仓库外 `data_dir` 中的 `fts-cache.sqlite` 可由 Vault 重建，`archive-lock.sqlite` 用于进程互斥。迁移前需处理完 `staging/` 中的定稿、提案、核实结果和在途分段回执。

---

## 4. 交付完成度与实机部署验收清单

### 4.1 已完成并随仓库交付的能力

- [x] 核心包（`contracts` / `core` / `client-sdk`）与 3 类适配器（`sources` / `channels` / `vault-sync`）
- [x] `newsroom-server`：PostgreSQL 迁移、分级 Token 鉴权、内置采集与截稿调度器、生产多阶段 Dockerfile、单机与云端双模 Compose
- [x] `newsroom-mcp`：13 个只读工具，包含 `get_pending_work`。受控交接使用 `stage_edition_draft`、`stage_breaking_decision` 和 `propose_action`
- [x] `newsroom-archive`：Vault 骨架初始化与归档、事件时间线引擎、Orca 原消息防注入核验、`newsroom approve`、离线 B 方案补报与 `newsroom` CLI
- [x] `skills/newsroom`（8 workflows / 2 rules / 2 templates）与 `presets/zh-dev`（7 套 Obsidian 模板 + OPML）
- [x] 全仓构建、严格类型检查、自动化回归与隔离联测。临时 PostgreSQL 验证了 150 条分页、空稿补编、自动归档、快讯和补报回执。Webhook 与 S3 使用本机测试端点。

### 4.2 上线部署实机验收项（目标主机环境执行）

- [ ] 拉起 `deploy/single-host/` 或 `deploy/split-server/`，确认 Miniflux `CLEANUP_ARCHIVE_*_DAYS=-1` 生效且新增订阅旧文不误入当期早报。
- [ ] 在主力机执行 `newsroom init --claim`、`newsroom bootstrap-orca --apply` 与 `newsroom doctor` 全绿通过。
- [ ] 在真实 Orca Home Chat 跑通完整早晚报（含超 8,000 字符稿件无截断与早晚同口径榜单差值）。
- [ ] 在目标通道检查真实回执和分段续发。S3 部署需用专用前缀验证增量上传与空目录恢复。
- [ ] 在第二台 Linux 或 macOS 主机按 [migration-guide.md](./migration-guide.md) 完成冷迁移恢复演练。
