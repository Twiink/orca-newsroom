import fs from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { NewsNowSourceAdapter, SourceRegistry } from "@orca-newsroom/adapter-sources";
import { sha256Hex } from "@orca-newsroom/core";
import { buildServer } from "../src/app.js";

describe("newsroom-server auth, leases, ledger & API", () => {
  it("enforces tiered read / sync / webhook bearer tokens", async () => {
    const app = buildServer({
      auth: {
        readToken: "read-secret-token",
        syncToken: "sync-secret-token",
        webhookToken: "hook-secret-token"
      },
      idailyWebhookEnabled: true
    });

    // Public healthz
    expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);

    // Missing token -> 401
    expect((await app.inject({ method: "GET", url: "/api/v1/sources" })).statusCode).toBe(401);

    // Read token allowed on read endpoint
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/sources",
          headers: { authorization: "Bearer read-secret-token" }
        })
      ).statusCode
    ).toBe(200);

    // Read token forbidden on sync endpoint -> 403
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/leases/claim",
          headers: { authorization: "Bearer read-secret-token" },
          payload: { clientId: "pc-1", hostname: "linux-box", os: "linux" }
        })
      ).statusCode
    ).toBe(403);

    // Sync token succeeds on claim
    const claimRes = await app.inject({
      method: "POST",
      url: "/api/v1/leases/claim",
      headers: { authorization: "Bearer sync-secret-token" },
      payload: { clientId: "pc-1", hostname: "linux-box", os: "linux" }
    });
    expect(claimRes.statusCode).toBe(200);

    // Webhook requires dedicated token
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/webhooks/idaily",
          headers: { authorization: "Bearer sync-secret-token" },
          payload: { title: "早报", content: "测试内容" }
        })
      ).statusCode
    ).toBe(401);

    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/v1/webhooks/idaily",
          headers: { "x-newsroom-webhook-token": "hook-secret-token" },
          payload: { title: "早报", content: "测试内容", channel: "开发" }
        })
      ).statusCode
    ).toBe(200);

    await app.close();
  });

  it("receives URL-only iDaily pushes via verified proxy and excludes connectivity probes", async () => {
    const app = buildServer({ idailyWebhookEnabled: true, auth: { webhookToken: "test-webhook-token" } });
    const url = "/api/v1/webhooks/idaily";
    const headers = { "x-newsroom-webhook-token": "test-webhook-token", "x-newsroom-idaily-channel": "ai" };
    try {
      const unauthorized = await app.inject({ method: "POST", url, payload: { data: { text: "每日资讯" } } });
      expect(unauthorized.statusCode).toBe(401);
      const probe = await app.inject({ method: "POST", url, headers, payload: { event: "test", message: "连接检查" } });
      expect(probe.statusCode).toBe(200);
      expect(probe.json()).toEqual({ ok: true, accepted: false });
      const invalid = await app.inject({ method: "POST", url, headers, payload: { ok: true } });
      expect(invalid.statusCode).toBe(400);

      const push = { data: { title: "人工智能简报", markdown: "这是简报正文。", issue_id: "upstream-issue",
        published_at: "2026-12-14 08:00:00" } };
      const first = await app.inject({ method: "POST", url, headers, payload: push });
      expect(first.statusCode).toBe(200);
      expect(first.json()).toMatchObject({ ok: true, issueId: "upstream-issue", revision: 1, created: true });
      const repeated = await app.inject({ method: "POST", url, headers, payload: push });
      expect(repeated.json()).toMatchObject({ created: false, issueId: "upstream-issue", revision: 1 });

      const encoded = new URLSearchParams({ subject: "表单简报", content: "使用 UTF-8 表单编码的简报正文。" });
      const form = await app.inject({ method: "POST", url,
        headers: { ...headers, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        payload: encoded.toString() });
      expect(form.statusCode).toBe(200);
      const markdown = await app.inject({ method: "POST", url, headers: { ...headers, "content-type": "text/plain" },
        payload: "# 当日简报\n\n段落正文。" });
      expect(markdown.statusCode).toBe(200);
      const briefs = await app.inject({ url: "/api/v1/briefs?source=iDaily&channel=人工智能" });
      expect(briefs.json().count).toBe(3);
      expect(briefs.json().briefs).toEqual(expect.arrayContaining([
        expect.objectContaining({ title: "人工智能简报", publishedAt: "2026-12-14T00:00:00.000Z" }),
        expect.objectContaining({ title: "表单简报" }),
        expect.objectContaining({ title: "当日简报", rawMarkdown: "# 当日简报\n\n段落正文。\n" })
      ]));

      for (const topic of ["开发", "政务", "OpenAI"]) {
        const body = new URLSearchParams({ title: topic, content: `# ${topic}\n\n- 摘要条目。` }).toString();
        const topicRes = await app.inject({
          method: "POST", url,
          headers: { ...headers, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
          payload: body
        });
        expect(topicRes.statusCode).toBe(200);
      }
      const datedBody = new URLSearchParams({
        title: "2026年12月14日 早报（测试）",
        content: "# 2026年12月14日 早报（测试）\n\n- 测试条目。"
      }).toString();
      expect((await app.inject({
        method: "POST", url,
        headers: { ...headers, "content-type": "application/x-www-form-urlencoded; charset=utf-8" },
        payload: datedBody
      })).statusCode).toBe(200);

      const devBriefs = await app.inject({ url: "/api/v1/briefs?source=iDaily&channel=%E5%BC%80%E5%8F%91" });
      expect(devBriefs.json().count).toBe(1);
      expect(devBriefs.json().briefs[0]).toMatchObject({ channel: "开发", title: "开发" });

      const page1 = await app.inject({ url: "/api/v1/briefs?source=iDaily&limit=4&offset=0" });
      expect(page1.json()).toMatchObject({ count: 4, hasMore: true, nextOffset: 4 });
      const page2 = await app.inject({ url: "/api/v1/briefs?source=iDaily&limit=4&offset=4" });
      expect(page2.json()).toMatchObject({ count: 3, hasMore: false });
    } finally {
      await app.close();
    }
  });

  it("supports single-active cold migration lease takeover & heartbeat conflict detection", async () => {
    const app = buildServer();

    await app.inject({
      method: "POST",
      url: "/api/v1/leases/claim",
      payload: { clientId: "machine-a", hostname: "workstation-a", os: "linux" }
    });

    const hbA = await app.inject({
      method: "POST",
      url: "/api/v1/leases/heartbeat",
      payload: { clientId: "machine-a" }
    });
    expect(hbA.statusCode).toBe(200);

    // Machine B cold-migrates and claims primary lease
    await app.inject({
      method: "POST",
      url: "/api/v1/leases/claim",
      payload: { clientId: "machine-b", hostname: "macbook-b", os: "darwin" }
    });

    // Machine A heartbeat now returns 409 so it enters safe read-only mode
    const hbAAfter = await app.inject({
      method: "POST",
      url: "/api/v1/leases/heartbeat",
      payload: { clientId: "machine-a" }
    });
    expect(hbAAfter.statusCode).toBe(409);
    expect(hbAAfter.json()).toEqual({ ok: false, activeClientId: "machine-b" });

    await app.close();
  });

  it("runs full article revision, ranking capture/compare, brief ack, and edition freeze flow", async () => {
    let callCount = 0;
    const registry = new SourceRegistry();
    registry.register(
      new NewsNowSourceAdapter({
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
        fetchImpl: async () => {
          callCount += 1;
          const items =
            callCount === 1
              ? [
                  { id: "demo/AlphaDB", title: "AlphaDB", url: "https://example.org/a" },
                  { id: "demo/NovaKit", title: "NovaKit", url: "https://example.org/n" }
                ]
              : [
                  { id: "demo/NovaKit", title: "NovaKit", url: "https://example.org/n" },
                  { id: "demo/AlphaDB", title: "AlphaDB", url: "https://example.org/a" }
                ];
          return new Response(JSON.stringify({ status: "success", items }), { status: 200 });
        }
      })
    );

    const app = buildServer({ sourceRegistry: registry });

    // 1. Ingest article & detect revision
    const ingest1 = await app.inject({
      method: "POST",
      url: "/api/v1/articles/ingest",
      payload: {
        articles: [
          {
            id: "art-1",
            sourceId: "miniflux:1",
            sourceAdapter: "miniflux",
            title: "NovaKit 4.0 RFC",
            canonicalUrl: "https://example.org/novakit/rfc",
            ingestedAt: "2026-12-13T08:10:00+08:00",
            contentHash: sha256Hex("v1"),
            readability: "full_text"
          }
        ]
      }
    });
    expect(ingest1.json()).toEqual({ inserted: 1, revised: 0, unchanged: 0, breakingQueued: 0 });

    const ingest2 = await app.inject({
      method: "POST",
      url: "/api/v1/articles/ingest",
      payload: {
        articles: [
          {
            id: "art-1",
            sourceId: "miniflux:1",
            sourceAdapter: "miniflux",
            title: "NovaKit 4.0 RFC (Updated)",
            canonicalUrl: "https://example.org/novakit/rfc",
            ingestedAt: "2026-12-13T08:10:00+08:00",
            contentHash: sha256Hex("v2"),
            readability: "full_text"
          }
        ]
      }
    });
    expect(ingest2.json()).toEqual({ inserted: 0, revised: 1, unchanged: 0, breakingQueued: 0 });

    // 2. Capture AM & PM rankings and compare
    await app.inject({
      method: "POST",
      url: "/api/v1/rankings/capture",
      payload: { adapterId: "newsnow", boardId: "github-trending-today", editionId: "2026-12-13-AM" }
    });
    await app.inject({
      method: "POST",
      url: "/api/v1/rankings/capture",
      payload: { adapterId: "newsnow", boardId: "github-trending-today", editionId: "2026-12-13-PM" }
    });

    const compare = await app.inject({
      method: "GET",
      url: "/api/v1/rankings/compare?previousEditionId=2026-12-13-AM&currentEditionId=2026-12-13-PM&boardId=github-trending-today"
    });
    expect(compare.statusCode).toBe(200);
    const cmpJson = compare.json();
    expect(cmpJson.comparable).toBe(true);
    expect(cmpJson.diffs.find((d: { itemId: string }) => d.itemId === "demo/NovaKit").rankDelta).toBe(1);

    // 3. Save brief, verify idempotency, and ack sync
    const brief1 = await app.inject({
      method: "POST",
      url: "/api/v1/briefs",
      payload: {
        source: "AIHOT",
        channel: "日报",
        issueId: "aihot-20261213",
        title: "AIHOT 日报",
        receivedAt: "2026-12-13T08:05:00+08:00",
        rawMarkdown: "# AIHOT 日报\n内容"
      }
    });
    expect(brief1.statusCode).toBe(201);

    const briefDup = await app.inject({
      method: "POST",
      url: "/api/v1/briefs",
      payload: {
        source: "AIHOT",
        channel: "日报",
        issueId: "aihot-20261213",
        title: "AIHOT 日报",
        receivedAt: "2026-12-13T08:05:00+08:00",
        rawMarkdown: "# AIHOT 日报\n内容"
      }
    });
    expect(briefDup.statusCode).toBe(200);
    expect(briefDup.json().created).toBe(false);

    // 4. Freeze edition & update archive/delivery ledger state
    const freeze = await app.inject({
      method: "POST",
      url: "/api/v1/editions/freeze",
      payload: {
        editionId: "2026-12-13-AM",
        windowStart: "2026-12-12T20:45:00+08:00",
        windowEnd: "2026-12-13T08:45:00+08:00"
      }
    });
    expect(freeze.statusCode).toBe(200);
    expect(freeze.json().manifest.candidateCount).toBe(1);
    expect(freeze.json().manifest.briefIssueIds).toContain("aihot-20261213");

    const missingDraft = await app.inject({
      method: "PATCH",
      url: "/api/v1/editions/2026-12-13-AM/state",
      payload: { deliveryStatus: "delivered" }
    });
    expect(missingDraft.statusCode).toBe(409);
    const patched = await app.inject({
      method: "PATCH",
      url: "/api/v1/editions/2026-12-13-AM/state",
      payload: {
        draftRevision: 1,
        draftSha256: sha256Hex("final-report-markdown"),
        archiveStatus: "archived",
        deliveryStatus: "delivered",
        deliveryMode: "full"
      }
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      archiveStatus: "archived",
      deliveryStatus: "delivered"
    });
    for (const payload of [{ draftRevision: 0 }, { draftSha256: sha256Hex("conflicting replacement") }]) {
      const stale = await app.inject({ method: "PATCH", url: "/api/v1/editions/2026-12-13-AM/state", payload });
      expect(stale.statusCode).toBe(409);
    }

    await app.close();
  });

  it("includes valid initial Postgres migration SQL with isolated newsroom schema", async () => {
    const sqlPath = path.resolve(process.cwd(), "apps/newsroom-server/migrations/001_initial_schema.sql");
    const sql = await fs.readFile(sqlPath, "utf8");
    expect(sql).toContain("create schema if not exists newsroom;");
    for (const table of [
      "newsroom.client_leases",
      "newsroom.source_states",
      "newsroom.articles",
      "newsroom.editions",
      "newsroom.ranking_snapshots",
      "newsroom.briefs",
      "newsroom.breaking_candidates",
      "newsroom.breaking_deliveries",
      "newsroom.preference_revisions",
      "newsroom.article_cursors"
    ]) {
      expect(sql).toContain(`create table if not exists ${table}`);
    }
  });
});
