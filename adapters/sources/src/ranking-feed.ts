import type { RankingEntry } from "@orca-newsroom/contracts";

export interface RankingBoardConfig {
  boardId: string;
  upstreamId?: string;
  boardName: string;
  platform: string;
  boardKind: string;
  period: string;
}

interface RawRankingEntry {
  id?: number | string;
  title?: string;
  url?: string;
  mobileUrl?: string;
}

export const RANKING_FEED_TIMEOUT_MS = 12_000;

function publicHttpUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) {
      return url.href;
    }
  } catch {
    return undefined;
  }
}

export function readRankingEntry(item: RawRankingEntry | null, index: number): RankingEntry | undefined {
  const title = typeof item?.title === "string" ? item.title.trim() : "";
  if (!item || !title) return undefined;
  const url = publicHttpUrl(item.url) ?? publicHttpUrl(item.mobileUrl);
  if (!url) return undefined;
  return {
    rank: index + 1,
    itemId: String(item.id ?? url),
    title,
    url
  };
}

export function readRankingSummary(value: unknown): string | undefined {
  return typeof value === "string" ? value.trim().slice(0, 500) || undefined : undefined;
}
