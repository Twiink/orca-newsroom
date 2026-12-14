---
title: Orca Newsroom（知讯）跨设备单活冷迁移与备份恢复指南
date: 2026-12-13
tags:
  - 运维/迁移
  - 开源/orca-newsroom
---

# 跨设备单活冷迁移与备份恢复指南（Linux / macOS）

`orca-newsroom` 采用**单活冷迁移（Single-Active Cold Migration）**架构：同一时间仅由一台主力机执行定时早晚报、归档与快讯检查；更换电脑或重装系统时，只需 5 分钟即可完整复原环境且**不丢投递进度、不重发旧报、不丢个人批注**。

## 1. 数据分层与迁移职责

| 数据层 | 位置 | 换机时需要拷贝吗？ |
|---|---|---|
| 运行账本（期次清单、定稿 SHA-256、归档/投递状态、快讯去重、单活主力机租约） | Server 端 PostgreSQL（`newsroom` schema） | **不需要**（常驻 Server，新机连接后自动接管） |
| Obsidian 资讯仓库（报告、原始简报、榜单、事件时间线、研究、收藏、关注与偏好） | 私有 Git 仓库或 S3 兼容对象存储（S3 / R2 / OSS） | 通过 `git clone` 或 `S3VaultSyncAdapter.pull()` 同步至新机任意目录 |
| 本地检索缓存与 Staging（`fts-cache.sqlite`、`staging/`） | Client 端仓库外 `data_dir` | **不需要**（换机后运行 `newsroom init` / `sync` 自动全量重建） |
| 凭据（`NEWSROOM_READ_TOKEN`、`NEWSROOM_SYNC_TOKEN`） | 系统 Keychain / `libsecret` 或本机 0600 `.env` | 手动安全导入新机凭据库，绝不写入 Git |

---

## 2. 在新设备（Linux / macOS）上接管主力机

### 步骤 1：在旧设备收尾（若旧机仍可访问）
```bash
# 确保旧机最后一次归档已提交并推送到私有 Obsidian Git 仓库
pnpm newsroom sync
# 在旧机停用 Orca 定时自动化（避免与新机同时触发）
```

> 即使旧机突然损坏来不及收尾，Server 端租约抢占机制仍会保护系统：新机接管后，旧机若未来重新联网，其心跳将收到 `HTTP 409` 并提示当前活跃主力机已变更。

### 步骤 2：在新设备拉取代码与私有 Obsidian 仓库
```bash
# 1. 拉取开源仓库并构建
git clone <your-fork-or-upstream>/orca-newsroom.git
cd orca-newsroom
pnpm install && pnpm build

# 2. 拉取私有 Obsidian 资讯仓库（建议开启 NFC 兼容配置）
git clone <your-private-vault-git-url> ~/Documents/NewsroomVault
git -C ~/Documents/NewsroomVault config core.precomposeUnicode true
git -C ~/Documents/NewsroomVault config core.quotepath false
```

### 步骤 3：注入分级凭据并声明单活主力机租约
```bash
export NEWSROOM_READ_TOKEN="<your-read-token>"
export NEWSROOM_SYNC_TOKEN="<your-sync-token>"

# 初始化本地配置、补齐目录骨架（绝不覆盖已有笔记）、重建 FTS 缓存并抢占 Server 主力机租约
pnpm newsroom init \
  --vault ~/Documents/NewsroomVault \
  --server https://<your-newsroom-server> \
  --claim
```

### 步骤 4：一键重建 Orca Bot 工具绑定与日程
先在 Orca 中创建或确认同名的资讯 Bot（默认“知讯”，选用 Codex），然后先预览再应用：
```bash
# 先 dry-run 预览将要执行的 4 条 Orca CLI 命令
pnpm newsroom bootstrap-orca

# 确认无误后正式应用
pnpm newsroom bootstrap-orca --apply
```

### 步骤 5：全链路自检与离线补报检查
```bash
# 检查 Node、OS、Config、Vault Git、Server 与 Orca CLI 连通性
pnpm newsroom doctor

# 检查迁移期间是否积压了未投递期次（0 期无需补报，1 期完整补发，>=2 期按 B 方案逐期归档 + 合并汇总）
pnpm newsroom backfill --plan

# 拉取未同步原始简报、刷新索引并完成一次校验同步
pnpm newsroom sync
```

---

## 3. 备份与定期恢复演练清单

1. **Server 端 PostgreSQL 备份**：定期对 Miniflux（`public`）与 Newsroom 账本（`newsroom`）执行 `pg_dump`，妥善加密异地留存。
2. **Obsidian 私有 Git 仓库**：每次出刊与同步均自动原子提交推送，保留完整历史修订。
3. **恢复演练抽检项**：
   - 删除本机 `fts-cache.sqlite` 后运行 `pnpm newsroom sync --local --no-git`，确认中英文历史报告、简报与个人批注全部可召回；
   - 核对 Server `GET /api/v1/editions` 确认历史已投递期次状态仍为 `delivered`，不会触发重复推送；
   - 核对 Linux 与 macOS 间同步中文文件名无 NFC/NFD 重复文件。
