import type {
  EditionId,
  RankingBoardSnapshot,
  RankingEntry,
  SourceAdapter,
  SourceDescriptor
} from "@orca-newsroom/contracts";
import type { FetchLike } from "./miniflux.js";
import { RANKING_FEED_TIMEOUT_MS } from "./ranking-feed.js";

export interface HackerNewsAdapterOptions {
  baseUrl?: string;
  maxItems?: number;
  concurrency?: number;
  fetchImpl?: FetchLike;
}

interface RawHnItem {
  id: number;
  title?: string;
  url?: string;
  score?: number;
  descendants?: number;
  by?: string;
}

const BOARD_ENDPOINTS: Record<string, { endpoint: string; name: string; boardKind: string }> = {
  "hn-top": { endpoint: "/v0/topstories.json", name: "Hacker News Top", boardKind: "top" },
  "hn-show": { endpoint: "/v0/showstories.json", name: "Show HN", boardKind: "show" }
};

export class HackerNewsSourceAdapter implements SourceAdapter {
  readonly id = "hacker-news-api";
  readonly kind = "official_api" as const;
  private readonly baseUrl: string;
  private readonly maxItems: number;
  private readonly concurrency: number;
  private readonly fetchImpl: FetchLike;

  constructor(options: HackerNewsAdapterOptions = {}) {
    this.baseUrl = (options.baseUrl ?? "https://hacker-news.firebaseio.com").replace(/\/+$/, "");
    this.maxItems = options.maxItems ?? 100;
    this.concurrency = options.concurrency ?? 10;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async describe(): Promise<SourceDescriptor[]> {
    return Object.entries(BOARD_ENDPOINTS).map(([boardId, info]) => ({
      id: boardId,
      name: info.name,
      adapter: this.id,
      kind: "official_api",
      region: "global",
      language: "en",
      enabled: true,
      boardId,
      boardKind: info.boardKind,
      period: "realtime"
    }));
  }

  async fetchRanking(params: {
    boardId: string;
    editionId: EditionId;
  }): Promise<RankingBoardSnapshot> {
    const info = BOARD_ENDPOINTS[params.boardId];
    const capturedAt = new Date().toISOString();
    const snapshotId = `ranking-${params.editionId.toLowerCase()}-${params.boardId}`;

    if (!info) {
      return {
        snapshotId,
        editionId: params.editionId,
        boardId: params.boardId,
        boardName: params.boardId,
        platform: "hackernews",
        boardKind: "unknown",
        period: "realtime",
        adapter: this.id,
        capturedAt,
        status: "failed",
        errorReason: `Unsupported Hacker News boardId: ${params.boardId}`,
        items: []
      };
    }

    try {
      const idsRes = await this.fetchImpl(`${this.baseUrl}${info.endpoint}`, {
        signal: AbortSignal.timeout(RANKING_FEED_TIMEOUT_MS)
      });
      if (!idsRes.ok) {
        throw new Error(`HN API ${info.endpoint} returned HTTP ${idsRes.status}`);
      }
      const allIds = (await idsRes.json()) as number[];
      const targetIds = allIds.slice(0, this.maxItems);

      const entries: RankingEntry[] = new Array(targetIds.length);
      let cursor = 0;

      const worker = async (): Promise<void> => {
        while (cursor < targetIds.length) {
          const idx = cursor;
          cursor += 1;
          const itemId = targetIds[idx]!;
          const discussionUrl = `https://news.ycombinator.com/item?id=${itemId}`;
          try {
            const itemRes = await this.fetchImpl(`${this.baseUrl}/v0/item/${itemId}.json`, {
              signal: AbortSignal.timeout(RANKING_FEED_TIMEOUT_MS)
            });
            if (!itemRes.ok) {
              throw new Error(`HTTP ${itemRes.status}`);
            }
            const raw = (await itemRes.json()) as RawHnItem | null;
            if (!raw || !raw.title) {
              entries[idx] = {
                rank: idx + 1,
                itemId: String(itemId),
                title: `[详情缺失 #${itemId}]`,
                url: discussionUrl,
                extra: { detailMissing: true }
              };
            } else {
              entries[idx] = {
                rank: idx + 1,
                itemId: String(itemId),
                title: raw.title,
                url: raw.url ?? discussionUrl,
                metricLabel: "points",
                metricValue: raw.score ?? 0,
                extra: {
                  comments: raw.descendants ?? 0,
                  discussionUrl,
                  author: raw.by ?? null
                }
              };
            }
          } catch {
            // 详情获取失败时保留原排名占位，不破坏有序序列
            entries[idx] = {
              rank: idx + 1,
              itemId: String(itemId),
              title: `[详情获取失败 #${itemId}]`,
              url: discussionUrl,
              extra: { detailMissing: true }
            };
          }
        }
      };

      const workers = Array.from({ length: Math.min(this.concurrency, targetIds.length) }, () =>
        worker()
      );
      await Promise.all(workers);

      return {
        snapshotId,
        editionId: params.editionId,
        boardId: params.boardId,
        boardName: info.name,
        platform: "hackernews",
        boardKind: info.boardKind,
        period: "realtime",
        adapter: this.id,
        capturedAt,
        upstreamUpdatedAt: null,
        isCached: false,
        upstreamLimit: allIds.length,
        status: "ok",
        lastSuccessAt: capturedAt,
        items: entries
      };
    } catch (error) {
      return {
        snapshotId,
        editionId: params.editionId,
        boardId: params.boardId,
        boardName: info.name,
        platform: "hackernews",
        boardKind: info.boardKind,
        period: "realtime",
        adapter: this.id,
        capturedAt,
        status: "failed",
        errorReason: error instanceof Error ? error.message : String(error),
        items: []
      };
    }
  }
}
