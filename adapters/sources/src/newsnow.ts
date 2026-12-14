import type {
  EditionId,
  RankingBoardSnapshot,
  RankingEntry,
  SourceAdapter,
  SourceDescriptor
} from "@orca-newsroom/contracts";
import type { FetchLike } from "./miniflux.js";
import {
  readRankingEntry,
  readRankingSummary,
  RANKING_FEED_TIMEOUT_MS,
  type RankingBoardConfig
} from "./ranking-feed.js";

export type NewsNowBoardConfig = RankingBoardConfig;

export interface NewsNowAdapterOptions {
  baseUrl: string;
  boards: NewsNowBoardConfig[];
  fetchImpl?: FetchLike;
}

interface RawNewsNowResponse {
  status?: "success" | "cache" | string;
  id?: string;
  updatedTime?: number | string;
  items?: Array<{
    id?: string | number;
    title?: string;
    url?: string;
    mobileUrl?: string;
    extra?: { info?: string; hover?: string };
  } | null>;
}

export class NewsNowSourceAdapter implements SourceAdapter {
  readonly id = "newsnow";
  readonly kind = "ranking" as const;
  private readonly baseUrl: string;
  private readonly boards: Map<string, NewsNowBoardConfig>;
  private readonly fetchImpl: FetchLike;

  constructor(options: NewsNowAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.boards = new Map(options.boards.map((b) => [b.boardId, b]));
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async describe(): Promise<SourceDescriptor[]> {
    return [...this.boards.values()].map((b) => ({
      id: `newsnow:${b.boardId}`,
      name: b.boardName,
      adapter: this.id,
      kind: "ranking",
      enabled: true,
      boardId: b.boardId,
      boardKind: b.boardKind,
      period: b.period
    }));
  }

  async fetchRanking(params: {
    boardId: string;
    editionId: EditionId;
  }): Promise<RankingBoardSnapshot> {
    const cfg: NewsNowBoardConfig = this.boards.get(params.boardId) ?? {
      boardId: params.boardId,
      boardName: params.boardId,
      platform: params.boardId,
      boardKind: "hot",
      period: "daily"
    };
    const capturedAt = new Date().toISOString();
    const snapshotId = `ranking-${params.editionId.toLowerCase()}-newsnow-${cfg.boardId}`;

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/api/s?id=${encodeURIComponent(cfg.upstreamId ?? cfg.boardId)}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(RANKING_FEED_TIMEOUT_MS)
      });
      if (!res.ok) {
        throw new Error(`NewsNow HTTP ${res.status}`);
      }
      const data = (await res.json()) as RawNewsNowResponse;
      if (data?.status !== "success" && data?.status !== "cache") {
        throw new Error("NewsNow response did not report success");
      }
      const isCached = data.status === "cache";

      // NewsNow 部分返回路径会把请求时间与缓存内容混用，这里仅在存在明确时间戳时转换并如实标注缓存状态
      let upstreamUpdatedAt: string | null = null;
      if (typeof data.updatedTime === "number" || (typeof data.updatedTime === "string" && data.updatedTime.trim())) {
        const parsed = new Date(data.updatedTime);
        if (!Number.isNaN(parsed.getTime())) {
          upstreamUpdatedAt = parsed.toISOString();
        }
      }

      const items: RankingEntry[] = [];
      for (const [index, item] of (Array.isArray(data.items) ? data.items : []).entries()) {
        const entry = readRankingEntry(item, index);
        if (!entry) continue;
        items.push({
          ...entry,
          summary: readRankingSummary(item?.extra?.hover) ?? readRankingSummary(item?.extra?.info)
        });
      }
      if (items.length === 0) throw new Error("NewsNow returned no usable entries");

      return {
        snapshotId,
        editionId: params.editionId,
        boardId: cfg.boardId,
        boardName: cfg.boardName,
        platform: cfg.platform,
        boardKind: cfg.boardKind,
        period: cfg.period,
        adapter: this.id,
        capturedAt,
        upstreamUpdatedAt,
        isCached,
        upstreamLimit: 30, // NewsNow 单源默认最多返回 30 条，显式标明上游限量
        status: "ok",
        lastSuccessAt: capturedAt,
        items
      };
    } catch (error) {
      return {
        snapshotId,
        editionId: params.editionId,
        boardId: cfg.boardId,
        boardName: cfg.boardName,
        platform: cfg.platform,
        boardKind: cfg.boardKind,
        period: cfg.period,
        adapter: this.id,
        capturedAt,
        upstreamUpdatedAt: null,
        isCached: null,
        upstreamLimit: 30,
        status: "failed",
        errorReason: error instanceof Error ? error.message : String(error),
        items: []
      };
    }
  }
}
