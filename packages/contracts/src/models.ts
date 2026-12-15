export type EditionPeriod = "AM" | "PM";

/**
 * Format: YYYY-MM-DD-AM | YYYY-MM-DD-PM (based on configured IANA timezone, default Asia/Shanghai)
 */
export type EditionId = `${number}-${number}-${number}-${EditionPeriod}`;

export type NoteKind =
  | "index"
  | "topics"
  | "preferences"
  | "event_index"
  | "sources"
  | "report"
  | "brief"
  | "ranking"
  | "event"
  | "research"
  | "collection";

export type DeliveryMode = "full" | "summary" | "preview";
export type DeliveryStatus = "pending" | "delivered" | "partial" | "failed" | "unknown";
export type ArchiveStatus = "pending" | "archived" | "failed";

export type EventLifecycleState =
  | "待核实"
  | "已确认"
  | "跟进中"
  | "已落地"
  | "已归档"
  | "已终止"
  | "已证伪";

export type ReadabilityScope =
  | "full_text"
  | "summary_only"
  | "title_only"
  | "cached_only"
  | "access_restricted";

export interface SourceDescriptor {
  id: string;
  name: string;
  adapter: string;
  kind: "rss" | "brief" | "ranking" | "builder_feed" | "official_api";
  region?: string;
  language?: string;
  category?: string;
  enabled: boolean;
  boardId?: string;
  boardKind?: string;
  period?: string;
  lastSuccessAt?: string | null;
  lastError?: string | null;
}

export interface ArticleCandidate {
  id: string;
  sourceId: string;
  sourceAdapter: string;
  title: string;
  canonicalUrl: string;
  author?: string;
  publishedAt?: string | null;
  ingestedAt: string;
  contentHash: string;
  readability: ReadabilityScope;
  summary?: string;
  content?: string;
  isRevision?: boolean;
  revisedAt?: string;
  topics?: string[];
  entities?: string[];
}

export const editorialSections = [
  "development", "ai", "infrastructure", "policy", "world", "business", "benefits", "leisure", "background"
] as const;
export type EditorialSection = typeof editorialSections[number];
export interface EditorialCandidate extends ArticleCandidate {
  section: EditorialSection;
  freshness: "new" | "revision" | "date_only" | "undated" | "backfill";
  evidence?: Array<Pick<ArticleCandidate, "id" | "sourceAdapter" | "sourceId" | "title" | "canonicalUrl" | "publishedAt" | "revisedAt">>;
}

export interface EditorialStats {
  articleCount: number;
  mergedCount: number;
  sections: Partial<Record<EditorialSection, number>>;
}

export interface RankingEntry {
  rank: number;
  itemId: string;
  title: string;
  url: string;
  summary?: string;
  metricLabel?: string;
  metricValue?: number;
  extra?: Record<string, string | number | boolean | null>;
}

export interface RankingBoardSnapshot {
  snapshotId: string;
  editionId: EditionId;
  boardId: string;
  boardName: string;
  platform: string;
  boardKind: string;
  period: string;
  adapter: string;
  capturedAt: string;
  upstreamUpdatedAt?: string | null;
  isCached?: boolean | null;
  upstreamLimit?: number | null;
  status: "ok" | "failed";
  errorReason?: string;
  lastSuccessAt?: string | null;
  items: RankingEntry[];
}

export interface BriefDocument {
  source: string;
  channel: string;
  issueId: string;
  revision: number;
  title: string;
  publishedAt?: string | null;
  receivedAt: string;
  contentHash: string;
  rawMarkdown: string;
  tags: string[];
}

export interface EditionManifest {
  editionId: EditionId;
  date: string;
  edition: "morning" | "evening";
  timezone: string;
  windowStart: string;
  windowEnd: string;
  sourceCount: number;
  candidateCount: number;
  editorial?: EditorialStats;
  briefIssueIds: string[];
  rankingSnapshotId?: string;
  missingSources: Array<{ sourceId: string; reason: string; lastSuccessAt?: string | null }>;
  createdAt: string;
}

export interface EditionEventUpdate {
  eventId: string;
  title: string;
  primaryTopic: string;
  state: EventLifecycleState;
  summary: string;
  evidenceUrls: string[];
}

export interface OpenSourcePick {
  name: string;
  repoUrl: string;
  language?: string;
  stars?: string;
  summary: string;
  category?: string;
}

export interface EditionDraftSection {
  sectionKey: string;
  order: number;
  title?: string;
  markdown: string;
  updatedAt: string;
  eventUpdates: EditionEventUpdate[];
  openSourcePicks?: OpenSourcePick[];
}

export interface EditionDraftPayload {
  editionId: EditionId;
  revision: number;
  finalizedAt: string;
  preferenceRevision: string;
  markdown: string;
  contentSha256: string;
  chatSummary?: string;
  deliveryMode?: "full" | "summary";
  tags?: string[];
  openSourcePicks?: OpenSourcePick[];
  eventUpdates: EditionEventUpdate[];
  completeMarker: true;
}

export type ProposedActionKind =
  | "collect"
  | "save_research"
  | "track_event"
  | "update_preference";

export interface ActionProposal {
  proposalId: string;
  requestId: string;
  action: ProposedActionKind;
  target: string;
  sourceUrl?: string;
  category?: string;
  reason?: string;
  payload: Record<string, unknown>;
  createdAt: string;
  status: "pending_verification" | "approved" | "rejected" | "applied";
}

export interface ClientLease {
  clientId: string;
  hostname: string;
  os: string;
  claimedAt: string;
  lastHeartbeatAt: string;
}

export interface NewsroomConfig {
  general: {
    projectName: string;
    timezone: string;
    preset: string;
    locale: string;
  };
  schedule: {
    morningPrecompile: string;
    morningCutoff: string;
    morningPublish: string;
    eveningPrecompile: string;
    eveningCutoff: string;
    eveningPublish: string;
    breakingCheckCron: string;
  };
  server: {
    baseUrl: string;
    readTokenEnv: string;
    syncTokenEnv: string;
    retentionDays: number;
  };
  client: {
    clientId: string;
    dataDir: string;
  };
  vault: {
    path: string;
    unicodeNormalization: "NFC";
    sync: {
      adapter: "git" | "s3";
      autoCommit: boolean;
      autoPush: boolean;
      remote?: string;
      branch?: string;
    };
  };
  channel: {
    adapter: "orca-chat" | "telegram" | "feishu" | "webhook";
    orca?: {
      botName: string;
      agent: string;
      runsIn: "chat" | "new";
    };
  };
  sources: {
    minifluxEnabled: boolean;
    hackerNewsApiEnabled: boolean;
    newsnowEnabled: boolean;
    dailyhotEnabled: boolean;
    followBuildersEnabled: boolean;
    aihotEnabled: boolean;
    idailyWebhookEnabled: boolean;
  };
}
