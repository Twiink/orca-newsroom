# 晚报工作流（21:00 `YYYY-MM-DD-PM`）

## 目标

回答“早上提到的事有什么实质进展？今天白天还有哪些新消息？同口径早晚榜单发生了什么变化？”。

## 两阶段编排步骤

1. **回查早报与日间增量**：
   - 调用 `get_watchlist`、`get_edition`（`YYYY-MM-DD-PM`）和 `get_report`（当日 `YYYY-MM-DD-AM`）。
   - 逐条核对早报中标注的「今晚回看」与待确认事项：有新证据或更正时引用早报原句并标明变化；仅多出转载时合并来源不重复介绍。
   - 调用 `search_articles` 与 `get_briefs` 分页检查日间新增与修订条目。
2. **同口径早晚榜单比较**：
   - 对已启用榜种调用 `compare_rankings`（`previous_edition_id=YYYY-MM-DD-AM`、`current_edition_id=YYYY-MM-DD-PM`）。
   - 仅当 `comparable: true` 时报告名次升降与指标差值；早间缺失或口径不同时如实说明不可比原因，不臆测日内峰值。
   - 在聊天中只展示有价值的发现与变化，完整快照留在 Obsidian `03-热门榜单/`。
3. **成稿与事件更新**：
   - 汇总白天已发重大快讯的最新结论与复盘链接，避免重复刷屏。
   - 对满足两期出现且有实质进展的事件，在 `event_updates` 中提交结构化时间线更新与稳定 `event_id`。
4. **交接定稿并输出**。将「明日关注」节点写入定稿。按清单的原截稿时间核实资料，补编时沿用原期次。
   - 调用 `stage_edition_draft`，提交完整正文、修订号、偏好版本、`event_updates` 和 `complete_marker: true`。发生版本冲突时先核对已有稿件。
   - 若返回 `chatCopy`，在 Home Chat 独立原样输出整条消息，含末行期次与版本。返回 `null` 时交由归档程序处理，避免重复推送。
