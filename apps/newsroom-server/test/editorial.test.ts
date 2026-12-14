import { describe, expect, it } from "vitest";
import { SourceRegistry } from "@orca-newsroom/adapter-sources";
import type { ArticleCandidate, SourceDescriptor } from "@orca-newsroom/contracts";
import { evaluateBreakingCandidate } from "@orca-newsroom/core";
import { buildServer } from "../src/app.js";
import { indexArticles } from "../src/editorial.js";
import { NewsroomScheduler } from "../src/scheduler.js";
import { InMemoryLedgerStore } from "../src/store/index.js";

const start = "2026-12-14T08:45:00+08:00";
const end = "2026-12-14T20:45:00+08:00";
const time = "2026-12-14T09:17:00+08:00";
const source: SourceDescriptor = { id: "miniflux:20", adapter: "miniflux", category: "开发与开源", kind: "rss", name: "Go", enabled: true };
function article(id: string, patch: Partial<ArticleCandidate> = {}): ArticleCandidate {
  return { id, sourceId: source.id, sourceAdapter: source.adapter, title: `News ${id}`,
    canonicalUrl: `https://example.org/${id}`, readability: "summary_only", contentHash: `hash-${id}`,
    publishedAt: time, ingestedAt: time, ...patch };
}

describe("editorial candidates", () => {
  it("deduplicates canonical links and cross-posted documents before pagination, preserving distinct versions", () => {
    const title = "关于实施人工智能与城市治理试点工作的意见（公开征求意见稿）";
    const other = { sourceAdapter: "official-cn", sourceId: "official-cn:cac", topics: ["政务", "date_only"] };
    const { items, stats } = indexArticles([
      article("1", { title, publishedAt: "2026-12-12T01:00:00Z" }), article("2", { title, ...other }),
      article("3", { title: title.replace("公开征求意见稿", "正式稿"), ...other }),
      article("4", { canonicalUrl: "https://example.org/5?utm_source=rss" }), article("5"),
      article("6", { publishedAt: "2026-12-16T01:00:00Z" }), article("7", { sourceId: "miniflux:52" }),
      article("8", { publishedAt: "2026-10-01T02:24:00Z" }),
      article("9", { isRevision: true, revisedAt: time, publishedAt: "2026-10-01T02:24:00Z" }),
      article("10", { title: "开发者免费额度调整" })
    ], [source, { ...source, id: "miniflux:52", enabled: false }], start, end);
    expect(stats).toEqual({ articleCount: 8, mergedCount: 2, sections: { policy: 2, development: 2, benefits: 1, background: 1 } });
    expect(items[0]).toMatchObject({ id: "2", freshness: "date_only", evidence: [{ id: "1" }] });
    expect(items.find((a) => a.id === "9")?.freshness).toBe("revision");
    expect(items.find((a) => a.id === "8")?.freshness).toBe("backfill");
  });

  it("unites only known n8n aliases with their exact release tags", () => {
    const release = (tag: string, summary: string, title = tag) => article(tag, { title, summary,
      canonicalUrl: `https://github.com/n8n-io/n8n/releases/tag/${tag}` });
    const { items } = indexArticles([
      release("stable", "3.5.8 (2026-12-14) fixed"), release("n8n%403.5.8", ""),
      release("beta", "3.6.3 (2026-12-14)"), release("n8n%403.6.3", ""),
      release("v1", "", "v1: Release 1.123.108 (#42)"), release("n8n%401.123.108", ""),
      release("v2", "missing version"), release("n8n%402.50.11", "")
    ], [source], start, end);
    expect(items.map((a) => a.id)).toEqual(["n8n%403.5.8", "n8n%403.6.3", "n8n%401.123.108", "v2", "n8n%402.50.11"]);
    expect(items[1]?.evidence?.[0]?.title).toBe("beta");
  });

  it("keeps compact frozen candidates independent from refresh, source status and later corrections", async () => {
    const store = new InMemoryLedgerStore();
    const registry = new SourceRegistry();
    const scheduler = new NewsroomScheduler({ registry, store, nowImpl: () => new Date("2026-12-14T20:45:29+08:00") });
    const app = buildServer({ store, scheduler, sourceRegistry: registry });
    try {
      await store.upsertSourceState(source);
      await store.upsertArticles([article("0", { ingestedAt: start }), article("1", { content: "full body" }), article("2", { ingestedAt: end }),
        article("3", { ingestedAt: "2026-12-14T20:45:01+08:00" }), article("4", { ingestedAt: "2026-11-11T00:00:00Z" })]);
      await store.upsertArticles([article("4", { contentHash: "new hash", revisedAt: time })]);
      const preview = await app.inject({ url: `/api/v1/editorial?${new URLSearchParams({ since: start, until: end })}` });
      expect(preview.json()).toMatchObject({ total: 3, preview: true, stats: { sections: { development: 3 } } });
      expect((await store.listEditions()).length).toBe(0);
      const frozen = await scheduler.checkCutoffTick();
      expect(frozen?.edition.manifest).toMatchObject({ windowEnd: new Date(end).toISOString(), candidateCount: 3 });
      await store.upsertSourceState({ ...source, enabled: false });
      await store.upsertArticles([article("1", { title: "later edit", contentHash: "new hash" })]);
      expect((await store.searchArticles({})).total).toBe(0);
      expect((await store.getArticle("miniflux", "1"))?.title).toBe("later edit");
      const path = "/api/v1/editorial?editionId=2026-12-14-PM&section=development";
      const result = await app.inject({ url: path });
      expect(result.json()).toMatchObject({ total: 3, preview: false });
      expect(result.body).not.toContain("full body");
      expect(result.body).toContain("News 1");
      expect((await app.inject({ url: path + "&offset=2&limit=1" })).json().items).toHaveLength(1);
      expect((await app.inject({ url: path + "&since=2026-12-13T00:00:00Z" })).statusCode).toBe(400);
      expect((await app.inject({ url: "/api/v1/editorial?since=2026-12-10T00:00:00Z&until=2026-12-14T00:00:00Z" })).statusCode).toBe(400);
      expect((await app.inject({ url: "/api/v1/editorial?editionId=2026-12-14-AM" })).statusCode).toBe(404);
    } finally { await app.close(); }
  });

  it("does not wake breaking news for promotions or entertainment", () => {
    for (const title of ["限时免费", "娱乐八卦", "Giveaway"]) {
      expect(evaluateBreakingCandidate(article("test", { title, summary: "立即处置", canonicalUrl: "https://www.miit.gov.cn/example" })).qualified).toBe(false);
    }
  });
});
