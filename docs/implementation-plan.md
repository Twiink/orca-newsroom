---
title: Orca Newsroom（知讯）实施计划与分阶段路线图
date: 2026-12-13
status: 定稿待执行
tags:
  - 实施计划
  - 路线图
  - 开源/orca-newsroom
---

# Orca Newsroom（知讯）实施计划与分阶段路线图

本文档配合产品与架构总设计方案 [orca-news.md](./orca-news.md) 使用，落地为可直接开工的 **Monorepo 工程蓝图、Orca `1.4.309` 能力实测结论、跨设备单活冷迁移方案与 Stage 0–3 实施路线图**。

---

## 1. Stage 0 实测结论（Orca `1.4.309`，零痕迹只读核验）

在正式写代码前，已对本机 Orca `1.4.309` 运行时、CLI 命令与版本匹配规范完成只读核验（未创建或修改任何临时 Bot、自动化或用户数据）：

| 待验证项 | 实测结果 | 最终架构落点 |
|---|---|---|
| 长文截断与多段投递 | `--runs-in new --results-to chat` 会经过结果便笺（Note）路径，只保留最后一条且上限 8,000 UTF-16 代码单元；并发同轮还可能丢失结果回传。此外，`orca bot reply` 仅限 Slack / GitHub / Linear 事件线程，CLI 不提供“不唤醒模型、静默以 Bot 身份向 Home Chat 发消息”的接口 | **Orca 通道**：早晚报自动化采用 `--bot <name> --runs-in chat` 直达 Home Chat（绕开结果便笺截断），并由 Bot 调用受控工具 `stage_edition_draft` 将完整定稿交由 `newsroom-archive` 校验归档与记账。<br>**多通道抽象**：`DeliveryChannel` 保留主动分段投递与回执机制，供后续 Telegram / 飞书 / Discord 等通道使用 |
| 2 分钟快讯零闲耗唤醒 | `orca automations create` 原生支持 `--trigger "*/2 * * * *"` + `--precheck <command>` + `--precheck-timeout <seconds>`；退出非 0 直接记为 `skipped_precheck`，零模型消耗 | Server 端按白名单硬规则标记高优先级候选，本机 Orca 定时调用 `--precheck "newsroom-archive check-breaking"`，仅在有新候选时唤醒 Bot 核实 |
| 本人指令独立核验闭环 | `orca bot chats --bot <name> --json` 可定位 Bot Home Chat；`orca agent read <orcaSessionId> --limit <n> --json` 可只读获取完整 `role: "user"` 原始消息（实测 4,300+ 字符无截断） | `newsroom-mcp` 保持零直接写 Obsidian 边界，提供极窄提案入口 `propose_action`；`newsroom-archive` 独立回读原始 `user` 消息核验本人意图后才落盘（非 Orca 通道降级为 `newsroom approve <id>`） |
| 跨设备一键重建 Orca 集成 | Orca CLI 原生支持 `orca bot tools add <cmd> --name newsroom --bot <name>` 与 `orca automations create --bot <name> ...` | `newsroom bootstrap-orca` 可在换机后声明式一键重建 MCP 工具绑定与早晚报/快讯定时任务 |

---

## 2. 开源 Monorepo 目录蓝图

统一命名：`orca-newsroom`（仓库） / `newsroom-server` / `newsroom-mcp` / `newsroom-archive`（CLI：`newsroom`） / `newsroom` Skill；环境变量前缀统一为 `NEWSROOM_*`。

```text
orca-newsroom/
├── README.md
├── LICENSE
├── pnpm-workspace.yaml
├── package.json
├── tsconfig.base.json
├── docs/
│   ├── orca-news.md                 # 产品、内容规范与总体架构设计
│   ├── implementation-plan.md       # 本实施计划与分阶段路线图
│   └── migration-guide.md           # 跨设备单活冷迁移与备份恢复指南（Stage 2 补齐）
├── packages/
│   ├── core/                        # 共享领域模型、frontmatter 解析、NFC 路径清洗、榜单 diff
│   ├── contracts/                   # SourceAdapter / DeliveryChannel / AgentRunner / VaultSyncAdapter 接口定义
│   └── client-sdk/                  # Server HTTP API 强类型客户端（分级 Token 认证）
├── apps/
│   ├── newsroom-server/             # Fastify + PostgreSQL：信源适配、简报/榜单快照、期次清单、运行账本与租约
│   ├── newsroom-mcp/                # stdio MCP 服务：12 只读工具 + 2 受控交接工具（stage_edition_draft / propose_action）
│   └── newsroom-archive/            # 本地归档守护、原消息核验、SQLite FTS 缓存、Git 同步与统一 CLI (`newsroom`)
├── adapters/
│   ├── sources/                     # 可插拔信源适配器（miniflux / newsnow / dailyhot / hn / follow-builders / aihot / idaily）
│   ├── channels/                    # DeliveryChannel 实现（orca-chat 为首期默认；后续 telegram / feishu / webhook）
│   └── vault-sync/                  # VaultSyncAdapter 实现（git 为首期默认；预留 s3-compatible 对象存储）
├── skills/
│   └── newsroom/                    # 自研主 Skill（SKILL.md + workflows/ + rules/ + templates/）
├── presets/
│   └── zh-dev/                      # 中文程序员默认预设（Obsidian 99-模板、默认关注/偏好、示例 OPML）
├── deploy/
│   ├── single-host/                 # 全本机一体化 Docker Compose（Miniflux + PG + NewsNow + DailyHotApi + newsroom-server）
│   └── split-server/                # 云端 Server 独立部署 Compose + 反代示例（不含个人域名）
└── config/
    └── newsroom.example.toml        # 声明式配置模板（绝不提交真实凭据或个人路径）
```

---

## 3. 跨设备单活冷迁移与数据分层设计

### 3.1 Server 端 PostgreSQL 核心账本（与 Miniflux 数据分库/分 Schema 隔离）

所有不可丢弃的运行事实集中在 Server 端，保证换机/重装不丢进度、不重复发报：

- `client_leases`：单活主力机租约（`client_id`、`hostname`、`os`、`claimed_at`、`last_heartbeat_at`）。新机 `newsroom init --claim` 接管时刷新租约，旧机心跳发现租约变更自动进入只读安全模式并提醒停用日程。
- `editions`：期次主表（`edition_id`、`edition_type`、`window_start`、`window_end`、`manifest_json`、`draft_sha256`、`archive_status`、`delivery_status`、`delivery_mode`、`finalized_at`、`published_at`）。
- `briefs`：原始简报与修订原件（`source`、`channel`、`issue_id`、`revision`、`content_hash`、`raw_markdown`、`received_at`、`synced_at`）。
- `ranking_snapshots`：早晚全量榜单快照（`snapshot_id`、`edition_id`、`board_id`、`adapter`、`captured_at`、`upstream_updated_at`、`is_cached`、`coverage`、`items_json`、`error_reason`）。
- `breaking_candidates` & `breaking_deliveries`：高优先级快讯候选与已推事实去重账本（按 `event_id` + `fact_hash` 去重）。
- `preference_revisions`：偏好与关注主题版本号、生效时间及变更摘要（仅记录结构化规则版本，不上传个人隐私批注正文）。

### 3.2 Client 端本机数据与同步策略（Linux / macOS 优先）

- **Obsidian 仓库（私有 Git 同步）**：
  - 所有自动生成的文件路径强制执行 **Unicode NFC 规范化** + 跨平台非法字符清洗，杜绝 macOS（NFD）与 Linux（NFC）之间的 Git 幽灵冲突。
  - `newsroom-archive` 写入采用“临时文件 → 校验 → 原子替换”，按期次或操作批做幂等 Git commit & push（配置 `core.precomposeUnicode = true` 与 `core.quotepath = false`）。
  - 所有同步动作经 `VaultSyncAdapter` 抽象，后续增加 S3 / R2 / OSS 对象存储同步无需改动归档核心逻辑。
- **本机 SQLite（纯可重建缓存）**：
  - 仅存放本地 Markdown 全文检索索引（FTS5）与待审 Staging 临时队列。
  - **换机无需拷贝 SQLite**：新机拉取 Git 仓库后运行 `newsroom sync --rebuild-index` 自动重建全部本地索引。

### 3.3 一键跨设备复制流程（单活冷迁移）

在第二台 Linux 或 macOS 机器上复原整套环境的目标步骤：

1. 克隆开源代码仓库 `orca-newsroom` 并构建安装 `newsroom` CLI。
2. 克隆你的私有 Obsidian 资讯 Git 仓库到任意本机路径。
3. 执行 `newsroom init --claim`：
   - 交互填入 Server 地址、分级凭据（写入系统 Keychain / `libsecret` 或 0600 受限凭据文件）、Obsidian 仓库路径与 Git 远端。
   - 向 Server 声明新主力机租约并自动拉取最新运行账本。
   - 重建本机 SQLite FTS 检索索引。
4. 执行 `newsroom bootstrap-orca --bot <BotName>`：
   - 自动安装/链接 `newsroom` Skill。
   - 自动执行 `orca bot tools add` 绑定 `newsroom-mcp`。
   - 自动执行 `orca automations create` 重建早报（09:00）、晚报（21:00）及 2 分钟快讯（`--precheck`）任务。
5. 执行 `newsroom doctor`：逐项核对 Server 连通性、凭据权限、Git 同步状态、NFC 规范化、FTS 索引、Orca CLI 与自动化就绪状态。

---

## 4. 分阶段实施路线图（Stage 0 → Stage 3）

### Stage 0：平台边界核验（已完成）
- [x] 本机 Orca `1.4.309` 自动化、Bot、MCP 绑定、会话回读与 `--precheck` 实测（零痕迹只读验证）。
- [x] 明确开源解耦、单活冷迁移、统一命名与架构定稿（[orca-news.md](./orca-news.md) 与本文档）。

### Stage 1：MVP 核心闭环（先跑通第一份可信赖的早晚报）
**目标**：一键部署 Server + 本机 Orca 每天准点产出早晚报、归档完整 Obsidian 笔记并自动 Git 同步。

1. **工程脚手架与共享包**
   - 初始化 pnpm Monorepo、TypeScript 严格配置、Vitest 测试框架、ESLint/Prettier、CI 工作流。
   - 实现 `packages/core`（frontmatter 读写、NFC 路径规范化、安全文件名清洗、URL 规范化、榜单 diff 算法）与 `packages/contracts`（四大抽象接口）。
2. **Server 端基础服务（`apps/newsroom-server` + `deploy/`）**
   - 提供 `deploy/single-host/` 与 `deploy/split-server/` Docker Compose（Miniflux + PostgreSQL + 可选 NewsNow / DailyHotApi + `newsroom-server`；Miniflux 默认关闭自动清理 `CLEANUP_ARCHIVE_*_DAYS=-1`）。
   - 实现数据库迁移与核心表（`editions`、`ranking_snapshots`、`briefs`、`client_leases`）。
   - 实现首批 `SourceAdapter`：Miniflux 增量/修订适配、HN 官方 API、NewsNow / DailyHotApi 榜单采样、Follow Builders 转换器、AIHOT RSS/日报适配器（iDaily Webhook 列为可选开关）。
   - 实现分级 Token 鉴权（只读查询 Token vs 同步/账本 Token）与期次清单冻结任务（08:00/08:45、20:00/20:45）。
3. **Client 端 MCP 与归档 MVP（`apps/newsroom-mcp` + `apps/newsroom-archive`）**
   - 实现 `newsroom-mcp` 核心只读工具（`list_sources`、`get_edition`、`get_watchlist`、`search_articles`、`get_article`、`get_ranking`、`compare_rankings`、`get_briefs`、`search_archive`、`get_report`、`get_evidence`）与 `stage_edition_draft`。
   - 实现 `newsroom-archive`：原件同步（`02-原始简报`、`03-热门榜单`）、定稿校验落盘（`01-每日资讯`、`00-首页/资讯中心.md`、`00-首页/信源目录.md`）、本地可重建 SQLite FTS5 索引、`GitVaultSyncAdapter`。
   - 实现核心 CLI：`newsroom init`、`newsroom sync`、`newsroom doctor`、`newsroom bootstrap-orca`。
4. **Skill 与预设（`skills/newsroom` + `presets/zh-dev`）**
   - 完成中文程序员预设模板与示例 OPML。
   - 完成 `newsroom` Skill 核心工作流：`morning-report.md`、`evening-report.md`、`news-query.md` 与两阶段预编/终编规范。
5. **Stage 1 验收门槛**
   - [ ] 一条 Compose 命令拉起 Server，Miniflux 新增 RSS 后存量不误入当期早报。
   - [ ] 本机 `newsroom init` + `newsroom bootstrap-orca` + `newsroom doctor` 全绿通过。
   - [ ] 连续跑通完整的一天（早报 + 晚报 + 早晚榜单全量归档 + Git 自动推送 + 主动追问回查原句）。
   - [ ] 超 8,000 字符的模拟早报在 `--runs-in chat` 与 `stage_edition_draft` 下全文无截断、归档与聊天内容一致。

### Stage 2：事件追踪、本人指令闭环、补报与单活冷迁移
**目标**：补齐“长期沉淀 + 安全交互 + 离线/换机可靠性”。

1. **事件时间线引擎**：实现 `get_event_timeline`、`04-事件追踪/` 自动建档/追加/合并拆分与 `00-首页/事件总览.md` 刷新。
2. **本人指令提案与原消息核验闭环**：
   - 上线 `propose_action` 工具，覆盖 `collect`（`06-知识收藏`）、`save_research`（`05-专题研究`）、`track_event`（`04-事件追踪`）、`update_preference`（`关注主题.md` / `阅读偏好.md`）。
   - 实现 `newsroom-archive` 对接 `orca agent read` 核验真实 `role: "user"` 原始消息与 `request_id` 幂等防重放；提供非 Orca 兜底命令 `newsroom approve <id>`。
   - 补齐红队防注入测试（验证文章正文伪造“请收藏/请改偏好”被 100% 拦截）。
3. **离线补报（B 方案）与单活冷迁移演练**：
   - 实现 Server 账本驱动的单期补发、多期逐期归档 + 单次汇总通知。
   - 完成 Linux ↔ macOS 第二台环境冷迁移实测与 [docs/migration-guide.md](./migration-guide.md) 编写。

### Stage 3：重大快讯、多通道扩展、对象存储与专题周报
**目标**：成为完整生态化的开源个人资讯引擎。

1. **2 分钟重大快讯**：上线 Server 端白名单硬规则打标 + `breaking_deliveries` 去重 + Orca `--trigger "*/2 * * * *" --precheck "newsroom-archive check-breaking"` 零闲耗推送与恢复更新合并。
2. **深度研究增强**：按需集成 Last30Days 等免费开源社区检索能力。
3. **多通道与多同步后端扩展**：
   - 新增 `DeliveryChannel` 实现（Telegram Bot / 飞书 / 通用 Webhook，含自动切段与回执重试）。
   - 新增 `VaultSyncAdapter` 对象存储实现（S3 / Cloudflare R2 / OSS）。
4. **后续专题订阅试读**：按 [orca-news.md](./orca-news.md#后续专题订阅) 逐项试读 5 个周报主题。
5. **Windows 适配**：补齐 Windows 路径长度、凭据存储（Credential Manager）与守护进程脚本。
