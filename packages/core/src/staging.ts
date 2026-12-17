import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  ActionProposal,
  EditionDraftPayload,
  EditionDraftSection,
  EditionEventUpdate,
  EditionId,
  OpenSourcePick,
  ProposedActionKind
} from "@orca-newsroom/contracts";
import { parseEditionId, sha256Hex } from "./edition.js";
import { normalizeEventId, normalizeNestedWikilinks } from "./handoff.js";

export interface StagedDraftRecord {
  stagedId: string;
  stagedAt: string;
  draft: EditionDraftPayload;
}

export interface InProgressEditionDraft {
  editionId: EditionId;
  revision: number;
  createdAt: string;
  updatedAt: string;
  sections: Record<string, EditionDraftSection>;
}

export interface InProgressDraftSummary {
  editionId: EditionId;
  revision: number;
  createdAt: string;
  updatedAt: string;
  sectionCount: number;
  totalChars: number;
  eventUpdateCount: number;
  sections: Array<{
    sectionKey: string;
    order: number;
    title?: string;
    chars: number;
    eventUpdateCount: number;
    updatedAt: string;
  }>;
}

const SECTION_KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{0,63}$/i;

function mergeEventUpdates(lists: EditionEventUpdate[][]): EditionEventUpdate[] {
  const byId = new Map<string, EditionEventUpdate>();
  for (const list of lists) {
    for (const ev of list) {
      const normalizedId = normalizeEventId(ev.eventId);
      const prev = byId.get(normalizedId);
      if (!prev) {
        byId.set(normalizedId, { ...ev, eventId: normalizedId, evidenceUrls: [...new Set(ev.evidenceUrls)] });
      } else {
        byId.set(normalizedId, {
          ...prev,
          ...ev,
          eventId: normalizedId,
          evidenceUrls: [...new Set([...prev.evidenceUrls, ...ev.evidenceUrls])]
        });
      }
    }
  }
  return [...byId.values()];
}

function mergeOpenSourcePicks(lists: Array<OpenSourcePick[] | undefined>): OpenSourcePick[] {
  const byUrl = new Map<string, OpenSourcePick>();
  for (const list of lists) {
    for (const pick of list ?? []) {
      const key = pick.repoUrl.trim().replace(/\/+$/, "").toLowerCase();
      if (!key) continue;
      byUrl.set(key, {
        name: pick.name.trim(),
        repoUrl: pick.repoUrl.trim().replace(/\/+$/, ""),
        language: pick.language?.trim() || undefined,
        stars: pick.stars?.trim() || undefined,
        summary: pick.summary.trim(),
        category: pick.category?.trim() || undefined
      });
    }
  }
  return [...byUrl.values()];
}

function sortSections(sections: Record<string, EditionDraftSection>): EditionDraftSection[] {
  return Object.values(sections).sort(
    (a, b) => a.order - b.order || a.sectionKey.localeCompare(b.sectionKey)
  );
}

/**
 * 仓库外受保护暂存与待审提案队列（权限 0700）。
 * - newsroom-mcp 只能向此队列提交结构化定稿与个人指令提案，绝不直接触碰 Obsidian 目录；
 * - newsroom-archive 独立读取、核验校验值与原始用户消息后，再落盘到专用 Obsidian 仓库。
 */
export class StagingQueue {
  private readonly draftsDir: string;
  private readonly inProgressDir: string;
  private readonly proposalsDir: string;

  constructor(private readonly dataDir: string) {
    this.draftsDir = path.join(dataDir, "staging", "drafts");
    this.inProgressDir = path.join(dataDir, "staging", "in-progress");
    this.proposalsDir = path.join(dataDir, "staging", "proposals");
  }

  private async ensureDirs(): Promise<void> {
    await fs.mkdir(this.draftsDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.inProgressDir, { recursive: true, mode: 0o700 });
    await fs.mkdir(this.proposalsDir, { recursive: true, mode: 0o700 });
  }

  private inProgressPath(editionId: EditionId, revision: number): string {
    parseEditionId(editionId);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error("Invalid draft revision");
    }
    return path.join(this.inProgressDir, `${editionId}-r${revision}.json`);
  }

  private inProgressSectionsDir(editionId: EditionId, revision: number): string {
    parseEditionId(editionId);
    if (!Number.isSafeInteger(revision) || revision < 1) {
      throw new Error("Invalid draft revision");
    }
    return path.join(this.inProgressDir, `${editionId}-r${revision}.d`);
  }

  private async readInProgressRaw(editionId: EditionId, revision: number): Promise<InProgressEditionDraft | null> {
    await this.ensureDirs();
    const legacyPath = this.inProgressPath(editionId, revision);
    let legacy: InProgressEditionDraft | null = null;
    try {
      const raw = await fs.readFile(legacyPath, "utf8");
      legacy = JSON.parse(raw) as InProgressEditionDraft;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const sectionsDir = this.inProgressSectionsDir(editionId, revision);
    let sectionFiles: string[] = [];
    try {
      sectionFiles = (await fs.readdir(sectionsDir)).filter((f) => f.endsWith(".json")).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    if (!legacy && sectionFiles.length === 0) {
      return null;
    }

    const sections: Record<string, EditionDraftSection> = { ...(legacy?.sections ?? {}) };
    let createdAt = legacy?.createdAt ?? "";
    let updatedAt = legacy?.updatedAt ?? "";

    for (const file of sectionFiles) {
      let parsed: EditionDraftSection;
      try {
        const raw = await fs.readFile(path.join(sectionsDir, file), "utf8");
        parsed = JSON.parse(raw) as EditionDraftSection;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        throw error;
      }
      if (!parsed?.sectionKey || typeof parsed.markdown !== "string") continue;
      const prev = sections[parsed.sectionKey];
      if (!prev || (parsed.updatedAt && (!prev.updatedAt || parsed.updatedAt >= prev.updatedAt))) {
        sections[parsed.sectionKey] = parsed;
      }
      if (parsed.updatedAt) {
        if (!createdAt || parsed.updatedAt < createdAt) createdAt = parsed.updatedAt;
        if (!updatedAt || parsed.updatedAt > updatedAt) updatedAt = parsed.updatedAt;
      }
    }

    const now = new Date().toISOString();
    return {
      editionId,
      revision,
      createdAt: createdAt || now,
      updatedAt: updatedAt || now,
      sections
    };
  }

  private summarizeInProgress(state: InProgressEditionDraft): InProgressDraftSummary {
    const ordered = sortSections(state.sections);
    const mergedEvents = mergeEventUpdates(ordered.map((s) => s.eventUpdates));
    return {
      editionId: state.editionId,
      revision: state.revision,
      createdAt: state.createdAt,
      updatedAt: state.updatedAt,
      sectionCount: ordered.length,
      totalChars: ordered.reduce((sum, s) => sum + s.markdown.length, 0),
      eventUpdateCount: mergedEvents.length,
      sections: ordered.map((s) => ({
        sectionKey: s.sectionKey,
        order: s.order,
        title: s.title,
        chars: s.markdown.length,
        eventUpdateCount: s.eventUpdates.length,
        updatedAt: s.updatedAt
      }))
    };
  }

  async upsertDraftSection(input: {
    editionId: EditionId;
    revision: number;
    sectionKey: string;
    order: number;
    title?: string;
    markdown: string;
    eventUpdates?: EditionEventUpdate[];
    openSourcePicks?: OpenSourcePick[];
  }): Promise<InProgressDraftSummary> {
    await this.ensureDirs();
    parseEditionId(input.editionId);
    if (!Number.isSafeInteger(input.revision) || input.revision < 1) {
      throw new Error("Invalid draft revision");
    }
    if (!SECTION_KEY_PATTERN.test(input.sectionKey)) {
      throw new Error("Invalid section_key: must match /^[a-z0-9][a-z0-9_-]{0,63}$/i");
    }
    if (!Number.isFinite(input.order)) {
      throw new Error("Invalid section order");
    }
    const trimmed = normalizeNestedWikilinks(input.markdown.trim());
    if (!trimmed) {
      throw new Error("Refused empty section markdown");
    }

    const now = new Date().toISOString();
    const section: EditionDraftSection = {
      sectionKey: input.sectionKey,
      order: input.order,
      title: input.title?.trim() || undefined,
      markdown: trimmed,
      updatedAt: now,
      eventUpdates: mergeEventUpdates([input.eventUpdates ?? []]),
      openSourcePicks: mergeOpenSourcePicks([input.openSourcePicks])
    };

    // 每章节单独原子落盘，避免模型并行调用多个 write_edition_section 时读改写互相覆盖丢章。
    const sectionsDir = this.inProgressSectionsDir(input.editionId, input.revision);
    await fs.mkdir(sectionsDir, { recursive: true, mode: 0o700 });
    const sectionFile = path.join(sectionsDir, `${input.sectionKey}.json`);
    const tmpPath = `${sectionFile}.${randomUUID()}.tmp`;
    await fs.writeFile(tmpPath, JSON.stringify(section, null, 2), { mode: 0o600 });
    await fs.rename(tmpPath, sectionFile);

    const state = await this.readInProgressRaw(input.editionId, input.revision);
    return this.summarizeInProgress(
      state ?? {
        editionId: input.editionId,
        revision: input.revision,
        createdAt: now,
        updatedAt: now,
        sections: { [input.sectionKey]: section }
      }
    );
  }

  async getInProgressDraftStatus(editionId: EditionId, revision = 1): Promise<InProgressDraftSummary | null> {
    const state = await this.readInProgressRaw(editionId, revision);
    return state ? this.summarizeInProgress(state) : null;
  }

  async assembleInProgressDraft(
    editionId: EditionId,
    revision: number,
    extraEventUpdates: EditionEventUpdate[] = [],
    extraOpenSourcePicks: OpenSourcePick[] = []
  ): Promise<{
    markdown: string;
    eventUpdates: EditionEventUpdate[];
    openSourcePicks: OpenSourcePick[];
    sections: EditionDraftSection[];
  }> {
    const state = await this.readInProgressRaw(editionId, revision);
    if (!state) {
      throw new Error(`No in-progress sections found for ${editionId} r${revision}`);
    }
    const ordered = sortSections(state.sections);
    if (ordered.length === 0) {
      throw new Error(`No in-progress sections found for ${editionId} r${revision}`);
    }
    const markdown = ordered.map((s) => s.markdown.trim()).join("\n\n");
    const eventUpdates = mergeEventUpdates([...ordered.map((s) => s.eventUpdates), extraEventUpdates]);
    const openSourcePicks = mergeOpenSourcePicks([...ordered.map((s) => s.openSourcePicks), extraOpenSourcePicks]);
    return { markdown, eventUpdates, openSourcePicks, sections: ordered };
  }

  async clearInProgressDraft(editionId: EditionId, revision: number): Promise<void> {
    await this.ensureDirs();
    const filePath = this.inProgressPath(editionId, revision);
    const sectionsDir = this.inProgressSectionsDir(editionId, revision);
    await Promise.all([
      fs.rm(filePath, { force: true }),
      fs.rm(sectionsDir, { recursive: true, force: true })
    ]);
  }

  /**
   * 清理超过 maxAgeMs 未更新的残留分章草稿，防止历史中断或未完成修订长期堆积。
   */
  async pruneStaleInProgressDrafts(maxAgeMs = 48 * 3600_000, nowMs = Date.now()): Promise<string[]> {
    await this.ensureDirs();
    const entries = await fs.readdir(this.inProgressDir, { withFileTypes: true });
    const removed: string[] = [];
    for (const entry of entries) {
      const fullPath = path.join(this.inProgressDir, entry.name);
      try {
        const stat = await fs.stat(fullPath);
        if (nowMs - stat.mtimeMs > maxAgeMs) {
          await fs.rm(fullPath, { recursive: true, force: true });
          removed.push(entry.name);
        }
      } catch {
        // Ignore vanished entries
      }
    }
    return removed;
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
      eventUpdates: mergeEventUpdates([draft.eventUpdates]),
      openSourcePicks: draft.openSourcePicks ? mergeOpenSourcePicks([draft.openSourcePicks]) : undefined,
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
