import { describe, expect, it } from "vitest";
import { sha256Hex } from "@orca-newsroom/core";
import { buildServer } from "../src/app.js";

describe("Stage 3: Breaking news candidate queue & delivery deduplication", () => {
  it("auto-queues whitelisted outages on ingest, exposes /breaking/pending, and deduplicates same fact", async () => {
    const app = buildServer();

    // 1. Ingest one whitelisted outage + one noisy entertainment rumor
    const ingestRes = await app.inject({
      method: "POST",
      url: "/api/v1/articles/ingest",
      payload: {
        articles: [
          {
            id: "inc-1",
            sourceId: "status:github",
            sourceAdapter: "miniflux",
            title: "Major Outage on GitHub Actions",
            canonicalUrl: "https://www.githubstatus.com/incidents/inc-1",
            ingestedAt: "2026-12-13T14:05:00+08:00",
            contentHash: sha256Hex("inc-1"),
            readability: "full_text"
          },
          {
            id: "noise-1",
            sourceId: "miniflux:ent",
            sourceAdapter: "miniflux",
            title: "某明星热搜八卦",
            canonicalUrl: "https://ent.example.org/1",
            ingestedAt: "2026-12-13T14:06:00+08:00",
            contentHash: sha256Hex("noise-1"),
            readability: "summary_only"
          }
        ]
      }
    });
    expect(ingestRes.statusCode).toBe(200);
    expect(ingestRes.json().breakingQueued).toBe(1);

    // 2. Pending breaking queue returns exact candidate for --precheck
    const pendingRes = await app.inject({ method: "GET", url: "/api/v1/breaking/pending" });
    expect(pendingRes.statusCode).toBe(200);
    const pending = pendingRes.json();
    expect(pending.count).toBe(1);
    const candidate = pending.candidates[0];

    // 3. First delivery succeeds (201, deduplicated=false) and marks candidate dispatched
    const d1 = await app.inject({
      method: "POST",
      url: "/api/v1/breaking/deliveries",
      payload: {
        candidateKey: candidate.candidateKey,
        eventId: "ev-gh-actions-outage",
        factHash: candidate.factHash,
        channel: "orca-chat",
        summary: "GitHub Actions 出现大范围中断",
        evidenceUrls: ["https://www.githubstatus.com/incidents/inc-1"]
      }
    });
    expect(d1.statusCode).toBe(201);
    expect(d1.json().deduplicated).toBe(false);

    // Pending queue is now empty (next 2-min precheck exits non-zero, zero LLM usage)
    const pendingAfter = await app.inject({ method: "GET", url: "/api/v1/breaking/pending" });
    expect(pendingAfter.json().count).toBe(0);

    // 4. Duplicate alert for same event + same factHash is deduplicated (200, deduplicated=true)
    const dDup = await app.inject({
      method: "POST",
      url: "/api/v1/breaking/deliveries",
      payload: {
        eventId: "ev-gh-actions-outage",
        factHash: candidate.factHash,
        channel: "orca-chat",
        summary: "转载：GitHub Actions 中断",
        evidenceUrls: ["https://www.githubstatus.com/incidents/inc-1"]
      }
    });
    expect(dDup.statusCode).toBe(200);
    expect(dDup.json().deduplicated).toBe(true);

    // 5. Recovery update has new factHash -> allowed as fresh update (201, deduplicated=false)
    const dResolved = await app.inject({
      method: "POST",
      url: "/api/v1/breaking/deliveries",
      payload: {
        eventId: "ev-gh-actions-outage",
        factHash: sha256Hex("resolved-14:47"),
        channel: "orca-chat",
        summary: "GitHub Actions 已宣布恢复",
        evidenceUrls: ["https://www.githubstatus.com/incidents/inc-1#resolved"]
      }
    });
    expect(dResolved.statusCode).toBe(201);
    expect(dResolved.json().deduplicated).toBe(false);

    await app.close();
  });
});
