import type {
  ArchiveStatus,
  ArticleCandidate,
  BriefDocument,
  ClientLease,
  DeliveryMode,
  DeliveryStatus,
  EditionId,
  EditionManifest,
  EditorialCandidate,
  RankingBoardSnapshot,
  SourceDescriptor
} from "@orca-newsroom/contracts";

export interface EditionRecord {
  editionId: EditionId;
  manifest: EditionManifest;
  draftRevision: number;
  draftSha256: string | null;
  preferenceRevision: string | null;
  archiveStatus: ArchiveStatus;
  deliveryStatus: DeliveryStatus;
  deliveryMode: DeliveryMode;
  finalizedAt: string | null;
  publishedAt: string | null;
  updatedAt: string;
}

export interface UpsertArticleResult {
  article: ArticleCandidate;
  created: boolean;
  revised: boolean;
}

export interface BriefRecord extends BriefDocument {
  syncedAt: string | null;
}

export interface ArticleSearchParams {
  query?: string;
  sourceId?: string;
  since?: string;
  until?: string;
  limit?: number;
  offset?: number;
  /** 截稿时按入库或修订时间读取整窗元数据。正文仍由单篇接口核实。 */
  forEditorialIndex?: boolean;
}

export interface EditionStateUpdate {
  draftRevision?: number;
  draftSha256?: string;
  preferenceRevision?: string;
  archiveStatus?: ArchiveStatus;
  deliveryStatus?: DeliveryStatus;
  deliveryMode?: DeliveryMode;
  finalizedAt?: string;
  publishedAt?: string;
}

export interface BreakingCandidateRecord {
  candidateKey: string;
  sourceId: string;
  title: string;
  canonicalUrl: string;
  factHash: string;
  detectedAt: string;
  status: "pending" | "dispatched" | "dismissed" | "superseded";
  eventId?: string | null;
  payload: Record<string, unknown>;
}

export interface BreakingDeliveryRecord {
  eventId: string;
  factHash: string;
  channel: string;
  deliveredAt: string;
  summary: string;
  evidenceUrls: string[];
}

export interface LedgerStore {
  close(): Promise<void>;

  // Single-active primary client lease
  getPrimaryLease(): Promise<ClientLease | null>;
  claimPrimaryLease(input: { clientId: string; hostname: string; os: string }): Promise<ClientLease>;
  heartbeatLease(clientId: string): Promise<{ ok: boolean; activeClientId: string | null }>;

  // Sources
  upsertSourceState(descriptor: SourceDescriptor & { cursor?: string | null }): Promise<void>;
  listSourceStates(): Promise<SourceDescriptor[]>;
  getArticleCursor(adapter: string): Promise<string | undefined>;
  saveArticleCursor(adapter: string, cursor: string): Promise<void>;
  clearAdapterError(adapter: string): Promise<void>;

  // Articles
  upsertArticles(articles: ArticleCandidate[]): Promise<{ inserted: number; revised: number; unchanged: number }>;
  searchArticles(params: ArticleSearchParams): Promise<{ items: ArticleCandidate[]; total: number }>;
  getArticle(sourceAdapter: string, externalId: string): Promise<ArticleCandidate | null>;

  // Editions
  saveEditionManifest(manifest: EditionManifest, index?: EditorialCandidate[]): Promise<EditionRecord>;
  getEditorialIndex(editionId: EditionId): Promise<EditorialCandidate[] | null>;
  getEdition(editionId: EditionId): Promise<EditionRecord | null>;
  listEditions(limit?: number, before?: EditionId): Promise<EditionRecord[]>;
  updateEditionState(editionId: EditionId, patch: EditionStateUpdate): Promise<EditionRecord | null>;

  // Rankings
  saveRankingSnapshot(snapshot: RankingBoardSnapshot): Promise<void>;
  getRankingSnapshots(params: { editionId?: EditionId; boardId?: string; limit?: number }): Promise<RankingBoardSnapshot[]>;

  // Briefs
  saveBrief(brief: BriefDocument): Promise<{ record: BriefRecord; created: boolean }>;
  listBriefs(params: {
    source?: string;
    channel?: string;
    unsyncedOnly?: boolean;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
  }): Promise<BriefRecord[]>;
  markBriefSynced(source: string, channel: string, issueId: string, revision: number): Promise<boolean>;

  // Breaking News Candidates & Deduplicated Deliveries
  enqueueBreakingCandidate(
    input: Omit<BreakingCandidateRecord, "detectedAt" | "status">
  ): Promise<{ record: BreakingCandidateRecord; created: boolean }>;
  listPendingBreakingCandidates(limit?: number): Promise<BreakingCandidateRecord[]>;
  updateBreakingCandidateStatus(
    candidateKey: string,
    status: BreakingCandidateRecord["status"],
    eventId?: string
  ): Promise<boolean>;
  recordBreakingDelivery(
    input: Omit<BreakingDeliveryRecord, "deliveredAt">
  ): Promise<{ record: BreakingDeliveryRecord; deduplicated: boolean }>;
}
