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
