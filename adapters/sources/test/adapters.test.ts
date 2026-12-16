import { describe, expect, it } from "vitest";
import {
  AihotSourceAdapter,
  DailyHotSourceAdapter,
  FollowBuildersSourceAdapter,
  HackerNewsSourceAdapter,
  MinifluxSourceAdapter,
  NewsNowSourceAdapter
} from "../src/index.js";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

describe("MinifluxSourceAdapter", () => {
  it("strips sensitive credentials from feed descriptors and fetches incremental entries", async () => {
    const adapter = new MinifluxSourceAdapter({
      baseUrl: "https://miniflux.example.org",
      apiKey: "secret-key",
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/v1/feeds")) {
          return jsonResponse([
            {
              id: 10,
              title: "Engineering Blog",
              checked_at: "2026-12-13T08:00:00Z",
              disabled: false,
              cookie: "session=super-secret",
              username: "admin",
              password: "secret-password"
            }
          ]);
        }
        if (url.includes("/v1/entries")) {
          expect(url).toContain("after_entry_id=99");
          return jsonResponse({
            total: 1,
            entries: [
              {
                id: 100,
                feed_id: 10,
                title: "Node.js 24 Performance",
                url: "https://example.org/post?utm_source=rss&id=1",
                author: "Alice",
                published_at: "2026-12-13T07:30:00Z",
                content: "<p>Detailed benchmark notes.</p>"
              }
            ]
          });
        }
        return new Response("not found", { status: 404 });
      }
    });

    const feeds = await adapter.describe();
    expect(feeds).toHaveLength(1);
    expect(JSON.stringify(feeds)).not.toContain("super-secret");
    expect(JSON.stringify(feeds)).not.toContain("secret-password");

    const { items, nextCursor } = await adapter.fetchArticles({ cursor: "99" });
    expect(nextCursor).toBe("100");
    expect(items[0]?.canonicalUrl).toBe("https://example.org/post?id=1");
    expect(items[0]?.contentHash).toHaveLength(64);
  });
});

describe("HackerNewsSourceAdapter", () => {
  it("preserves exact rank order and keeps placeholder when an item fails", async () => {
    const adapter = new HackerNewsSourceAdapter({
      maxItems: 2,
      fetchImpl: async (input) => {
        const url = String(input);
        if (url.endsWith("/v0/topstories.json")) {
          return jsonResponse([101, 102, 103]);
        }
        if (url.endsWith("/v0/item/101.json")) {
          return jsonResponse({
            id: 101,
            title: "Show HN: Orca Newsroom",
            url: "https://example.org/orca-newsroom",
            score: 420,
            descendants: 88,
            by: "builder"
          });
        }
        return new Response("upstream error", { status: 502 });
      }
    });

    const snap = await adapter.fetchRanking({
      boardId: "hn-top",
      editionId: "2026-12-13-AM"
    });
    expect(snap.status).toBe("ok");
    expect(snap.upstreamLimit).toBe(3);
    expect(snap.items).toHaveLength(2);
    expect(snap.items[0]).toMatchObject({ rank: 1, itemId: "101", metricValue: 420 });
    expect(snap.items[1]).toMatchObject({ rank: 2, itemId: "102" });
    expect(snap.items[1]?.extra?.["detailMissing"]).toBe(true);
  });
});

describe("NewsNow & DailyHot adapters", () => {
  it("records cache flag and upstreamLimit=30 for NewsNow", async () => {
    const adapter = new NewsNowSourceAdapter({
      baseUrl: "http://newsnow.local",
      boards: [
        {
          boardId: "github-trending-today",
          boardName: "GitHub Trending",
          platform: "github",
          boardKind: "trending",
          period: "daily"
        }
      ],
      fetchImpl: async () =>
        jsonResponse({
          status: "cache",
          updatedTime: 1797122700000,
          items: [{ id: "demo/NovaKit", title: "NovaKit", url: "https://github.com/demo/NovaKit" }]
        })
    });

    const snap = await adapter.fetchRanking({
      boardId: "github-trending-today",
      editionId: "2026-12-13-AM"
    });
    expect(snap.status).toBe("ok");
    expect(snap.isCached).toBe(true);
    expect(snap.upstreamLimit).toBe(30);
    expect(snap.items[0]?.itemId).toBe("demo/NovaKit");
  });

  it("handles DailyHotApi failure gracefully without throwing", async () => {
    const adapter = new DailyHotSourceAdapter({
      baseUrl: "http://dailyhot.local",
      boards: [
        {
          boardId: "juejin",
          boardName: "稀土掘金",
          platform: "juejin",
          boardKind: "hot",
          period: "realtime"
        }
      ],
      fetchImpl: async () => new Response("gateway timeout", { status: 504 })
    });

    const snap = await adapter.fetchRanking({
      boardId: "juejin",
      editionId: "2026-12-13-AM"
    });
    expect(snap.status).toBe("failed");
    expect(snap.errorReason).toContain("504");
  });

  it("keeps distinct snapshot IDs and upstream positions when a DailyHot board uses an alias", async () => {
    const adapter = new DailyHotSourceAdapter({
      baseUrl: "http://dailyhot.local",
      boards: [{
        boardId: "hupu-main", upstreamId: "hupu", boardName: "虎扑主干道",
        platform: "hupu", boardKind: "list", period: "realtime"
      }],
      fetchImpl: async (url, request) => {
        expect(url).toBe("http://dailyhot.local/hupu");
        expect(request?.signal).toBeInstanceOf(AbortSignal);
        return jsonResponse({
          code: 200,
          data: [
            { title: "No usable URL", url: "javascript:void(0)" },
            { id: 2, title: "Valid topic", url: "", mobileUrl: "https://example.org/2" }
          ]
        });
      }
    });
    const snapshot = await adapter.fetchRanking({ boardId: "hupu-main", editionId: "2026-12-13-AM" });
    expect(snapshot).toMatchObject({
      boardId: "hupu-main",
      status: "ok",
      items: [{ rank: 2, itemId: "2", title: "Valid topic", url: "https://example.org/2" }]
    });
  });

  it("reports a success response with no usable entries as a failed NewsNow snapshot", async () => {
    const adapter = new NewsNowSourceAdapter({
      baseUrl: "http://newsnow.local",
      boards: [],
      fetchImpl: async () => jsonResponse({
        status: "success",
        items: [null, { title: "Invalid URL", url: "https://user@example.org/" }]
      })
    });
    const snapshot = await adapter.fetchRanking({ boardId: "sample", editionId: "2026-12-13-AM" });
    expect(snapshot).toMatchObject({ status: "failed", items: [] });
  });
});

describe("FollowBuilders & AIHOT adapters", () => {
  it("deduplicates Follow Builders entries by id and normalized URL", async () => {
    const adapter = new FollowBuildersSourceAdapter({
      fetchImpl: async () =>
        jsonResponse({
          items: [
            { id: "tw1", author: "DevA", text: "First post", url: "https://x.com/a/status/1?utm_source=x" },
            { id: "tw1", author: "DevA", text: "Duplicate id", url: "https://x.com/a/status/1" }
          ]
        })
    });
    const { items } = await adapter.fetchArticles();
    expect(items).toHaveLength(1);
    expect(items[0]?.canonicalUrl).toBe("https://x.com/a/status/1");
  });

  it("parses upstream nested x/blogs/podcasts feeds and falls back to GitHub Contents API", async () => {
    const requested: string[] = [];
    const adapter = new FollowBuildersSourceAdapter({
      fetchImpl: async (input) => {
        const url = String(input);
        requested.push(url);
        if (url.includes("raw.githubusercontent.com") && url.endsWith("feed-x.json")) {
          return new Response("upstream timeout", { status: 502 });
        }
        if (url.includes("api.github.com") && url.endsWith("feed-x.json")) {
          return jsonResponse({
            generatedAt: "2026-12-16T06:26:44.997Z",
            x: [
              {
                name: "Swyx",
                handle: "swyx",
                tweets: [
                  {
                    id: "2132969891343090109",
                    text: "Covering Harbor and TerminalBench on the pod",
                    createdAt: "2026-12-15T22:43:45.000Z",
                    url: "https://x.com/swyx/status/2132969891343090109",
                    likes: 56,
                    retweets: 1,
                    replies: 21
                  }
                ]
              }
            ]
          });
        }
        if (url.endsWith("feed-blogs.json")) {
          return jsonResponse({
            blogs: [
              {
                name: "Anthropic Engineering",
                title: "Harness Design for Long-Running Apps",
                url: "https://www.anthropic.com/engineering/harness-design",
                publishedAt: "2026-12-16T01:00:00Z",
                summary: "Practical notes on long-running agent harnesses."
              }
            ]
          });
        }
        if (url.endsWith("feed-podcasts.json")) {
          return jsonResponse({
            podcasts: [
              {
                name: "Latent Space",
                title: "How Harbor Became the Standard for AI Agent Evals",
                guid: "ep-harbor-1",
                url: "https://www.youtube.com/@LatentSpacePod",
                publishedAt: "2026-12-15T21:51:03.000Z",
                transcript: "Hey everyone, we are back to discuss agent evals."
              }
            ]
          });
        }
        return new Response("not found", { status: 404 });
      }
    });

    const descriptors = await adapter.describe();
    expect(descriptors.map((d) => d.id)).toEqual([
      "follow-builders:x",
      "follow-builders:blogs",
      "follow-builders:podcasts"
    ]);

    const { items } = await adapter.fetchArticles();
    expect(requested.some((u) => u.includes("api.github.com/repos/zarazhangrui/follow-builders/contents/feed-x.json"))).toBe(true);
    expect(items).toHaveLength(3);
    expect(items.find((i) => i.sourceId === "follow-builders:x")).toMatchObject({
      id: "x-2132969891343090109",
      author: "Swyx (@swyx)",
      publishedAt: "2026-12-15T22:43:45.000Z"
    });
    expect(items.find((i) => i.sourceId === "follow-builders:blogs")).toMatchObject({
      title: "Anthropic Engineering: Harness Design for Long-Running Apps",
      canonicalUrl: "https://www.anthropic.com/engineering/harness-design"
    });
    expect(items.find((i) => i.sourceId === "follow-builders:podcasts")).toMatchObject({
      title: "Latent Space: How Harbor Became the Standard for AI Agent Evals",
      publishedAt: "2026-12-15T21:51:03.000Z"
    });
  });

  it("sends compression headers and enforces hourly rate budget for AIHOT", async () => {
    let seenEncoding = "";
    const adapter = new AihotSourceAdapter({
      maxRequestsPerHour: 1,
      fetchImpl: async (_url, init) => {
        const headers = init?.headers as Record<string, string>;
        seenEncoding = headers["Accept-Encoding"] ?? "";
        return new Response(
          `<?xml version="1.0"?><rss><channel><item><title><![CDATA[AIHOT 日报]]></title><link>https://aihot.news/daily/2026-12-13</link><pubDate>Sun, 13 Dec 2026 00:00:00 GMT</pubDate><description><![CDATA[PineCoder 发布预告]]></description></item></channel></rss>`,
          { status: 200 }
        );
      }
    });

    const briefs = await adapter.fetchBriefs();
    expect(seenEncoding).toContain("gzip");
    expect(briefs).toHaveLength(1);
    expect(briefs[0]?.issueId).toBe("aihot-20261213");

    await expect(adapter.fetchBriefs()).rejects.toThrow(/hourly rate budget reached/);
  });
});
