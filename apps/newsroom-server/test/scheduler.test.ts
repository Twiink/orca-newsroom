import { describe, expect, it } from "vitest";
import { SourceRegistry } from "@orca-newsroom/adapter-sources";
import type { SourceAdapter } from "@orca-newsroom/contracts";
import { sha256Hex } from "@orca-newsroom/core";
import { buildServer } from "../src/app.js";
import { NewsroomScheduler } from "../src/scheduler.js";
import { InMemoryLedgerStore } from "../src/store/index.js";

describe("NewsroomScheduler & manual ops API", () => {
  it("isolates single-adapter failures during poll and auto-queues whitelisted breaking alerts", async () => {
    const store = new InMemoryLedgerStore();
    const registry = new SourceRegistry();

    const healthyAdapter: SourceAdapter = {
      id: "healthy-rss",
      kind: "rss",
      describe: async () => [
        { id: "status:gh", name: "GitHub Status", adapter: "healthy-rss", kind: "rss", enabled: true }
      ],
      fetchArticles: async () => ({
        items: [
          {
            id: "inc-99",
            sourceId: "status:gh",
            sourceAdapter: "healthy-rss",
            title: "Major Outage on GitHub Packages",
            canonicalUrl: "https://www.githubstatus.com/incidents/inc-99",
            ingestedAt: "2026-12-13T08:30:00+08:00",
            contentHash: sha256Hex("inc-99"),
            readability: "full_text"
          }
        ]
      }),
      fetchBriefs: async () => [
        {
          source: "AIHOT",
          channel: "日报",
          issueId: "aihot-20261213",
          revision: 1,
          title: "AIHOT 日报",
          receivedAt: "2026-12-13T08:10:00+08:00",
          contentHash: sha256Hex("brief-1"),
          rawMarkdown: "# AIHOT 日报\n内容",
          tags: ["资料/原始简报"]
        }
      ]
    };

    const brokenAdapter: SourceAdapter = {
      id: "broken-rss",
      kind: "rss",
      describe: async () => [],
      fetchArticles: async () => {
        throw new Error("upstream 503");
      }
    };

    registry.register(healthyAdapter);
    registry.register(brokenAdapter);

    const scheduler = new NewsroomScheduler({ registry, store });
    const summary = await scheduler.runPollOnce();

    expect(summary.articlesInserted).toBe(1);
    expect(summary.briefsSaved).toBe(1);
    expect(summary.breakingQueued).toBe(1);
    expect(summary.errors).toHaveLength(1);
    expect(summary.errors[0]?.adapterId).toBe("broken-rss");

    const pending = await store.listPendingBreakingCandidates();
    expect(pending).toHaveLength(1);
  });

  it("triggers cutoff freeze exactly once at 08:45 Asia/Shanghai and exposes sync-only ops endpoints", async () => {
    const store = new InMemoryLedgerStore();
    const registry = new SourceRegistry();

    const rankingAdapter: SourceAdapter = {
      id: "mock-rank",
      kind: "ranking",
      describe: async () => [
        { id: "mock-rank:gh-today", name: "GitHub Trending", adapter: "mock-rank", kind: "ranking", enabled: true }
      ],
      fetchRanking: async ({ boardId, editionId }) => ({
        snapshotId: `snap-${editionId}`,
        editionId,
        boardId,
        boardName: "GitHub Trending",
        platform: "github",
        boardKind: "trending",
        period: "daily",
        adapter: "mock-rank",
        capturedAt: "2026-12-13T08:45:00+08:00",
        status: "ok",
        items: [{ rank: 1, itemId: "demo/NovaKit", title: "NovaKit", url: "https://example.org/n" }]
      })
    };
    registry.register(rankingAdapter);

    // 2026-12-13T00:44:00Z === 2026-12-13 08:44 Asia/Shanghai (before cutoff)
    let fakeNow = new Date("2026-12-13T00:44:00.000Z");
    const scheduler = new NewsroomScheduler({
      registry,
      store,
      timezone: "Asia/Shanghai",
      morningCutoff: "08:45",
      nowImpl: () => fakeNow
    });

    expect(await scheduler.checkCutoffTick()).toBeNull();

    // Advance to 08:45 Asia/Shanghai
    fakeNow = new Date("2026-12-13T00:45:00.000Z");
    const frozen = await scheduler.checkCutoffTick();
    expect(frozen).not.toBeNull();
    expect(frozen?.editionId).toBe("2026-12-13-AM");
    expect(frozen?.rankingsCaptured).toBe(1);

    // Second tick within same minute is idempotently skipped
    expect(await scheduler.checkCutoffTick()).toBeNull();

    // Verify manual ops endpoints enforce sync token scope
    const app = buildServer({
      sourceRegistry: registry,
      store,
      scheduler,
      auth: { readToken: "r-tok", syncToken: "s-tok" }
    });

    const forbidden = await app.inject({
      method: "POST",
      url: "/api/v1/scheduler/poll",
      headers: { authorization: "Bearer r-tok" }
    });
    expect(forbidden.statusCode).toBe(403);

    const freezeApi = await app.inject({
      method: "POST",
      url: "/api/v1/scheduler/freeze-now",
      headers: { authorization: "Bearer s-tok" },
      payload: { editionId: "2026-12-13-PM" }
    });
    expect(freezeApi.statusCode).toBe(200);
    expect(freezeApi.json().rankingsCaptured).toBe(1);
    await app.close();
  });
});
