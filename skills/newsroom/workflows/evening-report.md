# 晚报工作流（21:00 `YYYY-MM-DD-PM`）

## 目标

回答“早上提到的事有什么实质进展？今天白天还有哪些新消息？同口径早晚榜单发生了什么变化？”。

先读[选稿与核查](../rules/editorial-selection.md)、[栏目与优先级](../rules/classification-and-priority.md)、[核实与去重](../rules/verification-and-dedup.md)和[成稿模板](../templates/report-output.md)。

## 编排步骤

1. **回查早报与日间增量**：
   - 调用 `get_watchlist`、`get_edition`（`YYYY-MM-DD-PM`）和 `get_report`（当日 `YYYY-MM-DD-AM`）。晚报已送达即结束。缺晚报清单就说明缺口，暂停交稿。仅缺早报时明确说明，继续编写当天晚报，省略无法核实的对照。
   - 逐条核对早报中标注的「今晚回看」与待确认事项：有新证据或更正时引用早报原句并标明变化；仅多出转载时合并来源不重复介绍。
   - 根据 `manifest.editorial.sections` 用 `search_articles` 按 `edition_id`、`section` 和 `headlines_only=true` 逐栏分页。单独复查背景、政策期限和福利。按清单调用 `get_briefs`（传 `edition_id` 或分别按 `source` / `offset` 翻页）核对全部实收简报。用 Follow Builders 核对作者原帖，按选稿规则补查 AIHOT。查归并证据和 `get_article` 原文，分清日间更新与早前资料。
2. **同口径早晚榜单比较**：
   - 用 `list_sources` 找与偏好和当期事件相关的榜种，按期次和 `board_id` 调用 `get_ranking`。针对值得回看的榜种调用 `compare_rankings`（`previous_edition_id=YYYY-MM-DD-AM`、`current_edition_id=YYYY-MM-DD-PM`）。快讯、最新动态与精选列表按内容归并新进展。
   - 仅当 `comparable: true` 时报告名次升降与指标差值；早间缺失或口径不同时如实说明不可比原因，不臆测日内峰值。
   - 在聊天中只展示有价值的发现与变化，完整快照留在 Obsidian `03-热门榜单/`。
3. **成稿与事件更新**：
   - 开发相关约占正文 55% 至 60%。写清政策与民生变化和国内外要闻。核实后可列「免费资源与福利」。已核实的趣闻只放篇末，通常 0 至 1 条，最多 2 条且不超过 5%。
   - 汇总白天已发重大快讯的最新结论与复盘链接，避免重复刷屏。
   - 对满足两期出现且有实质进展的事件，在 `event_updates` 中提交结构化时间线更新与稳定 `eventId`。
4. **交接定稿并输出**。将「明日关注」节点写入定稿。按清单的原截稿时间核实资料，补编时沿用原期次。
   - 调用 `stage_edition_draft`，提交完整正文、修订号、偏好版本、`event_updates` 和 `complete_marker: true`。发生版本冲突时先核对已有稿件。
   - 若返回 `chatCopy`，在 Home Chat 独立原样输出整条消息，含末行期次与版本。返回 `null` 时交由归档程序处理，避免重复推送。
