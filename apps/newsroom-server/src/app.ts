import Fastify, { type FastifyInstance } from "fastify";
import { z } from "zod";
import { SourceRegistry } from "@orca-newsroom/adapter-sources";
import { editorialSections, type EditionId, type EditionManifest } from "@orca-newsroom/contracts";
import {
  compareRankingSnapshots,
  evaluateBreakingCandidate,
  parseEditionId,
  sha256Hex
} from "@orca-newsroom/core";
import { createAuthGuard, type AuthTokensConfig } from "./auth.js";
import { parseIdailyWebhook } from "./idaily.js";
import { readEditorialWindow } from "./editorial.js";
import { NewsroomScheduler } from "./scheduler.js";
import { InMemoryLedgerStore, type LedgerStore } from "./store/index.js";

export interface BuildServerOptions {
  logger?: boolean;
  sourceRegistry?: SourceRegistry;
  store?: LedgerStore;
  scheduler?: NewsroomScheduler;
  auth?: AuthTokensConfig;
  idailyWebhookEnabled?: boolean;
}

const EDITION_ID_SCHEMA = z.string().regex(/^\d{4}-\d{2}-\d{2}-(AM|PM)$/);
const BriefQuerySchema = z.object({
  source: z.string().optional(),
  channel: z.string().optional(),
  unsyncedOnly: z.enum(["true", "false"]).optional(),
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  offset: z.coerce.number().int().min(0).default(0)
});
const EditorialQuerySchema = z.object({
  editionId: EDITION_ID_SCHEMA.optional(),
  since: z.string().datetime({ offset: true }).optional(),
  until: z.string().datetime({ offset: true }).optional(),
  section: z.enum(editorialSections).optional(),
  sourceId: z.string().optional(), q: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(30),
  offset: z.coerce.number().int().min(0).default(0)
}).refine((q) => q.editionId ? !q.since && !q.until : q.since && q.until &&
  Date.parse(q.until) > Date.parse(q.since) && Date.parse(q.until) - Date.parse(q.since) <= 24 * 3600_000,
  "Supply either editionId or a preview interval of at most 24 hours");

const LeaseClaimSchema = z.object({
  clientId: z.string().min(1).max(128),
  hostname: z.string().min(1).max(255),
  os: z.string().min(1).max(64)
});

const LeaseHeartbeatSchema = z.object({
  clientId: z.string().min(1).max(128)
});

const ArticleInputSchema = z.object({
  id: z.string().min(1),
  sourceId: z.string().min(1),
  sourceAdapter: z.string().min(1),
  title: z.string().min(1),
  canonicalUrl: z.string().url(),
  author: z.string().optional(),
  publishedAt: z.string().nullable().optional(),
  ingestedAt: z.string(),
  contentHash: z.string().min(8),
  readability: z.enum([
    "full_text",
    "summary_only",
    "title_only",
    "cached_only",
    "access_restricted"
  ]),
  summary: z.string().optional(),
  content: z.string().optional(),
  topics: z.array(z.string()).optional(),
  entities: z.array(z.string()).optional()
});

const FreezeEditionSchema = z.object({
  editionId: EDITION_ID_SCHEMA,
  timezone: z.string().default("Asia/Shanghai"),
  windowStart: z.string(),
  windowEnd: z.string()
});

const UpdateEditionStateSchema = z.object({
  draftRevision: z.number().int().min(0).optional(),
  draftSha256: z.string().min(16).optional(),
  preferenceRevision: z.string().optional(),
  archiveStatus: z.enum(["pending", "archived", "failed"]).optional(),
  deliveryStatus: z.enum(["pending", "delivered", "partial", "failed", "unknown"]).optional(),
  deliveryMode: z.enum(["full", "summary", "preview"]).optional(),
  finalizedAt: z.string().optional(),
  publishedAt: z.string().optional()
});

const CaptureRankingSchema = z.object({
  adapterId: z.string().min(1),
  boardId: z.string().min(1),
  editionId: EDITION_ID_SCHEMA
});

const SaveBriefSchema = z.object({
  source: z.string().min(1),
  channel: z.string().min(1),
  issueId: z.string().min(1),
  revision: z.number().int().min(1).default(1),
  title: z.string().min(1),
  publishedAt: z.string().nullable().optional(),
  receivedAt: z.string().optional(),
  rawMarkdown: z.string().min(1),
  tags: z.array(z.string()).default([])
});

const AckBriefSyncSchema = z.object({
  source: z.string().min(1),
  channel: z.string().min(1),
  issueId: z.string().min(1),
  revision: z.number().int().min(1)
});

const IdailyWebhookSchema = z.object({
  title: z.string().min(1),
  content: z.string().min(1),
  channel: z.string().default("待识别"),
  issueId: z.string().optional(),
  publishedAt: z.string().optional()
});

const RecordBreakingDeliverySchema = z.object({
  candidateKey: z.string().min(1).optional(),
  eventId: z.string().min(1),
  factHash: z.string().min(8),
  channel: z.string().min(1),
  summary: z.string().min(1),
  evidenceUrls: z.array(z.string().url()).default([])
});

const DismissBreakingSchema = z.object({
  candidateKey: z.string().min(1),
  status: z.enum(["dismissed", "superseded", "dispatched"]).default("dismissed"),
  eventId: z.string().optional()
});

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false
  });
  const registry = options.sourceRegistry ?? new SourceRegistry();
  const store = options.store ?? new InMemoryLedgerStore();
  const scheduler =
    options.scheduler ??
    new NewsroomScheduler({
      registry,
      store
    });
  const requireScope = createAuthGuard(options.auth ?? {});
  const idailyEnabled = options.idailyWebhookEnabled ?? false;

  app.get("/healthz", async () => ({
    ok: true,
    service: "newsroom-server",
    version: "0.1.0"
  }));

  // --- Read-only APIs ---

  app.get("/api/v1/sources", { preHandler: requireScope("read") }, async () => {
    const [registered, persisted] = await Promise.all([
      registry.describeAll(),
      store.listSourceStates()
    ]);
    const merged = new Map(persisted.map((s) => [s.id, s]));
    for (const s of registered) {
      if (!merged.has(s.id)) {
        merged.set(s.id, s);
      }
    }
    const sources = [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
    return { sources, count: sources.length };
  });

  app.get("/api/v1/leases/primary", { preHandler: requireScope("read") }, async () => {
    const lease = await store.getPrimaryLease();
    return { lease };
  });

  app.get("/api/v1/articles", { preHandler: requireScope("read") }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const limit = q["limit"] ? Math.min(Math.max(Number(q["limit"]), 1), 200) : 50;
    const offset = q["offset"] ? Math.max(Number(q["offset"]), 0) : 0;
    return await store.searchArticles({
      query: q["q"],
      sourceId: q["sourceId"],
      since: q["since"],
      until: q["until"],
      limit,
      offset
    });
  });

  app.get("/api/v1/articles/:adapter/:externalId", { preHandler: requireScope("read") }, async (request, reply) => {
    const params = request.params as { adapter: string; externalId: string };
    const article = await store.getArticle(params.adapter, params.externalId);
    if (!article) {
      return reply.code(404).send({ error: "not_found", message: "Article not found" });
    }
    return { article };
  });

  app.get("/api/v1/editorial", { preHandler: requireScope("read") }, async (request, reply) => {
    const parsed = EditorialQuerySchema.safeParse(request.query);
    if (!parsed.success) return reply.code(400).send({ error: "invalid_editorial_query", issues: parsed.error.issues });
    const { editionId, since, until, section, sourceId, q, limit, offset } = parsed.data;
    const preview = editionId ? null : await readEditorialWindow(store, since!, until!);
    const rows = preview ? preview.items : await store.getEditorialIndex(editionId as EditionId);
    if (!rows) return reply.code(404).send({ error: "editorial_index_unavailable" });
    const term = q?.trim().toLowerCase();
    const filtered = rows.filter((a) => (!section || a.section === section) &&
      (!sourceId || a.sourceId === sourceId || a.evidence?.some((e) => e.sourceId === sourceId)) &&
      (!term || [a.title, a.summary, ...(a.evidence ?? []).map((e) => e.title)].join(" ").toLowerCase().includes(term)));
    return { items: filtered.slice(offset, offset + limit), total: filtered.length,
      editionId, preview: !!preview, stats: preview?.stats };
  });

  app.get("/api/v1/editions", { preHandler: requireScope("read") }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const limit = q["limit"] ? Math.min(Math.max(Number(q["limit"]), 1), 100) : 30;
    const editions = await store.listEditions(limit, q["before"] as EditionId | undefined);
    return { editions, count: editions.length };
  });

  app.get("/api/v1/editions/:editionId", { preHandler: requireScope("read") }, async (request, reply) => {
    const { editionId } = request.params as { editionId: string };
    const parsedId = EDITION_ID_SCHEMA.safeParse(editionId);
    if (!parsedId.success) {
      return reply.code(400).send({ error: "invalid_edition_id", message: "Expected YYYY-MM-DD-AM|PM" });
    }
    const record = await store.getEdition(parsedId.data as EditionId);
    if (!record) {
      return reply.code(404).send({ error: "not_found", message: `Edition ${editionId} not found` });
    }
    return record;
  });

  app.get("/api/v1/rankings", { preHandler: requireScope("read") }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const editionId =
      q["editionId"] && EDITION_ID_SCHEMA.safeParse(q["editionId"]).success
        ? (q["editionId"] as EditionId)
        : undefined;
    const snapshots = await store.getRankingSnapshots({
      editionId,
      boardId: q["boardId"],
      limit: q["limit"] ? Math.min(Math.max(Number(q["limit"]), 1), 100) : 50
    });
    return { snapshots, count: snapshots.length };
  });

  app.get("/api/v1/rankings/compare", { preHandler: requireScope("read") }, async (request, reply) => {
    const q = request.query as Record<string, string | undefined>;
    const prevId = EDITION_ID_SCHEMA.safeParse(q["previousEditionId"]);
    const currId = EDITION_ID_SCHEMA.safeParse(q["currentEditionId"]);
    const boardId = q["boardId"];
    if (!prevId.success || !currId.success || !boardId) {
      return reply.code(400).send({
        error: "invalid_query",
        message: "Required query params: previousEditionId, currentEditionId, boardId"
      });
    }

    const [prevList, currList] = await Promise.all([
      store.getRankingSnapshots({ editionId: prevId.data as EditionId, boardId, limit: 1 }),
      store.getRankingSnapshots({ editionId: currId.data as EditionId, boardId, limit: 1 })
    ]);

    if (!prevList[0] || !currList[0]) {
      return reply.code(404).send({
        error: "snapshot_missing",
        comparable: false,
        message: "One or both ranking snapshots are missing"
      });
    }

    return compareRankingSnapshots(prevList[0], currList[0]);
  });

  app.get("/api/v1/briefs", { preHandler: requireScope("read") }, async (request, reply) => {
    const parsed = BriefQuerySchema.safeParse(request.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: "invalid_brief_query", issues: parsed.error.issues });
    }
    const { source, channel, unsyncedOnly, since, until, limit, offset } = parsed.data;
    const rows = await store.listBriefs({
      source,
      channel,
      unsyncedOnly: unsyncedOnly === "true",
      since,
      until,
      limit: limit + 1,
      offset
    });
    const hasMore = rows.length > limit;
    const briefs = hasMore ? rows.slice(0, limit) : rows;
    return {
      briefs,
      count: briefs.length,
      hasMore,
      ...(hasMore ? { nextOffset: offset + briefs.length } : {})
    };
  });

  app.get("/api/v1/breaking/pending", { preHandler: requireScope("read") }, async (request) => {
    const q = request.query as Record<string, string | undefined>;
    const limit = q["limit"] ? Math.min(Math.max(Number(q["limit"]), 1), 50) : 20;
    const candidates = await store.listPendingBreakingCandidates(limit);
    return { candidates, count: candidates.length };
  });

  // --- Sync & Ledger Mutation APIs ---

  app.post("/api/v1/leases/claim", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = LeaseClaimSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const lease = await store.claimPrimaryLease(parsed.data);
    return reply.code(200).send(lease);
  });

  app.post("/api/v1/leases/heartbeat", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = LeaseHeartbeatSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const res = await store.heartbeatLease(parsed.data.clientId);
    return reply.code(res.ok ? 200 : 409).send(res);
  });

  app.post("/api/v1/articles/ingest", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = z.object({ articles: z.array(ArticleInputSchema) }).safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const stats = await store.upsertArticles(parsed.data.articles);

    let breakingQueued = 0;
    for (const article of parsed.data.articles) {
      const evalRes = evaluateBreakingCandidate(article);
      if (evalRes.qualified) {
        const queued = await store.enqueueBreakingCandidate({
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
          breakingQueued += 1;
        }
      }
    }

    return reply.code(200).send({ ...stats, breakingQueued });
  });

  app.post("/api/v1/breaking/deliveries", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = RecordBreakingDeliverySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const res = await store.recordBreakingDelivery({
      eventId: parsed.data.eventId,
      factHash: parsed.data.factHash,
      channel: parsed.data.channel,
      summary: parsed.data.summary,
      evidenceUrls: parsed.data.evidenceUrls
    });
    if (parsed.data.candidateKey) {
      await store.updateBreakingCandidateStatus(
        parsed.data.candidateKey,
        "dispatched",
        parsed.data.eventId
      );
    }
    return reply.code(res.deduplicated ? 200 : 201).send(res);
  });

  app.post("/api/v1/breaking/status", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = DismissBreakingSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const ok = await store.updateBreakingCandidateStatus(
      parsed.data.candidateKey,
      parsed.data.status,
      parsed.data.eventId
    );
    if (!ok) {
      return reply.code(404).send({ error: "not_found", message: "Breaking candidate not found" });
    }
    return { ok: true };
  });

  app.post("/api/v1/editions/freeze", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = FreezeEditionSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const info = parseEditionId(parsed.data.editionId);
    const [{ items, stats, sources }, briefs, rankings] = await Promise.all([
      readEditorialWindow(store, parsed.data.windowStart, parsed.data.windowEnd),
      store.listBriefs({ since: parsed.data.windowStart, until: parsed.data.windowEnd, limit: 500 }),
      store.getRankingSnapshots({ editionId: info.editionId, limit: 100 })
    ]);

    const windowBriefIds = briefs
      .filter((b) => Date.parse(b.receivedAt) > Date.parse(parsed.data.windowStart) && Date.parse(b.receivedAt) <= Date.parse(parsed.data.windowEnd))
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
      editionId: info.editionId,
      date: info.date,
      edition: info.edition,
      timezone: parsed.data.timezone,
      windowStart: parsed.data.windowStart,
      windowEnd: parsed.data.windowEnd,
      sourceCount: sources.filter((s) => s.enabled && !s.lastError).length,
      candidateCount: items.length,
      editorial: stats,
      briefIssueIds: windowBriefIds,
      rankingSnapshotId: rankings.length > 0 ? `ranking-${info.editionId.toLowerCase()}` : undefined,
      missingSources,
      createdAt: new Date().toISOString()
    };

    const record = await store.saveEditionManifest(manifest, items);
    return reply.code(200).send(record);
  });

  app.patch(
    "/api/v1/editions/:editionId/state",
    { preHandler: requireScope("sync") },
    async (request, reply) => {
      const { editionId } = request.params as { editionId: string };
      const parsedId = EDITION_ID_SCHEMA.safeParse(editionId);
      if (!parsedId.success) {
        return reply.code(400).send({ error: "invalid_edition_id" });
      }
      const parsedBody = UpdateEditionStateSchema.safeParse(request.body);
      if (!parsedBody.success) {
        return reply.code(400).send({ error: "validation_error", issues: parsedBody.error.issues });
      }
      const current = await store.getEdition(parsedId.data as EditionId);
      const patch = parsedBody.data;
      if (current &&
          ((patch.draftRevision !== undefined && patch.draftRevision < current.draftRevision) ||
            ((patch.draftRevision ?? current.draftRevision) === current.draftRevision && current.draftSha256 &&
             patch.draftSha256 && patch.draftSha256 !== current.draftSha256))) {
        return reply.code(409).send({ error: "revision_conflict" });
      }
      if (current && patch.deliveryStatus === "delivered" &&
          ((patch.archiveStatus ?? current.archiveStatus) !== "archived" ||
           !(patch.draftSha256 ?? current.draftSha256) || !(patch.draftRevision ?? current.draftRevision))) {
        return reply.code(409).send({ error: "archive_required" });
      }
      const updated = await store.updateEditionState(parsedId.data as EditionId, patch);
      if (!updated) {
        return reply.code(404).send({ error: "not_found", message: `Edition ${editionId} not found` });
      }
      return updated;
    }
  );

  app.post("/api/v1/rankings/capture", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = CaptureRankingSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const adapter = registry.get(parsed.data.adapterId);
    if (!adapter || !adapter.fetchRanking) {
      return reply.code(404).send({
        error: "adapter_not_found",
        message: `Ranking adapter "${parsed.data.adapterId}" is not registered`
      });
    }
    const snapshot = await adapter.fetchRanking({
      boardId: parsed.data.boardId,
      editionId: parsed.data.editionId as EditionId
    });
    await store.saveRankingSnapshot(snapshot);
    return reply.code(200).send(snapshot);
  });

  app.post("/api/v1/briefs", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = SaveBriefSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const receivedAt = parsed.data.receivedAt ?? new Date().toISOString();
    const res = await store.saveBrief({
      source: parsed.data.source,
      channel: parsed.data.channel,
      issueId: parsed.data.issueId,
      revision: parsed.data.revision,
      title: parsed.data.title,
      publishedAt: parsed.data.publishedAt ?? null,
      receivedAt,
      contentHash: sha256Hex(parsed.data.rawMarkdown),
      rawMarkdown: parsed.data.rawMarkdown,
      tags: parsed.data.tags
    });
    return reply.code(res.created ? 201 : 200).send(res);
  });

  app.post("/api/v1/briefs/ack-sync", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = AckBriefSyncSchema.safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const ok = await store.markBriefSynced(
      parsed.data.source,
      parsed.data.channel,
      parsed.data.issueId,
      parsed.data.revision
    );
    if (!ok) {
      return reply.code(404).send({ error: "not_found", message: "Brief revision not found" });
    }
    return { ok: true };
  });

  app.post("/api/v1/scheduler/poll", { preHandler: requireScope("sync") }, async () => {
    return await scheduler.runPollOnce();
  });

  app.post("/api/v1/scheduler/freeze-now", { preHandler: requireScope("sync") }, async (request, reply) => {
    const parsed = z
      .object({
        editionId: EDITION_ID_SCHEMA,
        windowStart: z.string().optional(),
        windowEnd: z.string().optional()
      })
      .safeParse(request.body);
    if (!parsed.success) {
      return reply.code(400).send({ error: "validation_error", issues: parsed.error.issues });
    }
    const window =
      parsed.data.windowStart && parsed.data.windowEnd
        ? { windowStart: parsed.data.windowStart, windowEnd: parsed.data.windowEnd }
        : undefined;
    return await scheduler.runFreezeEdition(parsed.data.editionId as EditionId, window);
  });

  app.register(async function idailyWebhook(receiver) {
    receiver.addContentTypeParser(["text/markdown", "text/html", "application/octet-stream"],
      { parseAs: "string" }, (_request, body, done) => done(null, body));
    receiver.addContentTypeParser("application/x-www-form-urlencoded",
      { parseAs: "string" }, (_request, body, done) => {
        done(null, Object.fromEntries(new URLSearchParams(body.toString())));
      });

    receiver.post("/api/v1/webhooks/idaily", { onRequest: requireScope("webhook") }, async (request, reply) => {
      if (!idailyEnabled) {
        return reply.code(404).send({ error: "adapter_disabled", message: "iDaily webhook is disabled" });
      }
      const proxyChannel = request.headers["x-newsroom-idaily-channel"];
      const viaUrl = proxyChannel === "ai";
      const parsed = viaUrl ? parseIdailyWebhook(request.body, "人工智能") : undefined;
      if (parsed?.kind === "probe") return reply.code(200).send({ ok: true, accepted: false });
      if (parsed?.kind === "invalid") {
        return reply.code(400).send({ error: "invalid_idaily_payload", message: "iDaily brief content is missing" });
      }

      const validated = IdailyWebhookSchema.safeParse(parsed?.kind === "brief" ? parsed.brief : request.body);
      if (!validated.success) {
        return reply.code(400).send({ error: "validation_error", issues: validated.error.issues });
      }

      const { title, content, channel, publishedAt } = validated.data;
      const receivedAt = new Date().toISOString();
      const rawMarkdown = content.startsWith(`# ${title}\n`) && viaUrl
        ? `${content}\n`
        : `# ${title}\n\n${content}\n`;
      const contentHash = sha256Hex(rawMarkdown);
      const issueId = validated.data.issueId ?? (viaUrl
        ? `idaily-${contentHash.slice(0, 24)}`
        : `idaily-${channel}-${receivedAt.slice(0, 10).replace(/-/g, "")}-${contentHash.slice(0, 8)}`);

      const res = await store.saveBrief({
        source: "iDaily",
        channel,
        issueId,
        revision: 1,
        title,
        publishedAt: publishedAt ?? null,
        receivedAt,
        contentHash,
        rawMarkdown,
        tags: ["资料/原始简报", "来源/iDaily"]
      });
      return reply.code(200).send({
        ok: true, created: res.created, issueId: res.record.issueId, revision: res.record.revision
      });
    });
  });

  return app;
}
