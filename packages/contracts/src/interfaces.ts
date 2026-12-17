import type {
  ArticleCandidate,
  BriefDocument,
  DeliveryMode,
  DeliveryStatus,
  EditionId,
  RankingBoardSnapshot,
  SourceDescriptor
} from "./models.js";

/**
 * 1. 可插拔信源适配器接口
 * 用于统一 Miniflux / NewsNow / DailyHotApi / HN API / Follow Builders / AIHOT / iDaily 等接入。
 */
export interface SourceAdapter {
  readonly id: string;
  readonly kind: SourceDescriptor["kind"];
  describe(): Promise<SourceDescriptor[]>;
  fetchArticles?(params: {
    since?: string;
    until?: string;
    cursor?: string;
    limit?: number;
    includeRecentRevisions?: boolean;
  }): Promise<{ items: ArticleCandidate[]; nextCursor?: string; hasMore?: boolean }>;
  fetchRanking?(params: {
    boardId: string;
    editionId: EditionId;
  }): Promise<RankingBoardSnapshot>;
  fetchBriefs?(params: { since?: string }): Promise<BriefDocument[]>;
}

/**
 * 2. 模型执行器抽象（默认适配 Orca + Codex，可扩展独立 CLI 或其他兼容 MCP 的 Agent）
 */
export interface AgentRunner {
  readonly id: string;
  healthCheck(): Promise<{ ok: boolean; details: string }>;
  triggerScheduledTask?(params: {
    taskName: string;
    editionId?: EditionId;
    prompt: string;
  }): Promise<{ accepted: boolean; runId?: string; note?: string }>;
}

/**
 * 3. 投递通道抽象（内置 Orca Home Chat、Telegram、飞书与通用 Webhook 实现）
 */
export interface DeliverySegment {
  index: number;
  total: number;
  title: string;
  markdown: string;
}

export interface DeliveryReceipt {
  channel: string;
  editionId?: EditionId;
  mode: DeliveryMode;
  status: DeliveryStatus;
  deliveredAt?: string;
  messageIds?: string[];
  error?: string;
}

export interface DeliveryChannel {
  readonly id: string;
  readonly supportsProactiveSegmentation: boolean;
  readonly maxMessageCodeUnits?: number;
  hasAssistantMessage?(markdown: string): Promise<boolean>;
  getChatState?(): Promise<"working" | "done" | "unknown">;
  healthCheck(): Promise<{ ok: boolean; details: string }>;
  deliver?(params: {
    editionId?: EditionId;
    mode: DeliveryMode;
    segments: DeliverySegment[];
  }): Promise<DeliveryReceipt>;
  verifyLatestUserMessage?(params: {
    expectedAction?: "collect" | "save_research" | "track_event" | "update_preference";
    expectedTarget: string;
    maxMessages?: number;
  }): Promise<{ verified: boolean; userMessageText?: string; reason?: string }>;
}

/**
 * 4. Obsidian 仓库同步抽象（内置 Git 与 S3 兼容对象存储实现）
 */
export interface VaultSyncResult {
  adapter: string;
  changedFiles: string[];
  committed: boolean;
  pushed: boolean;
  revision?: string;
  note?: string;
}

export interface VaultSyncAdapter {
  readonly id: string;
  healthCheck(vaultRoot: string): Promise<{ ok: boolean; details: string }>;
  pull(vaultRoot: string): Promise<{ updated: boolean; note?: string }>;
  sync(params: {
    vaultRoot: string;
    message: string;
    paths?: string[];
  }): Promise<VaultSyncResult>;
}
