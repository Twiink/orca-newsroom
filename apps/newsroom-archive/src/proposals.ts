import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ActionProposal, DeliveryChannel } from "@orca-newsroom/contracts";
import {
  normalizeExternalUrl,
  parseMarkdownNote,
  resolveSafeVaultPath,
  sanitizeFilenameSegment,
  sha256Hex,
  StagingQueue,
  stringifyMarkdownNote
} from "@orca-newsroom/core";
import { EventTimelineManager } from "./events.js";

const COLLECTION_CATEGORY_DIRS: Record<string, string> = {
  技术文章: "技术文章",
  开源项目: "开源项目",
  开发工具: "开发工具",
  "AI 工具": "AI 工具",
  技术教程: "技术教程",
  值得关注的人: "值得关注的人"
};

export interface ProposalExecutionResult {
  proposalId: string;
  action: ActionProposal["action"];
  executed: boolean;
  status: ActionProposal["status"];
  relativePath?: string;
  reason?: string;
}

async function atomicWrite(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, content, "utf8");
  await fs.rename(tmp, targetPath);
}

/**
 * 本人指令提案执行器：
 * - 绝不仅凭模型单方面提交就写 Obsidian；
 * - 必须通过独立通道原消息核验（Orca `agent read` 核对真实 `role: "user"` 原文）
 *   或用户本机显式运行 `newsroom approve <proposal_id>` 后才落盘。
 */
export class ProposalExecutor {
  private readonly events: EventTimelineManager;

  constructor(
    private readonly vaultRoot: string,
    private readonly staging: StagingQueue
  ) {
    this.events = new EventTimelineManager(vaultRoot);
  }

  async verifyAndExecutePending(channel: DeliveryChannel): Promise<ProposalExecutionResult[]> {
    const pending = await this.staging.listProposals("pending_verification");
    const results: ProposalExecutionResult[] = [];

    for (const proposal of pending) {
      if (!channel.verifyLatestUserMessage) {
        results.push({
          proposalId: proposal.proposalId,
          action: proposal.action,
          executed: false,
          status: "pending_verification",
          reason: `Channel "${channel.id}" does not support independent user message verification; run "newsroom approve ${proposal.proposalId}" manually`
        });
        continue;
      }

      const check = await channel.verifyLatestUserMessage({
        expectedAction: proposal.action,
        expectedTarget: proposal.target
      });

      if (!check.verified) {
        await this.staging.updateProposalStatus(proposal.proposalId, "rejected", {
          rejectedReason: check.reason ?? "User message verification failed"
        });
        results.push({
          proposalId: proposal.proposalId,
          action: proposal.action,
          executed: false,
          status: "rejected",
          reason: check.reason ?? "User message verification failed"
        });
        continue;
      }

      let verified = proposal;
      if (proposal.action === "update_preference") {
        const original = check.userMessageText?.trim();
        const file = original && /^(?:请)?(?:修改|调整)关注主题[：:]/.test(original) ? "topics" : "preferences";
        if (!original || (proposal.payload["file"] && proposal.payload["file"] !== file)) {
          results.push({ proposalId: proposal.proposalId, action: proposal.action, executed: false,
            status: "pending_verification", reason: "请手动确认偏好原文与目标文件" });
          continue;
        }
        // 保存本人原句，避免模型提供的理由或改写反转偏好。
        verified = { ...proposal, target: original, reason: undefined, payload: { file } };
      }
      const applied = await this.applyVerifiedProposal(verified, `channel:${channel.id}`);
      results.push(applied);
    }

    return results;
  }

  async approveManually(proposalId: string): Promise<ProposalExecutionResult> {
    const proposal = await this.staging.getProposal(proposalId);
    if (!proposal) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }
    if (proposal.status === "applied") {
      return {
        proposalId: proposal.proposalId,
        action: proposal.action,
        executed: false,
        status: "applied",
        reason: "Proposal was already applied"
      };
    }
    return await this.applyVerifiedProposal(proposal, "cli:manual-approve");
  }

  async rejectManually(proposalId: string, reason = "Rejected by user"): Promise<ActionProposal> {
    const updated = await this.staging.updateProposalStatus(proposalId, "rejected", {
      rejectedReason: reason
    });
    if (!updated) {
      throw new Error(`Proposal not found: ${proposalId}`);
    }
    return updated;
  }

  private async applyVerifiedProposal(
    proposal: ActionProposal,
    verifiedBy: string
  ): Promise<ProposalExecutionResult> {
    let relativePath: string;

    if (proposal.action === "collect") {
      relativePath = await this.applyCollection(proposal);
    } else if (proposal.action === "save_research") {
      relativePath = await this.applyResearch(proposal);
    } else if (proposal.action === "track_event") {
      const eventId =
        typeof proposal.payload["event_id"] === "string"
          ? proposal.payload["event_id"]
          : `ev-${sanitizeFilenameSegment(proposal.target, 40).toLowerCase().replace(/\s+/g, "-")}`;
      const primaryTopic =
        typeof proposal.payload["primary_topic"] === "string"
          ? proposal.payload["primary_topic"]
          : "开发";
      const res = await this.events.upsertEventProgress({
        eventId,
        title: proposal.target,
        primaryTopic,
        state: "跟进中",
        summary: proposal.reason ?? `用户明确要求持续跟进：${proposal.target}`,
        evidenceUrls: proposal.sourceUrl ? [proposal.sourceUrl] : []
      });
      relativePath = res.relativePath;
    } else {
      relativePath = await this.applyPreferenceUpdate(proposal);
    }

    await this.staging.updateProposalStatus(proposal.proposalId, "applied", {
      verifiedBy,
      appliedAt: new Date().toISOString(),
      relativePath
    });

    return {
      proposalId: proposal.proposalId,
      action: proposal.action,
      executed: true,
      status: "applied",
      relativePath
    };
  }

  private async applyCollection(proposal: ActionProposal): Promise<string> {
    const category =
      proposal.category && COLLECTION_CATEGORY_DIRS[proposal.category]
        ? COLLECTION_CATEGORY_DIRS[proposal.category]!
        : "开源项目";
    const fileName = `${sanitizeFilenameSegment(proposal.target, 80)}.md`;
    const relativePath = `06-知识收藏/${category}/${fileName}`;
    const fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);

    let normalizedUrl = proposal.sourceUrl ?? "";
    if (normalizedUrl) {
      try {
        normalizedUrl = normalizeExternalUrl(normalizedUrl);
      } catch {
        normalizedUrl = "";
      }
    }
    const itemKey = normalizedUrl
      ? `url-${sha256Hex(normalizedUrl).slice(0, 12)}`
      : `item-${sha256Hex(proposal.target.toLowerCase()).slice(0, 12)}`;

    // 重复收藏保留已有卡片与个人笔记，仅在提供新理由时补充
    try {
      const existingRaw = await fs.readFile(fullPath, "utf8");
      if (!proposal.reason?.trim()) {
        return relativePath;
      }
      const parsed = parseMarkdownNote(existingRaw);
      const noteMatch = parsed.body.match(/##\s+我的笔记\s*\r?\n([\s\S]*)$/);
      const existingNotes = noteMatch?.[1]?.trim() ?? "";
      const beforeNotes = noteMatch
        ? parsed.body.slice(0, noteMatch.index).trimEnd()
        : parsed.body.trimEnd();
      const updatedBody = [
        beforeNotes,
        "",
        "## 我的笔记",
        "",
        existingNotes,
        `- ${new Date().toISOString().slice(0, 10)} 补充：${proposal.reason.trim()}`,
        ""
      ]
        .filter((line, idx, arr) => !(line === "" && arr[idx - 1] === ""))
        .join("\n");
      await atomicWrite(fullPath, stringifyMarkdownNote(parsed.frontmatter, updatedBody));
      return relativePath;
    } catch {
      // New collection card
    }

    const today = new Date().toISOString().slice(0, 10);
    const fm: Record<string, unknown> = {
      kind: "collection",
      category,
      item_key: itemKey,
      saved_on: today,
      source_url: normalizedUrl,
      tags: ["资料/知识收藏", `类别/${category}`]
    };

    const body = [
      `# ${proposal.target}`,
      "",
      normalizedUrl ? `[公开原文](${normalizedUrl})` : "",
      "",
      "## 用途和适用场景",
      "",
      String(proposal.payload["usage"] ?? "（待补充）"),
      "",
      "## 为什么值得保留",
      "",
      proposal.reason?.trim() || "用户主动要求收藏。",
      "",
      "## 收藏时已核实",
      "",
      String(proposal.payload["verified_facts"] ?? "以原文链接为准。"),
      "",
      "## 我的笔记",
      "",
      "（留给你补充试用记录）",
      ""
    ].join("\n");

    await atomicWrite(fullPath, stringifyMarkdownNote(fm, body));
    return relativePath;
  }

  private async applyResearch(proposal: ActionProposal): Promise<string> {
    const today = new Date().toISOString().slice(0, 10);
    const fileName = `${today} ${sanitizeFilenameSegment(proposal.target, 80)}.md`;
    const relativePath = `05-专题研究/${fileName}`;
    const fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);

    const fm: Record<string, unknown> = {
      kind: "research",
      research_id: `research-${today.replace(/-/g, "")}-${sha256Hex(proposal.target).slice(0, 8)}`,
      date: today,
      tags: ["资料/专题研究"]
    };

    const body =
      typeof proposal.payload["markdown"] === "string" && proposal.payload["markdown"].trim()
        ? proposal.payload["markdown"]
        : `# ${proposal.target}\n\n## 主要判断\n\n${proposal.reason ?? ""}\n`;

    await atomicWrite(fullPath, stringifyMarkdownNote(fm, body));
    return relativePath;
  }

  private async applyPreferenceUpdate(proposal: ActionProposal): Promise<string> {
    const targetFile =
      proposal.payload["file"] === "topics" ? "00-首页/关注主题.md" : "00-首页/阅读偏好.md";
    const fullPath = resolveSafeVaultPath(this.vaultRoot, targetFile);
    const existingRaw = await fs.readFile(fullPath, "utf8");
    const parsed = parseMarkdownNote(existingRaw);

    const currentRev = Number(parsed.frontmatter["revision"] ?? 1);
    const nextRev = Number.isFinite(currentRev) ? currentRev + 1 : 2;
    const ruleLine = `- 对话调整（${new Date().toISOString().slice(0, 10)}）　${proposal.target}${proposal.reason ? `：${proposal.reason}` : ""}`;

    // 保留 `## 个人补充` 区块原文，在它之前插入更新条目
    const personalMarker = parsed.body.search(/##\s+个人补充/);
    let nextBody: string;
    if (personalMarker !== -1) {
      const before = parsed.body.slice(0, personalMarker).trimEnd();
      const after = parsed.body.slice(personalMarker);
      nextBody = `${before}\n${ruleLine}\n\n${after}`;
    } else {
      nextBody = `${parsed.body.trimEnd()}\n${ruleLine}\n`;
    }

    const updatedFm: Record<string, unknown> = {
      ...parsed.frontmatter,
      revision: nextRev,
      updated_at: new Date().toISOString()
    };

    await atomicWrite(fullPath, stringifyMarkdownNote(updatedFm, nextBody));
    return targetFile;
  }
}
