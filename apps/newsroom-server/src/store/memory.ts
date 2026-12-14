import type {
  ArticleCandidate,
  BriefDocument,
  ClientLease,
  EditionId,
  EditionManifest,
  EditorialCandidate,
  RankingBoardSnapshot,
  SourceDescriptor
} from "@orca-newsroom/contracts";
import type {
  ArticleSearchParams,
  BreakingCandidateRecord,
  BreakingDeliveryRecord,
  BriefRecord,
  EditionRecord,
  EditionStateUpdate,
  LedgerStore
} from "./types.js";

/**
 * 与 PostgresLedgerStore 契约一致的内存实现，用于单元测试、CI 与无数据库快速本地验证。
 */
export class InMemoryLedgerStore implements LedgerStore {
  private primaryLease: ClientLease | null = null;
  private readonly sources = new Map<string, SourceDescriptor>();
  private readonly cursors = new Map<string, string>();
  private readonly articles = new Map<string, ArticleCandidate & { revision: number }>();
  private readonly editions = new Map<EditionId, EditionRecord>();
  private readonly indexes = new Map<EditionId, EditorialCandidate[]>();
  private readonly rankings = new Map<string, RankingBoardSnapshot>();
  private readonly briefs = new Map<string, BriefRecord>();
  private readonly breakingCandidates = new Map<string, BreakingCandidateRecord>();
  private readonly breakingDeliveries = new Map<string, BreakingDeliveryRecord>();

  async close(): Promise<void> {
    // No external resources to close
  }

  async getPrimaryLease(): Promise<ClientLease | null> {
    return this.primaryLease ? { ...this.primaryLease } : null;
  }

  async claimPrimaryLease(input: {
    clientId: string;
    hostname: string;
    os: string;
  }): Promise<ClientLease> {
    const now = new Date().toISOString();
    this.primaryLease = {
      clientId: input.clientId,
      hostname: input.hostname,
      os: input.os,
      claimedAt: now,
      lastHeartbeatAt: now
    };
    return { ...this.primaryLease };
  }

  async heartbeatLease(clientId: string): Promise<{ ok: boolean; activeClientId: string | null }> {
    if (!this.primaryLease || this.primaryLease.clientId !== clientId) {
      return { ok: false, activeClientId: this.primaryLease?.clientId ?? null };
    }
    this.primaryLease.lastHeartbeatAt = new Date().toISOString();
    return { ok: true, activeClientId: this.primaryLease.clientId };
  }

  async upsertSourceState(descriptor: SourceDescriptor): Promise<void> {
    this.sources.set(descriptor.id, { ...descriptor });
  }

  async listSourceStates(): Promise<SourceDescriptor[]> {
    return [...this.sources.values()].sort((a, b) => a.id.localeCompare(b.id));
  }

  async getArticleCursor(adapter: string): Promise<string | undefined> {
    return this.cursors.get(adapter);
  }

  async saveArticleCursor(adapter: string, cursor: string): Promise<void> {
    this.cursors.set(adapter, cursor);
  }

  async clearAdapterError(adapter: string): Promise<void> {
    this.sources.delete(`${adapter}:adapter`);
  }

  async upsertArticles(
    articles: ArticleCandidate[]
  ): Promise<{ inserted: number; revised: number; unchanged: number }> {
    let inserted = 0;
    let revised = 0;
    let unchanged = 0;

    for (const item of articles) {
      const key = `${item.sourceAdapter}::${item.id}`;
      const existing = this.articles.get(key);
      if (!existing) {
        this.articles.set(key, { ...item, isRevision: false, revision: 1 });
        inserted += 1;
      } else if (existing.contentHash !== item.contentHash) {
        this.articles.set(key, {
          ...item,
          ingestedAt: existing.ingestedAt,
          revisedAt: item.revisedAt ?? item.ingestedAt,
          isRevision: true,
          revision: existing.revision + 1
        });
        revised += 1;
      } else {
        unchanged += 1;
      }
    }

    return { inserted, revised, unchanged };
  }

  async searchArticles(params: ArticleSearchParams): Promise<{ items: ArticleCandidate[]; total: number }> {
    const queryLower = params.query?.trim().toLowerCase();
    const filtered = [...this.articles.values()]
      .filter((item) => {
        if (this.sources.get(item.sourceId)?.enabled === false) return false;
        if (params.sourceId && item.sourceId !== params.sourceId) {
          return false;
        }
        const time = Date.parse((params.forEditorialIndex && item.revisedAt) || item.ingestedAt);
        if (params.since && (params.forEditorialIndex ? time <= Date.parse(params.since) : time < Date.parse(params.since))) return false;
        if (params.until && time > Date.parse(params.until)) return false;
        if (queryLower) {
          const hay = `${item.title} ${item.summary ?? ""} ${item.content ?? ""}`.toLowerCase();
          if (!hay.includes(queryLower)) {
            return false;
          }
        }
        return true;
      })
      .sort((a, b) => b.ingestedAt.localeCompare(a.ingestedAt));

    const offset = params.offset ?? 0;
    if (params.forEditorialIndex) return { items: filtered.map(({ content, ...row }) => row), total: filtered.length };
    const limit = params.limit ?? 50;
    return {
      items: filtered.slice(offset, offset + limit),
      total: filtered.length
    };
  }

  async getArticle(sourceAdapter: string, externalId: string): Promise<ArticleCandidate | null> {
    const hit = this.articles.get(`${sourceAdapter}::${externalId}`);
    return hit ? { ...hit } : null;
  }

  async getEditorialIndex(editionId: EditionId): Promise<EditorialCandidate[] | null> {
    return structuredClone(this.indexes.get(editionId) ?? null);
  }

  async saveEditionManifest(manifest: EditionManifest, index?: EditorialCandidate[]): Promise<EditionRecord> {
    const existing = this.editions.get(manifest.editionId);
    const now = new Date().toISOString();
    const record: EditionRecord = existing
      ? {
          ...existing,
          manifest: { ...manifest },
          updatedAt: now
        }
      : {
          editionId: manifest.editionId,
          manifest: { ...manifest },
          draftRevision: 0,
          draftSha256: null,
          preferenceRevision: null,
          archiveStatus: "pending",
          deliveryStatus: "pending",
          deliveryMode: "full",
          finalizedAt: null,
          publishedAt: null,
          updatedAt: now
        };
    if (index) this.indexes.set(manifest.editionId, structuredClone(index));
    else this.indexes.delete(manifest.editionId);
    this.editions.set(manifest.editionId, record);
    return { ...record };
  }

  async getEdition(editionId: EditionId): Promise<EditionRecord | null> {
    const hit = this.editions.get(editionId);
    return hit ? { ...hit } : null;
  }

  async listEditions(limit = 30, before?: EditionId): Promise<EditionRecord[]> {
    return [...this.editions.values()]
      .filter((e) => !before || e.editionId < before)
      .sort((a, b) => b.editionId.localeCompare(a.editionId))
      .slice(0, limit);
  }

  async updateEditionState(
    editionId: EditionId,
    patch: EditionStateUpdate
  ): Promise<EditionRecord | null> {
    const existing = this.editions.get(editionId);
    if (!existing) {
      return null;
    }
    const updated: EditionRecord = {
      ...existing,
      draftRevision: patch.draftRevision ?? existing.draftRevision,
      draftSha256: patch.draftSha256 ?? existing.draftSha256,
      preferenceRevision: patch.preferenceRevision ?? existing.preferenceRevision,
      archiveStatus: patch.archiveStatus ?? existing.archiveStatus,
      deliveryStatus: patch.deliveryStatus ?? existing.deliveryStatus,
      deliveryMode: patch.deliveryMode ?? existing.deliveryMode,
      finalizedAt: patch.finalizedAt ?? existing.finalizedAt,
      publishedAt: patch.publishedAt ?? existing.publishedAt,
      updatedAt: new Date().toISOString()
    };
    this.editions.set(editionId, updated);
    return { ...updated };
  }

  async saveRankingSnapshot(snapshot: RankingBoardSnapshot): Promise<void> {
    this.rankings.set(`${snapshot.editionId}::${snapshot.boardId}`, { ...snapshot });
  }

  async getRankingSnapshots(params: {
    editionId?: EditionId;
    boardId?: string;
    limit?: number;
  }): Promise<RankingBoardSnapshot[]> {
    const results = [...this.rankings.values()]
      .filter((s) => {
        if (params.editionId && s.editionId !== params.editionId) {
          return false;
        }
        if (params.boardId && s.boardId !== params.boardId) {
          return false;
        }
        return true;
      })
      .sort((a, b) => b.capturedAt.localeCompare(a.capturedAt));
    return results.slice(0, params.limit ?? 50);
  }

  async saveBrief(brief: BriefDocument): Promise<{ record: BriefRecord; created: boolean }> {
    const exactKey = `${brief.source}::${brief.channel}::${brief.issueId}::${brief.revision}`;
    const existing = this.briefs.get(exactKey);
    if (existing) {
      if (existing.contentHash === brief.contentHash) {
        return { record: { ...existing }, created: false };
      }
      // Same issue updated with different content -> create next revision
      const nextRev = brief.revision + 1;
      const nextKey = `${brief.source}::${brief.channel}::${brief.issueId}::${nextRev}`;
      const record: BriefRecord = { ...brief, revision: nextRev, syncedAt: null };
      this.briefs.set(nextKey, record);
      return { record: { ...record }, created: true };
    }
    const record: BriefRecord = { ...brief, syncedAt: null };
    this.briefs.set(exactKey, record);
    return { record: { ...record }, created: true };
  }

  async listBriefs(params: {
    source?: string;
    channel?: string;
    unsyncedOnly?: boolean;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
  }): Promise<BriefRecord[]> {
    const offset = Math.max(params.offset ?? 0, 0);
    const limit = params.limit ?? 50;
    return [...this.briefs.values()]
      .filter((b) => {
        if (params.source && b.source !== params.source) return false;
        if (params.channel && b.channel !== params.channel) return false;
        if (params.unsyncedOnly && b.syncedAt !== null) return false;
        if (params.since && Date.parse(b.receivedAt) < Date.parse(params.since)) return false;
        if (params.until && Date.parse(b.receivedAt) > Date.parse(params.until)) return false;
        return true;
      })
      .sort((a, b) => b.receivedAt.localeCompare(a.receivedAt) || b.issueId.localeCompare(a.issueId))
      .slice(offset, offset + limit);
  }

  async markBriefSynced(
    source: string,
    channel: string,
    issueId: string,
    revision: number
  ): Promise<boolean> {
    const key = `${source}::${channel}::${issueId}::${revision}`;
    const existing = this.briefs.get(key);
    if (!existing) return false;
    existing.syncedAt = new Date().toISOString();
    return true;
  }

  async enqueueBreakingCandidate(
    input: Omit<BreakingCandidateRecord, "detectedAt" | "status">
  ): Promise<{ record: BreakingCandidateRecord; created: boolean }> {
    const existing = this.breakingCandidates.get(input.candidateKey);
    if (existing) {
      return { record: { ...existing }, created: false };
    }
    const record: BreakingCandidateRecord = {
      ...input,
      detectedAt: new Date().toISOString(),
      status: "pending"
    };
    this.breakingCandidates.set(input.candidateKey, record);
    return { record: { ...record }, created: true };
  }

  async listPendingBreakingCandidates(limit = 20): Promise<BreakingCandidateRecord[]> {
    return [...this.breakingCandidates.values()]
      .filter((c) => c.status === "pending")
      .sort((a, b) => a.detectedAt.localeCompare(b.detectedAt))
      .slice(0, limit);
  }

  async updateBreakingCandidateStatus(
    candidateKey: string,
    status: BreakingCandidateRecord["status"],
    eventId?: string
  ): Promise<boolean> {
    const existing = this.breakingCandidates.get(candidateKey);
    if (!existing) return false;
    existing.status = status;
    if (eventId !== undefined) {
      existing.eventId = eventId;
    }
    return true;
  }

  async recordBreakingDelivery(
    input: Omit<BreakingDeliveryRecord, "deliveredAt">
  ): Promise<{ record: BreakingDeliveryRecord; deduplicated: boolean }> {
    const key = `${input.eventId}::${input.factHash}::${input.channel}`;
    const existing = this.breakingDeliveries.get(key);
    if (existing) {
      return { record: { ...existing }, deduplicated: true };
    }
    const record: BreakingDeliveryRecord = {
      ...input,
      deliveredAt: new Date().toISOString()
    };
    this.breakingDeliveries.set(key, record);
    return { record: { ...record }, deduplicated: false };
  }
}
