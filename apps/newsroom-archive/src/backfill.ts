import type { ServerEditionRecord } from "@orca-newsroom/client-sdk";
import type { EditionId } from "@orca-newsroom/contracts";
import { parseEditionId } from "@orca-newsroom/core";

export type BackfillStrategy = "none" | "single_full" | "batch_summary";

export interface BackfillPlan {
  strategy: BackfillStrategy;
  pendingCount: number;
  orderedEditions: ServerEditionRecord[];
  archiveRequiredEditionIds: EditionId[];
  chatDeliveryMode: "none" | "full" | "summary";
  summaryMarkdown?: string;
}

/**
 * 离线恢复补报决策（严格执行方案 B）：
 * - 0 期积压：无需补报；
 * - 1 期积压：补齐归档并在聊天按完整格式补发（标注“补发”）；
 * - >=2 期积压（B 方案）：按原期次从早到晚逐期补齐 Obsidian 归档，聊天仅发 1 条合并补报汇总，
 *   并在 Server 账本将覆盖期次标记为 `deliveryMode: "summary"` + `deliveryStatus: "delivered"`，防止重复补推。
 */
export function planOfflineBackfill(editions: ServerEditionRecord[]): BackfillPlan {
  const pending = editions
    .filter((e) => e.deliveryStatus !== "delivered")
    .sort((a, b) => a.editionId.localeCompare(b.editionId));

  if (pending.length === 0) {
    return {
      strategy: "none",
      pendingCount: 0,
      orderedEditions: [],
      archiveRequiredEditionIds: [],
      chatDeliveryMode: "none"
    };
  }

  const archiveRequiredEditionIds = pending
    .filter((e) => e.archiveStatus !== "archived")
    .map((e) => e.editionId);

  if (pending.length === 1) {
    return {
      strategy: "single_full",
      pendingCount: 1,
      orderedEditions: pending,
      archiveRequiredEditionIds,
      chatDeliveryMode: "full"
    };
  }

  return {
    strategy: "batch_summary",
    pendingCount: pending.length,
    orderedEditions: pending,
    archiveRequiredEditionIds,
    chatDeliveryMode: "summary",
    summaryMarkdown: formatBackfillSummaryMarkdown(pending)
  };
}

export function formatBackfillSummaryMarkdown(orderedEditions: ServerEditionRecord[]): string {
  const lines: string[] = [
    `# 离线恢复补报汇总（共 ${orderedEditions.length} 期）`,
    "",
    "本机离线期间 Server 端持续采集并冻结了以下期次。各期完整定稿均按原期次归档至 Obsidian，此处仅合并推送一次摘要（可按期次随时追问全文）：",
    ""
  ];

  for (const item of orderedEditions) {
    const parsed = parseEditionId(item.editionId);
    const label = parsed.edition === "morning" ? "日报" : "晚报";
    const missingCount = item.manifest.missingSources.length;
    const missingNote = missingCount > 0 ? ` · 缺失来源 ${missingCount} 项` : "";
    lines.push(
      `- **${item.editionId}**（[[${parsed.date} ${label}]]）：候选 ${item.manifest.candidateCount} 条，归档状态 \`${item.archiveStatus}\`${missingNote}`
    );
  }

  lines.push("", "> 下一正常期次将恢复常规推送。回复任意期次编号（如“展开早报全文”）即可查看完整细节。", "");
  return lines.join("\n");
}
