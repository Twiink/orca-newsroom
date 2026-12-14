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

export type DailyHotBoardConfig = RankingBoardConfig;

export interface DailyHotAdapterOptions {
  baseUrl: string;
  boards: DailyHotBoardConfig[];
  fetchImpl?: FetchLike;
}

interface RawDailyHotResponse {
  code?: number;
  name?: string;
  title?: string;
  fromCache?: boolean;
  updateTime?: string;
  total?: number;
  data?: Array<{
    id?: string | number;
    title?: string;
    desc?: string;
    url?: string;
    mobileUrl?: string;
    hot?: number | string;
  } | null>;
}

export class DailyHotSourceAdapter implements SourceAdapter {
  readonly id = "dailyhot";
  readonly kind = "ranking" as const;
  private readonly baseUrl: string;
  private readonly boards: Map<string, DailyHotBoardConfig>;
  private readonly fetchImpl: FetchLike;

  constructor(options: DailyHotAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.boards = new Map(options.boards.map((b) => [b.boardId, b]));
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async describe(): Promise<SourceDescriptor[]> {
    return [...this.boards.values()].map((b) => ({
      id: `dailyhot:${b.boardId}`,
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
    const cfg: DailyHotBoardConfig = this.boards.get(params.boardId) ?? {
      boardId: params.boardId,
      boardName: params.boardId,
      platform: params.boardId,
      boardKind: "hot",
      period: "realtime"
    };
    const capturedAt = new Date().toISOString();
    const snapshotId = `ranking-${params.editionId.toLowerCase()}-dailyhot-${cfg.boardId}`;

    try {
      const res = await this.fetchImpl(`${this.baseUrl}/${encodeURIComponent(cfg.upstreamId ?? cfg.boardId)}`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(RANKING_FEED_TIMEOUT_MS)
      });
      if (!res.ok) {
        throw new Error(`DailyHotApi HTTP ${res.status}`);
      }
      const body = (await res.json()) as RawDailyHotResponse;
      if (body?.code !== 200) {
        throw new Error("DailyHotApi response did not report success");
      }

      let upstreamUpdatedAt: string | null = null;
      if (body.updateTime) {
        const parsed = new Date(body.updateTime);
        if (!Number.isNaN(parsed.getTime())) {
          upstreamUpdatedAt = parsed.toISOString();
        }
      }

      const items: RankingEntry[] = [];
      for (const [idx, item] of (Array.isArray(body.data) ? body.data : []).entries()) {
        const entry = readRankingEntry(item, idx);
        if (!item || !entry) continue;
        const metricNum =
          typeof item.hot === "number" && Number.isFinite(item.hot)
            ? item.hot
            : typeof item.hot === "string" && /^\d+$/.test(item.hot)
              ? Number(item.hot)
              : undefined;
        items.push({
          ...entry,
          summary: readRankingSummary(item.desc),
          ...(Number.isFinite(metricNum) ? { metricLabel: "hot", metricValue: metricNum } : {})
        });
      }
      if (items.length === 0) throw new Error("DailyHotApi returned no usable entries");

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
        isCached: typeof body.fromCache === "boolean" ? body.fromCache : null,
        upstreamLimit: body.total ?? null,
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
        status: "failed",
        errorReason: error instanceof Error ? error.message : String(error),
        items: []
      };
    }
  }
}
