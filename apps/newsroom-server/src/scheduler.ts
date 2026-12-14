import { SourceRegistry } from "@orca-newsroom/adapter-sources";
import type { EditionId, EditionManifest } from "@orca-newsroom/contracts";
import {
  evaluateBreakingCandidate,
  formatEditionId,
  parseEditionId
} from "@orca-newsroom/core";
import type { EditionRecord, LedgerStore } from "./store/index.js";
import { readEditorialWindow } from "./editorial.js";

export interface NewsroomSchedulerOptions {
  registry: SourceRegistry;
  store: LedgerStore;
  timezone?: string;
  pollIntervalMinutes?: number;
  morningCutoff?: string; // HH:MM in configured timezone, default 08:45
  eveningCutoff?: string; // HH:MM in configured timezone, default 20:45
  nowImpl?: () => Date;
  logger?: {
    info(msg: string, meta?: unknown): void;
    error(msg: string, meta?: unknown): void;
  };
}

export interface PollCycleSummary {
  articlesInserted: number;
  articlesRevised: number;
  briefsSaved: number;
  breakingQueued: number;
  errors: Array<{ adapterId: string; error: string }>;
}

export interface FreezeCycleSummary {
  editionId: EditionId;
  poll: PollCycleSummary;
  rankingsCaptured: number;
  rankingsFailed: number;
  edition: EditionRecord;
}

function getZonedDateAndTime(date: Date, timeZone: string): { dateYmd: string; hhmm: string } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);

  const map = new Map(parts.map((p) => [p.type, p.value]));
  const dateYmd = `${map.get("year")}-${map.get("month")}-${map.get("day")}`;
  const hour = map.get("hour") === "24" ? "00" : (map.get("hour") ?? "00");
  const minute = map.get("minute") ?? "00";
  return { dateYmd, hhmm: `${hour}:${minute}` };
}

function extractBoardId(descriptorId: string, adapterId: string): string {
  const prefix = `${adapterId}:`;
  return descriptorId.startsWith(prefix) ? descriptorId.slice(prefix.length) : descriptorId;
}

const RANKING_CONCURRENCY_PER_ADAPTER = 4;

/**
 * Server 端内置周期采集、早晚榜单采样与期次自动冻结调度器。
 * 单源失败不会中断整轮采集，所有异常均记录至 source_states 并在期次清单中如实披露。
 */
export class NewsroomScheduler {
  private readonly registry: SourceRegistry;
  private readonly store: LedgerStore;
  private readonly timezone: string;
  private readonly pollIntervalMs: number;
  private readonly morningCutoff: string;
  private readonly eveningCutoff: string;
  private readonly nowImpl: () => Date;
  private readonly logger: NonNullable<NewsroomSchedulerOptions["logger"]>;

  private pollTimer: NodeJS.Timeout | null = null;
  private cutoffTimer: NodeJS.Timeout | null = null;
  private readonly triggeredSlots = new Set<string>();
  private runningPoll?: Promise<PollCycleSummary>;

  constructor(options: NewsroomSchedulerOptions) {
    this.registry = options.registry;
    this.store = options.store;
    this.timezone = options.timezone ?? "Asia/Shanghai";
    this.pollIntervalMs = Math.max(options.pollIntervalMinutes ?? 15, 1) * 60_000;
    this.morningCutoff = options.morningCutoff ?? "08:45";
    this.eveningCutoff = options.eveningCutoff ?? "20:45";
    this.nowImpl = options.nowImpl ?? (() => new Date());
    this.logger = options.logger ?? {
      info: () => {},
      error: () => {}
    };
  }

  runPollOnce(): Promise<PollCycleSummary> {
    // 截稿和轮询可能同时到达。复用同一个进行中的采集结果，避免冻结半页数据。
    this.runningPoll ??= this.pollAdapters().finally(() => {
      this.runningPoll = undefined;
    });
    return this.runningPoll;
  }

  private async pollAdapters(): Promise<PollCycleSummary> {
    const summary: PollCycleSummary = {
      articlesInserted: 0,
      articlesRevised: 0,
      briefsSaved: 0,
      breakingQueued: 0,
      errors: []
    };

    const nowIso = this.nowImpl().toISOString();
    for (const adapter of this.registry.list()) {
      if (adapter.fetchArticles) {
        try {
          let cursor = await this.store.getArticleCursor(adapter.id);
          let firstPage = true;
          for (;;) {
            const res = await adapter.fetchArticles({ limit: 100, cursor, includeRecentRevisions: firstPage });
            firstPage = false;
            const next = res.nextCursor;
            if ((res.hasMore && (!next || next === cursor)) ||
                (cursor && next && /^\d+$/.test(cursor) && /^\d+$/.test(next) && BigInt(next) < BigInt(cursor))) {
              throw new Error("Pagination cursor did not advance");
            }
            const stats = await this.store.upsertArticles(res.items);
            summary.articlesInserted += stats.inserted;
            summary.articlesRevised += stats.revised;

            for (const article of res.items) {
              const evalRes = evaluateBreakingCandidate(article);
              if (evalRes.qualified) {
                const queued = await this.store.enqueueBreakingCandidate({
                  candidateKey: evalRes.candidateKey,
                  sourceId: article.sourceId,
                  title: article.title,
                  canonicalUrl: article.canonicalUrl,
                  factHash: evalRes.factHash,
                  payload: {
                    reason: evalRes.reason,
                    summary: article.summary ?? null,
                    publishedAt: article.publishedAt ?? null
                  }
                });
                if (queued.created) {
                  summary.breakingQueued += 1;
                }
              }
            }

            // 包括快讯在内的整页数据都已落库后，再推进续采位置。
            if (next && next !== cursor) {
              await this.store.saveArticleCursor(adapter.id, next);
              cursor = next;
            }
            if (!res.hasMore) break;
          }

          for (const d of await adapter.describe()) {
            await this.store.upsertSourceState({
              ...d,
              lastSuccessAt: d.lastSuccessAt ?? (d.lastError ? null : nowIso),
              lastError: d.lastError ?? null
            });
          }
          await this.store.clearAdapterError(adapter.id);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          summary.errors.push({ adapterId: adapter.id, error: msg });
          await this.store.upsertSourceState({
            id: `${adapter.id}:adapter`,
            name: adapter.id,
            adapter: adapter.id,
            kind: adapter.kind,
            enabled: true,
            lastError: msg
          });
        }
      }

      if (adapter.fetchBriefs) {
        try {
          const briefs = await adapter.fetchBriefs({});
          for (const brief of briefs) {
            const saved = await this.store.saveBrief(brief);
            if (saved.created) {
              summary.briefsSaved += 1;
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          summary.errors.push({ adapterId: adapter.id, error: msg });
        }
      }
    }

    return summary;
  }

  async captureAllRankings(
    editionId: EditionId
  ): Promise<{ captured: number; failed: number }> {
    let captured = 0;
    let failed = 0;

    await Promise.all(this.registry.list().map(async (adapter) => {
      const fetchRanking = adapter.fetchRanking?.bind(adapter);
      if (!fetchRanking) return;
      let descriptors;
      try {
        descriptors = (await adapter.describe()).filter((source) => source.enabled);
      } catch {
        return;
      }

      for (let i = 0; i < descriptors.length; i += RANKING_CONCURRENCY_PER_ADAPTER) {
        const batch = descriptors.slice(i, i + RANKING_CONCURRENCY_PER_ADAPTER);
        await Promise.all(batch.map(async (desc) => {
          const boardId = desc.boardId ?? extractBoardId(desc.id, adapter.id);
          const snapshot = await fetchRanking({ boardId, editionId });
          await this.store.saveRankingSnapshot(snapshot);
          if (snapshot.status === "ok") {
            captured += 1;
          } else {
            failed += 1;
          }
        }));
      }
    }));

    return { captured, failed };
  }

  async runFreezeEdition(
    editionId: EditionId,
    window?: { windowStart: string; windowEnd: string }
  ): Promise<FreezeCycleSummary> {
    const cutoff = this.nowImpl();
    const poll = await this.runPollOnce();
    const { captured, failed } = await this.captureAllRankings(editionId);

    const parsed = parseEditionId(editionId);
    const now = this.nowImpl();
    const windowEnd = window?.windowEnd ?? cutoff.toISOString();
    const windowStart =
      window?.windowStart ?? new Date(cutoff.getTime() - 12 * 3600_000).toISOString();

    const [{ items, stats, sources }, briefs, rankings] = await Promise.all([
      readEditorialWindow(this.store, windowStart, windowEnd),
      this.store.listBriefs({ since: windowStart, until: windowEnd, limit: 500 }),
      this.store.getRankingSnapshots({ editionId, limit: 100 })
    ]);

    const briefIssueIds = briefs
      .filter((b) => Date.parse(b.receivedAt) > Date.parse(windowStart) && Date.parse(b.receivedAt) <= Date.parse(windowEnd))
      .map((b) => b.issueId);

    const missingSources = [
      ...sources
        .filter((s) => s.enabled && s.lastError)
        .map((s) => ({
          sourceId: s.id,
          reason: s.lastError!,
          lastSuccessAt: s.lastSuccessAt ?? null
        })),
      ...rankings
        .filter((r) => r.status === "failed")
        .map((r) => ({
          sourceId: `${r.adapter}:${r.boardId}`,
          reason: r.errorReason ?? "ranking_capture_failed",
          lastSuccessAt: r.lastSuccessAt ?? null
        }))
    ];

    const manifest: EditionManifest = {
      editionId,
      date: parsed.date,
      edition: parsed.edition,
      timezone: this.timezone,
      windowStart,
      windowEnd,
      sourceCount: sources.filter((s) => s.enabled && !s.lastError).length,
      candidateCount: items.length,
      editorial: stats,
      briefIssueIds,
      rankingSnapshotId: rankings.length > 0 ? `ranking-${editionId.toLowerCase()}` : undefined,
      missingSources,
      createdAt: now.toISOString()
    };

    const edition = await this.store.saveEditionManifest(manifest, items);
    return {
      editionId,
      poll,
      rankingsCaptured: captured,
      rankingsFailed: failed,
      edition
    };
  }

  /**
   * 检查当前时刻是否命中早晚截稿时间点（按目标 IANA 时区精确去重）。
   */
  async checkCutoffTick(): Promise<FreezeCycleSummary | null> {
    const now = this.nowImpl();
    const { dateYmd, hhmm } = getZonedDateAndTime(now, this.timezone);

    let editionId: EditionId | null = null;
    if (hhmm === this.morningCutoff) {
      editionId = formatEditionId(dateYmd, "AM");
    } else if (hhmm === this.eveningCutoff) {
      editionId = formatEditionId(dateYmd, "PM");
    }

    if (!editionId) {
      return null;
    }

    const slotKey = `${editionId}@${hhmm}`;
    if (this.triggeredSlots.has(slotKey)) {
      return null;
    }
    this.triggeredSlots.add(slotKey);
    // Prune old slot keys to prevent unbounded memory growth
    if (this.triggeredSlots.size > 32) {
      const firstKey = this.triggeredSlots.values().next().value;
      if (firstKey) this.triggeredSlots.delete(firstKey);
    }

    this.logger.info(`Cutoff reached for ${editionId}, capturing rankings and freezing edition`);
    const end = Math.floor(now.getTime() / 60000) * 60000;
    return await this.runFreezeEdition(editionId, {
      windowStart: new Date(end - 12 * 3600_000).toISOString(), windowEnd: new Date(end).toISOString()
    });
  }

  start(): void {
    if (this.pollTimer || this.cutoffTimer) {
      return;
    }
    this.pollTimer = setInterval(() => {
      this.runPollOnce().catch((err) => {
        this.logger.error("Scheduled poll cycle failed", err);
      });
    }, this.pollIntervalMs);

    this.cutoffTimer = setInterval(() => {
      this.checkCutoffTick().catch((err) => {
        this.logger.error("Scheduled cutoff tick failed", err);
      });
    }, 30_000);

    this.pollTimer.unref?.();
    this.cutoffTimer.unref?.();
  }

  stop(): void {
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.cutoffTimer) {
      clearInterval(this.cutoffTimer);
      this.cutoffTimer = null;
    }
  }
}
