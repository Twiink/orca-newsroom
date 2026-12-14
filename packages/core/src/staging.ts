import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { ActionProposal, EditionDraftPayload, EditionId, ProposedActionKind } from "@orca-newsroom/contracts";
import { parseEditionId, sha256Hex } from "./edition.js";

export interface StagedDraftRecord {
  stagedId: string;
  stagedAt: string;
  draft: EditionDraftPayload;
}

/**
 * 仓库外受保护暂存与待审提案队列（权限 0700）。
 * - newsroom-mcp 只能向此队列提交结构化定稿与个人指令提案，绝不直接触碰 Obsidian 目录；
 * - newsroom-archive 独立读取、核验校验值与原始用户消息后，再落盘到专用 Obsidian 仓库。
 */
export class StagingQueue {
  private readonly draftsDir: string;
  private readonly proposalsDir: string;

  constructor(private readonly dataDir: string) {
    this.draftsDir = path.join(dataDir, "staging", "drafts");
    this.proposalsDir = path.join(dataDir, "staging", "proposals");
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.draftsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.proposalsDir, { recursive: true, mode: 0o700 });
  }

  async stageEditionDraft(draft: EditionDraftPayload): Promise<StagedDraftRecord> {
    await this.ensureDirs();
    parseEditionId(draft.editionId);

    if (!Number.isSafeInteger(draft.revision) || draft.revision < 1) throw new Error("Invalid draft revision");
    if (draft.completeMarker !== true) {
      throw new Error("Refused incomplete edition draft: completeMarker must be true");
    }
    if (!draft.markdown.trim()) {
      throw new Error("Refused empty edition draft markdown");
    }

    const computedHash = sha256Hex(draft.markdown);
    if (draft.contentSha256 && draft.contentSha256 !== computedHash) {
      throw new Error(
        `Draft content SHA-256 mismatch (provided=${draft.contentSha256}, computed=${computedHash})`
      );
    }

    const normalizedDraft: EditionDraftPayload = {
      ...draft,
      contentSha256: computedHash
    };
    const stagedId = `${draft.editionId}-r${draft.revision}-${computedHash}`;
    const record: StagedDraftRecord = {
      stagedId,
      stagedAt: new Date().toISOString(),
      draft: normalizedDraft
    };

    const targetPath = path.join(this.draftsDir, `${stagedId}.json`);
    const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(record, null, 2), { mode: 0o600 });
    await fs.rename(tmpPath, targetPath);

    return record;
  }

  async getLatestStagedDraft(editionId: EditionId): Promise<StagedDraftRecord | null> {
    return (await this.listStagedDrafts(editionId)).at(-1) ?? null;
  }

  async listStagedDrafts(editionId?: EditionId): Promise<StagedDraftRecord[]> {
    await this.ensureDirs();
    const files = (await fs.readdir(this.draftsDir)).filter((f) => f.endsWith(".json")).sort();
    const results: StagedDraftRecord[] = [];
    for (const f of files) {
      if (editionId && !f.startsWith(`${editionId}-`)) continue;
      const raw = await fs.readFile(path.join(this.draftsDir, f), "utf8");
      const record = JSON.parse(raw) as StagedDraftRecord;
      const { draft } = record;
      if (record.stagedId + ".json" !== f || !f.startsWith(`${draft.editionId}-r${draft.revision}-`) ||
          draft.completeMarker !== true || !Number.isSafeInteger(draft.revision) || draft.revision < 1 ||
          !draft.markdown.trim() || sha256Hex(draft.markdown) !== draft.contentSha256) {
        throw new Error("Invalid staged draft");
      }
      parseEditionId(draft.editionId);
      results.push(record);
    }
    return results.sort((a, b) => a.draft.editionId.localeCompare(b.draft.editionId) ||
      a.draft.revision - b.draft.revision);
  }

  async acknowledgeDraft(record: StagedDraftRecord): Promise<void> {
    if (!/^[\d-]+-(AM|PM)-r\d+-[a-f0-9]+$/.test(record.stagedId)) throw new Error("Invalid staged ID");
    await fs.rm(path.join(this.draftsDir, record.stagedId + ".json"), { force: true });
  }

  async submitProposal(input: {
    requestId: string;
    action: ProposedActionKind;
    target: string;
    sourceUrl?: string;
    category?: string;
    reason?: string;
    payload?: Record<string, unknown>;
  }): Promise<{ proposal: ActionProposal; deduplicated: boolean }> {
    await this.ensureDirs();

    const safeRequestKey = sha256Hex(`${input.action}:${input.requestId}`).slice(0, 16);
    const filePath = path.join(this.proposalsDir, `${safeRequestKey}.json`);

    try {
      const existingRaw = await fs.readFile(filePath, "utf8");
      return { proposal: JSON.parse(existingRaw) as ActionProposal, deduplicated: true };
    } catch {
      // Not yet recorded; create new proposal
    }

    const proposal: ActionProposal = {
      proposalId: `prop-${safeRequestKey}`,
      requestId: input.requestId,
      action: input.action,
      target: input.target.trim(),
      sourceUrl: input.sourceUrl,
      category: input.category,
      reason: input.reason,
      payload: input.payload ?? {},
      createdAt: new Date().toISOString(),
      status: "pending_verification"
    };

    const tmpPath = `${filePath}.${randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(proposal, null, 2), { mode: 0o600 });
    await fs.rename(tmpPath, filePath);

    return { proposal, deduplicated: false };
  }

  async getProposal(proposalId: string): Promise<ActionProposal | null> {
    await this.ensureDirs();
    const files = (await fs.readdir(this.proposalsDir)).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const raw = await fs.readFile(path.join(this.proposalsDir, f), "utf8");
      const proposal = JSON.parse(raw) as ActionProposal;
      if (proposal.proposalId === proposalId) {
        return proposal;
      }
    }
    return null;
  }

  async updateProposalStatus(
    proposalId: string,
    status: ActionProposal["status"],
    extraPayload?: Record<string, unknown>
  ): Promise<ActionProposal | null> {
    await this.ensureDirs();
    const files = (await fs.readdir(this.proposalsDir)).filter((f) => f.endsWith(".json"));
    for (const f of files) {
      const fullPath = path.join(this.proposalsDir, f);
      const raw = await fs.readFile(fullPath, "utf8");
      const proposal = JSON.parse(raw) as ActionProposal;
      if (proposal.proposalId === proposalId) {
        const updated: ActionProposal = {
          ...proposal,
          status,
          payload: extraPayload ? { ...proposal.payload, ...extraPayload } : proposal.payload
        };
        const tmpPath = `${fullPath}.${randomUUID()}.tmp`;
        await fs.writeFile(tmpPath, JSON.stringify(updated, null, 2), { mode: 0o600 });
        await fs.rename(tmpPath, fullPath);
        return updated;
      }
    }
    return null;
  }

  async listProposals(statusFilter?: ActionProposal["status"]): Promise<ActionProposal[]> {
    await this.ensureDirs();
    const files = (await fs.readdir(this.proposalsDir)).filter((f) => f.endsWith(".json")).sort();
    const results: ActionProposal[] = [];
    for (const f of files) {
      const raw = await fs.readFile(path.join(this.proposalsDir, f), "utf8");
      const proposal = JSON.parse(raw) as ActionProposal;
      if (!statusFilter || proposal.status === statusFilter) {
        results.push(proposal);
      }
    }
    return results;
  }
}
