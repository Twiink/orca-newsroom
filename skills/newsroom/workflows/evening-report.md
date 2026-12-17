# 晚报工作流（21:00 `YYYY-MM-DD-PM`）

## 定位与目标

回答“今天白天国内与行业发生了哪些实质变化？国家政治与宏观政策释放了哪些关键信号？早上的事进展如何？国内同行今天在论坛讨论什么？全天各领域有哪些值得掌握的动态？”，重点聚焦**早间进展追踪 + 国家政治与宏观政策深解（含部委与央地联动、外交表态与民生）+ 国内财经与市场脉搏 + 国内开发者论坛讨论 + 国内大厂工程与开源 + 全部实收 iDaily 频道全景深览**。

采用**双层交付**：在 Obsidian 分章写入一份**详尽、覆盖全面的完整晚报**（国家政治与宏观政策深解属于**独立增量扩容**，严禁压缩开发、AI、开源、国内论坛、财经与 iDaily 原有篇幅），在 Home Chat 输出一份 **1,500–2,800 字的高密度精华摘要**（为「国家政治与宏观政策深解」单列增量空间，不挤占技术与开源条目，自动附 Obsidian 打开链接与本地路径）。

开始前先读 [选稿与核查](../rules/editorial-selection.md)、[栏目与优先级](../rules/classification-and-priority.md)、[核实与去重](../rules/verification-and-dedup.md) 和 [输出模板](../templates/report-output.md)。

## 编排步骤

### 1. 读取当期上下文、早报与全量简报
- 调用 `get_watchlist`、`get_edition`（`YYYY-MM-DD-PM`）和 `get_report`（当日 `YYYY-MM-DD-AM`）。若晚报已送达即结束；若缺晚报清单则说明缺口并暂停交稿。若仅缺早报，继续编写完整晚报，正文自然转为日间快讯与重点事件复盘，仅在文末折叠附录中注明当日早报缺失。
- 逐条核对当日早报标注的「今晚回看」与待确认事项：有新证据或更正时引用早报关键结论并写明变化；仅增加转载时合并来源链接不重复铺陈背景。
- 调用 `get_event_timeline` 检索持续事件；调用 `get_briefs`（传 `edition_id`、`limit=200`、`triage=true`，若 `hasMore=true` 按 `nextOffset` 翻页）读全白天收到的**全部简报**（包括 AIHOT 日报及 iDaily 全部主题频道），直接利用返回的 `triage.promotionCandidates`（主库遗漏高价值候选）与 `triage.channels`（已粗去重并附精确 `vaultLink`）。

### 2. 分源深度取材与核实
- **文章库全栏扫描**：按 `manifest.editorial.sections` 使用 `search_articles`（`edition_id`、`section`、`headlines_only=true`、`limit=100`）逐栏分页读全；重点覆盖**中国政府网（政务要闻/最新政策/政策解读/政务联播）、外交部（发言人表态与例行记者会）、发改委/财政部（文件与政策解读）等 19 路政务外交直采**、国家统计局、国内大厂工程博客与开源 Release、中新网、澎湃、联合早报、FT 中文网及日间全球重点开发/AI/安全/要闻，关闭 `headlines_only` 核查 `evidence` 与 `get_article` 原文；对入选主栏的 `title_only` 重磅政务/政策/外交条目，务必回查库内配套解读或联网抓取官方全文与权威解读后再落笔，绝不两句话敷衍带过。
- **国内社区、开源与财经榜单**：按 `kind=ranking` 和 `kind=official_api` 调用 `list_sources` 并按期次调用 `get_ranking`，重点覆盖：
  - 国内论坛与社区：`v2ex`（主题热榜 + 最新分享）、`nodeseek`、`juejin`、`nowcoder`、`newsmth`、`52pojie`、`chongbuluo`、`sspai`、`solidot`、`zhihu` 等；
  - 开源与实用发现：`hellogithub`、`github-trending-today`、`product-hunt` 等（近 30 天用 `search_archive` 去重）；
  - 国内财经与市场：`cls`（电报/深度/热门）、`jin10`、`gelonghui`、`fastbull`、`xueqiu` 等；
  - 有早报快照且 `comparable: true` 的可比榜单可调用 `compare_rankings` 发现显著异动并自然融入报道（不在正文里干巴巴说明不可比技术原因，留到折叠附录）。
- **Follow Builders 与 AIHOT**：优先通过 `search_articles`（传当期 `edition_id` 与 `source_id: "follow-builders:x"` / `"follow-builders:blogs"` / `"follow-builders:podcasts"`）读取云端已采集的日间新增动态，必要时再运行 `follow-builders` 的 `scripts/prepare-digest.js` 补充播客全文或作兜底，**与当日早报严格去重**，已报道过的旧帖和往期播客不复述；AIHOT 优先使用已采集内容，必要时用 AIHOT MCP（备用 `aihot` Skill）补查。
- **iDaily 全部频道深度消化 + 三层去重原味精选**：直接从 `get_briefs(triage=true)` 返回的 `triage.promotionCandidates` 中**主动挑选 3–5 条主库遗漏的高价值线索**（如框架停更、新协议/云架构变更、OS 底层变更、大厂新开源）先查本地库再联网反查官方公告、GitHub 仓库或权威媒体一手原文，核实真伪与时间并补齐直达外链后自然融入对应主栏目展开（拦截旧闻、异常大数字与幻觉）；**全部已收频道**基于 `triage.channels`（已剔除早报/主库/频道间重复并附精确 `vaultLink`）在完整报告「iDaily 今日全频道精选」中开头统一声明一次来源与核验边界，**严格执行“与当日早报跨期去重 + 与主栏目去重 + 频道间去重”，严禁二次压缩报菜名**，每个频道清洗水条目与存疑大数字后保留 2–6 条新增具体事实与数字，频道标题旁附纯双链 `[[<vaultLink>|原始简报]]`。

### 3. 分章节增量撰稿（写入 Obsidian 完整晚报）
- 依照 [输出模板](../templates/report-output.md) 的晚报分章表，**分批多次调用 `write_edition_section`**（建议按板块调用 7–10 次：`header` → `followups` → `cn_dev_ai` → `cn_open_source` → `cn_forums` → `policy_livelihood` → `finance_world` → `benefits` → `idaily_panorama` → `closing`），把每个板块讲深写透。
- **人味化编辑写作与选品把关**：严禁在每条后机械贴 `**怎么看**` / `**为什么值得试**` / `**推荐理由**` 标签，也不在每条结尾复读公式化免责句（用“官方称 / 个人实测”简短归因，把重提醒留给真正反直觉或容易踩坑的硬边界）；写 `cn_open_source` 时做**分层搭配**（至少 2–3 个成熟/高热项目或大厂开源 + 1–2 个标明「社区新芽」的早期新作）并同步传入结构化 `open_source_picks`（填齐 `language` 与 `stars`）；国内论坛按议题聚类且**每条必带真实国内原帖链接、与精选中文长文严格去重**；写 `policy_livelihood`（国家政治、宏观政策深解与民生）时作为**独立增量扩容章节**（不得压缩前后任何技术/开源/社区/财经/iDaily 板块）：对中央会议、顶层文件、跨部门与央地联动、重要外交表态须按「核心定调与议程信号 → 措辞对比与政策转向 → 跨部门/央地联动脉络 → 产业/经济/普通人现实传导 → 多方权威视角与后续观察节点」写透，一般行政文件继续写清发文机关/适用对象/核心变化/生效或截止时间/影响评估；国内财经先给市场与宏观脉搏再列重点事件；仅对跨越多天、持续演进的重大事件（含中央重大会议、重大财税/监管改革与持续外交博弈，通常 0–4 条）提交 `event_updates` 并附 `^ev-<slug>`，更新已有持续事件前先查 `get_event_timeline` 复用既有 `ev-` 标识，**且核对每条证据 URL 主题与当前事件一致**。
- 正文保持清晰自然的专栏语态，不出现 `(20:45 快照)`、`(截稿前)`、`（Asia/Shanghai）`、`归档中没有 YYYY-MM-DD-AM` 或 AI 公文套话；采集统计与缺口收纳在文末默认折叠的 `> [!info]- 附录：本期数据覆盖与核验说明`（栏目名用“人工智能、开发、基础设施、政策、国际、商业、背景、福利、休闲”，勿将 development 译为“发展”）。
- 写完所有章节后，可调用 `get_edition_draft_status` 核对章节顺序与字数，并核对正文与「明日关注」中的数字/部门数/实体名称前后一致。若定时出刊中途被无关提问打断，回答后必须明确提醒当期晚报尚未完成定稿并给出补发确认，切勿悄无声息中止。

### 4. 组装定稿并输出 Home Chat 精华摘要
- 撰写 **1,500–2,800 字** 的 `chat_summary`（基准 1,500–2,500 字，为国家政治与宏观政策深解单列 250–500 字增量空间，不删减技术/开源/论坛/iDaily 条目；严格按输出模板第三节：第一行必带 `# 全球开发者晚报 · M 月 D 日`；全程用 `### 小标题` + 短条目列表，严禁长段落文字砖块；「今日必看」与「早间进展」不复述同一原话；「开源发现与精选好文」兼顾 2–3 个高价值开源（必带 GitHub 链接）与 1–2 篇当日最干货的中文工程复盘长文；单列 `### 国家政治与宏观政策深解` 讲清定调、措辞变化、部委/央地联动与现实传导，另列 `### 民生动态与财经市场`；「其他领域速览（iDaily 精选）」统一收在一节内，不拆平级大标题，只挑 6–10 条与早报和主栏均不重复的具体事实或新增量；复核实体名称零串台；所有 URL 逐字复制自完整正文、来源名与域名一致且主题匹配无错链；不含 `^ev-` 锚点与机器尾注，无需手写完整报告链接）。
- 调用 `finalize_edition_draft`（`complete_marker: true`），提交当期 `edition_id`、修订号、偏好版本、核心实体 `tags`（5–10 个，如 `公司/DeepSeek`、`主题/消费税`）与 `chat_summary`（工具会自动组装完整报告、在正文顶部插入翻刊导航栏，并在摘要末尾拼接 Obsidian 打开链接与本地文件路径）。如遇版本冲突先核对已有稿件。
- 若返回非空 `chatCopy`，在 Home Chat 中作为一条独立消息**原样输出**；若返回 `null`，交由归档程序处理，避免重复推送。
