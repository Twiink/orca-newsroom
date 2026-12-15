# 晚报工作流（21:00 `YYYY-MM-DD-PM`）

## 定位与目标

回答“今天白天国内与行业发生了哪些实质变化？早上的事进展如何？国内同行今天在论坛讨论什么？全天各领域有哪些值得掌握的动态？”，重点聚焦**早间进展追踪 + 国内日间政策法规与民生 + 国内财经与市场脉搏 + 国内开发者论坛讨论 + 国内大厂工程与开源 + 全部实收 iDaily 频道全景深览**。

采用**双层交付**：在 Obsidian 分章写入一份**详尽、覆盖全面的完整晚报**，在 Home Chat 输出一份 **1,500–2,500 字的高密度精华摘要**（自动附 Obsidian 打开链接与本地路径）。

开始前先读 [选稿与核查](../rules/editorial-selection.md)、[栏目与优先级](../rules/classification-and-priority.md)、[核实与去重](../rules/verification-and-dedup.md) 和 [输出模板](../templates/report-output.md)。

## 编排步骤

### 1. 读取当期上下文、早报与全量简报
- 调用 `get_watchlist`、`get_edition`（`YYYY-MM-DD-PM`）和 `get_report`（当日 `YYYY-MM-DD-AM`）。若晚报已送达即结束；若缺晚报清单则说明缺口并暂停交稿。若仅缺早报，继续编写完整晚报，正文自然转为日间快讯与重点事件复盘，仅在文末折叠附录中注明当日早报缺失。
- 逐条核对当日早报标注的「今晚回看」与待确认事项：有新证据或更正时引用早报关键结论并写明变化；仅增加转载时合并来源链接不重复铺陈背景。
- 调用 `get_event_timeline` 检索持续事件；调用 `get_briefs`（传 `edition_id`、`limit=200`，若 `hasMore=true` 按 `nextOffset` 翻页）读全白天收到的**全部简报**（包括 AIHOT 日报及 iDaily 全部主题频道）。

### 2. 分源深度取材与核实
- **文章库全栏扫描**：按 `manifest.editorial.sections` 使用 `search_articles`（`edition_id`、`section`、`headlines_only=true`、`limit=100`）逐栏分页读全；重点覆盖国内 23 路部委直采、国家统计局、国内大厂工程博客与 16 路开源 Release、中新网、澎湃及日间全球重点开发/AI/安全/要闻，关闭 `headlines_only` 核查 `evidence` 与 `get_article` 原文。
- **国内社区、开源与财经榜单**：按 `kind=ranking` 和 `kind=official_api` 调用 `list_sources` 并按期次调用 `get_ranking`，重点覆盖：
  - 国内论坛与社区：`v2ex`（主题热榜 + 最新分享）、`nodeseek`、`juejin`、`nowcoder`、`newsmth`、`52pojie`、`chongbuluo`、`sspai`、`solidot`、`zhihu` 等；
  - 开源与实用发现：`hellogithub`、`github-trending-today`、`product-hunt` 等（近 30 天用 `search_archive` 去重）；
  - 国内财经与市场：`cls`（电报/深度/热门）、`jin10`、`gelonghui`、`fastbull`、`xueqiu` 等；
  - 有早报快照且 `comparable: true` 的可比榜单可调用 `compare_rankings` 发现显著异动并自然融入报道（不在正文里干巴巴说明不可比技术原因，留到折叠附录）。
- **Follow Builders 与 AIHOT**：执行 `follow-builders` 的 `scripts/prepare-digest.js` 核对日间新增 X 动态、工程博客与播客，**与当日早报严格去重**，已报道过的旧帖和往期播客不复述；AIHOT 优先使用已采集内容，必要时用 AIHOT MCP（备用 `aihot` Skill）补查。
- **iDaily 全部频道双层处理**：从重点频道（开发、人工智能、安全、科技、政务、财经及核心大厂）中**主动挑选 3–5 条主库遗漏的高价值线索**反查本地库或一手原文，核实后晋升进对应主栏目展开（拦截旧闻与幻觉）；**全部已收频道**在完整报告「iDaily 今日全频道全景深览」中开头统一声明一次核验边界（不逐频道重复免责套话），每个频道用 3–6 条要点短列表呈现并附纯双链 `[[02-原始简报/...|原始简报]]`。

### 3. 分章节增量撰稿（写入 Obsidian 完整晚报）
- 依照 [输出模板](../templates/report-output.md) 的晚报分章表，**分批多次调用 `write_edition_section`**（建议按板块调用 7–10 次：`header` → `followups` → `cn_dev_ai` → `cn_open_source` → `cn_forums` → `policy_livelihood` → `finance_world` → `benefits` → `idaily_panorama` → `closing`），把每个板块讲深写透。
- 国内论坛按议题聚类总结今日讨论热点与一线经验（绝不干抄榜单标题）；国内政策写清发文机关、适用对象、核心变化、生效或截止时间与影响评估；国内财经先给市场与宏观脉搏再列重点事件；重要持续事件主段落末尾附 `^ev-<slug>` 并在对应章节提交 `event_updates`。
- 正文保持正式报告语态，不出现 `(20:45 快照)`、`(截稿前)`、`归档中没有 YYYY-MM-DD-AM` 等内部描述；采集统计与缺口收纳在文末默认折叠的 `> [!info]- 附录：本期数据覆盖与核验说明`。
- 写完所有章节后，可调用 `get_edition_draft_status` 核对章节顺序与字数。

### 4. 组装定稿并输出 Home Chat 精华摘要
- 撰写 **1,500–2,500 字** 的 `chat_summary`（严格按输出模板第三节：全程用 `### 小标题` + 短条目列表，严禁长段落文字砖块；iDaily 速览覆盖全部实收频道并按 3–4 个大类分条目；所有 URL 逐字复制自完整正文、来源名与域名一致；不含 `^ev-` 锚点与机器尾注，无需手写完整报告链接）。
- 调用 `finalize_edition_draft`（`complete_marker: true`），提交当期 `edition_id`、修订号、偏好版本与 `chat_summary`（工具会自动组装完整报告并在摘要末尾拼接 Obsidian 打开链接与本地文件路径）。如遇版本冲突先核对已有稿件。
- 若返回非空 `chatCopy`，在 Home Chat 中作为一条独立消息**原样输出**；若返回 `null`，交由归档程序处理，避免重复推送。
