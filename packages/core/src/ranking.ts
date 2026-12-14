import type { RankingBoardSnapshot, RankingEntry } from "@orca-newsroom/contracts";

export interface RankingItemDiff {
  itemId: string;
  title: string;
  url: string;
  previousRank: number | null;
  currentRank: number | null;
  rankDelta: number | null; // positive = moved up (e.g. 3 -> 1 => +2)
  previousMetric: number | null;
  currentMetric: number | null;
  metricDelta: number | null;
  changeKind: "new" | "dropped" | "moved_up" | "moved_down" | "steady";
}

export interface RankingComparisonResult {
  comparable: boolean;
  reason?: string;
  boardId: string;
  platform: string;
  boardKind: string;
  period: string;
  diffs: RankingItemDiff[];
}

export function isRankedBoard(boardKind: string): boolean {
  return boardKind !== "latest" && boardKind !== "list";
}

/**
 * 同口径比较两次榜单快照（如早间 vs 晚间）。
 * 仅在同平台、同榜种、同周期且两次采样均成功时给出升降；否则显式标记不可比原因。
 */
export function compareRankingSnapshots(
  previous: RankingBoardSnapshot,
  current: RankingBoardSnapshot
): RankingComparisonResult {
  const base = {
    boardId: current.boardId,
    platform: current.platform,
    boardKind: current.boardKind,
    period: current.period
  };

  if (previous.status !== "ok" || current.status !== "ok") {
    return {
      ...base,
      comparable: false,
      reason: `Snapshot unavailable (previous=${previous.status}, current=${current.status})`,
      diffs: []
    };
  }

  if (
    previous.boardId !== current.boardId ||
    previous.platform !== current.platform ||
    previous.boardKind !== current.boardKind ||
    previous.period !== current.period
  ) {
    return {
      ...base,
      comparable: false,
      reason: "Board ID, platform, kind, or period mismatch",
      diffs: []
    };
  }

  if (!isRankedBoard(current.boardKind)) {
    return {
      ...base,
      comparable: false,
      reason: "List order does not indicate rank",
      diffs: []
    };
  }

  const prevById = new Map<string, RankingEntry>();
  for (const item of previous.items) {
    prevById.set(item.itemId, item);
  }

  const currById = new Map<string, RankingEntry>();
  for (const item of current.items) {
    currById.set(item.itemId, item);
  }

  const diffs: RankingItemDiff[] = [];

  for (const item of current.items) {
    const prev = prevById.get(item.itemId);
    const previousRank = prev ? prev.rank : null;
    const rankDelta = prev ? prev.rank - item.rank : null;
    const previousMetric = prev?.metricValue ?? null;
    const currentMetric = item.metricValue ?? null;
    const metricDelta =
      previousMetric !== null && currentMetric !== null ? currentMetric - previousMetric : null;

    let changeKind: RankingItemDiff["changeKind"];
    if (!prev) {
      changeKind = "new";
    } else if (rankDelta! > 0) {
      changeKind = "moved_up";
    } else if (rankDelta! < 0) {
      changeKind = "moved_down";
    } else {
      changeKind = "steady";
    }

    diffs.push({
      itemId: item.itemId,
      title: item.title,
      url: item.url,
      previousRank,
      currentRank: item.rank,
      rankDelta,
      previousMetric,
      currentMetric,
      metricDelta,
      changeKind
    });
  }

  for (const prev of previous.items) {
    if (!currById.has(prev.itemId)) {
      diffs.push({
        itemId: prev.itemId,
        title: prev.title,
        url: prev.url,
        previousRank: prev.rank,
        currentRank: null,
        rankDelta: null,
        previousMetric: prev.metricValue ?? null,
        currentMetric: null,
        metricDelta: null,
        changeKind: "dropped"
      });
    }
  }

  return {
    ...base,
    comparable: true,
    diffs
  };
}
