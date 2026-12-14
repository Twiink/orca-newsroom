---
title: Orca Newsroom（知讯）跨设备单活冷迁移与备份恢复指南
date: 2026-12-13
tags:
  - 运维/迁移
  - 开源/orca-newsroom
---

# 跨设备单活冷迁移与备份恢复指南（Linux / macOS）

`orca-newsroom` 采用**单活冷迁移（Single-Active Cold Migration）**架构：同一时间仅由一台主力机执行定时早晚报、归档与快讯检查。换机前需要核对在途回执和本机修改，确保已有报告、个人批注和服务器账本一致。

## 1. 数据分层与迁移职责

| 数据层 | 位置 | 换机时需要拷贝吗？ |
|---|---|---|
| 运行账本（期次清单、定稿 SHA-256、归档/投递状态、快讯去重、单活主力机租约） | Server 端 PostgreSQL（`newsroom` schema） | **不需要**（常驻 Server，新机连接后自动接管） |
| Obsidian 资讯仓库（报告、原始简报、榜单、事件时间线、研究、收藏、关注与偏好） | 私有 Git 仓库或 S3 兼容对象存储（S3 / R2 / OSS） | 通过 `git clone` 或 `newsroom init --restore` 同步至新机任意目录 |
| 本地检索缓存 `fts-cache.sqlite` | 仓库外 `data_dir` | 新机执行 `newsroom init` 可重建 |
| 暂存稿、本人提案、快讯决策、在途分段与回执 | `data_dir/staging/` | 旧机收尾后再切换。未处理完的队列需安全保留，无法从索引或账本还原 |
| 凭据（`NEWSROOM_READ_TOKEN`、`NEWSROOM_SYNC_TOKEN`） | 系统 Keychain / `libsecret` 或本机 0600 `.env` | 手动安全导入新机凭据库，绝不写入 Git |

---

## 2. 在新设备（Linux / macOS）上接管主力机

### 步骤 1：在旧设备收尾（若旧机仍可访问）
```bash
# 暂停旧机早晚报，核对待审提案、待补期次与在途投递
pnpm newsroom proposals
pnpm newsroom backfill
pnpm newsroom process

# 收到回执、处理完冲突并停用旧机快讯预检后，同步最后一次修改
pnpm newsroom sync
```

> 若旧机损坏或仍有 `unknown`、`awaiting_chat`、`partial`，先按原通道历史核对收件情况。新机接管后，旧机下次预检和在线同步会因租约不符而停止。每台机器使用独立的 `client_id`。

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
# 通过受保护的凭据库注入 NEWSROOM_READ_TOKEN、NEWSROOM_SYNC_TOKEN 及通道和仓库凭据
cp -n config/newsroom.example.toml config/newsroom.toml

# 初始化本地配置、补齐目录骨架（绝不覆盖已有笔记）、重建 FTS 缓存并抢占 Server 主力机租约
pnpm newsroom init \
  --vault ~/Documents/NewsroomVault \
  --server "https://<your-newsroom-server>" \
  --claim
```

使用 S3 时跳过私有 Vault 的 Git 步骤。先设置 `vault.sync.adapter = "s3"`，按 [README](../README.md) 配置桶、前缀与访问凭据。新机将 `vault.path` 指向空目录，使用 `pnpm newsroom init --restore --claim` 恢复后接管。遇到同名冲突时先核对两份内容。恢复成功前避免运行上传同步。

### 步骤 4：一键重建 Orca Bot 工具绑定与日程
先在 Orca 中创建或确认同名的资讯 Bot（默认“知讯”，选用 Codex），然后先预览再应用：
```bash
# 先 dry-run 预览将要执行的 4 条 Orca CLI 命令
pnpm newsroom bootstrap-orca

# 首次安装时应用。已有绑定和日程时对照上面的预览更新，避免重复创建
pnpm newsroom bootstrap-orca --apply
```

### 步骤 5：全链路自检与离线补报检查
```bash
# 检查 Node、OS、Config、Vault Git、Server 与 Orca CLI 连通性
pnpm newsroom doctor

# 检查迁移期间是否积压了未投递期次（0 期无需补报，1 期完整补发，>=2 期按 B 方案逐期归档 + 合并汇总）
pnpm newsroom backfill
# 确认需补报后执行 pnpm newsroom backfill --apply，缺稿由下一轮预检安排补编

# 拉取未同步原始简报、刷新索引并完成一次校验同步
pnpm newsroom sync
```

---

## 3. 备份与定期恢复演练清单

1. **Server 端 PostgreSQL 备份**：定期对 Miniflux（`public`）与 Newsroom 账本（`newsroom`）执行 `pg_dump`，妥善加密异地留存。
2. **Obsidian 资讯仓库**。Git 模式确认本地提交已推送。S3 模式核对增量同步结果，按需启用对象版本管理。
3. **恢复演练抽检项**：
   - 删除本机 `fts-cache.sqlite` 后运行 `pnpm newsroom sync --local --no-git`，确认中英文历史报告、简报与个人批注全部可召回；
   - 核对 Server `GET /api/v1/editions` 确认历史已投递期次状态仍为 `delivered`，不会触发重复推送；
   - 核对 Linux 与 macOS 间同步中文文件名无 NFC/NFD 重复文件。
