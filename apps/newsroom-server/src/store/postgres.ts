import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, type PoolConfig } from "pg";
import type {
  ArchiveStatus,
  ArticleCandidate,
  BriefDocument,
  ClientLease,
  DeliveryMode,
  DeliveryStatus,
  EditionId,
  EditionManifest,
  EditorialCandidate,
  RankingBoardSnapshot,
  ReadabilityScope,
  SourceDescriptor
} from "@orca-newsroom/contracts";
import type {
  ArticleSearchParams,
  BreakingCandidateRecord,
  BreakingDeliveryRecord,
  BriefRecord,
  EditionRecord,
  EditionStateUpdate,
  LedgerStore
} from "./types.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const MIGRATIONS_DIR = path.resolve(__dirname, "../../migrations");
// 归档预检频繁枚举期次，无需反复读取整份候选快照。
const EDITION_FIELDS = `edition_id, manifest_json, draft_revision, draft_sha256, preference_revision,
  archive_status, delivery_status, delivery_mode, finalized_at, published_at, updated_at`;

export class PostgresLedgerStore implements LedgerStore {
  private readonly pool: Pool;

  constructor(config: PoolConfig | string) {
    this.pool = typeof config === "string" ? new Pool({ connectionString: config }) : new Pool(config);
  }

  async runMigrations(): Promise<string[]> {
    const files = (await fs.readdir(MIGRATIONS_DIR))
      .filter((f) => f.endsWith(".sql"))
      .sort();

    const applied: string[] = [];
    const client = await this.pool.connect();
    try {
      await client.query("create schema if not exists newsroom");
      await client.query(`
        create table if not exists newsroom.schema_migrations (
          version text primary key,
          applied_at timestamptz not null default now()
        )
      `);

      const existingRes = await client.query<{ version: string }>(
        "select version from newsroom.schema_migrations"
      );
      const alreadyApplied = new Set(existingRes.rows.map((r) => r.version));

      for (const file of files) {
        if (alreadyApplied.has(file)) {
          continue;
        }
        const sql = await fs.readFile(path.join(MIGRATIONS_DIR, file), "utf8");
        await client.query("begin");
        try {
          await client.query(sql);
          await client.query("insert into newsroom.schema_migrations (version) values ($1)", [file]);
          await client.query("commit");
          applied.push(file);
        } catch (err) {
          await client.query("rollback");
          throw err;
        }
      }
    } finally {
      client.release();
    }
    return applied;
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async getPrimaryLease(): Promise<ClientLease | null> {
    const res = await this.pool.query(
      `select client_id, hostname, os, claimed_at, last_heartbeat_at
       from newsroom.client_leases
       where lease_key = 'primary'`
    );
    const row = res.rows[0];
    if (!row) return null;
    return {
      clientId: String(row.client_id),
      hostname: String(row.hostname),
      os: String(row.os),
      claimedAt: new Date(row.claimed_at).toISOString(),
      lastHeartbeatAt: new Date(row.last_heartbeat_at).toISOString()
    };
  }

  async claimPrimaryLease(input: {
    clientId: string;
    hostname: string;
    os: string;
  }): Promise<ClientLease> {
    const res = await this.pool.query(
      `insert into newsroom.client_leases (lease_key, client_id, hostname, os, claimed_at, last_heartbeat_at)
       values ('primary', $1, $2, $3, now(), now())
       on conflict (lease_key) do update set
         client_id = excluded.client_id,
         hostname = excluded.hostname,
         os = excluded.os,
         claimed_at = now(),
         last_heartbeat_at = now()
       returning client_id, hostname, os, claimed_at, last_heartbeat_at`,
      [input.clientId, input.hostname, input.os]
    );
    const row = res.rows[0]!;
    return {
      clientId: String(row.client_id),
      hostname: String(row.hostname),
      os: String(row.os),
      claimedAt: new Date(row.claimed_at).toISOString(),
      lastHeartbeatAt: new Date(row.last_heartbeat_at).toISOString()
    };
  }

  async heartbeatLease(clientId: string): Promise<{ ok: boolean; activeClientId: string | null }> {
    const res = await this.pool.query(
      `update newsroom.client_leases
       set last_heartbeat_at = now()
       where lease_key = 'primary' and client_id = $1
       returning client_id`,
      [clientId]
    );
    if (res.rowCount && res.rowCount > 0) {
      return { ok: true, activeClientId: clientId };
    }
    const current = await this.getPrimaryLease();
    return { ok: false, activeClientId: current?.clientId ?? null };
  }

  async upsertSourceState(descriptor: SourceDescriptor & { cursor?: string | null }): Promise<void> {
    await this.pool.query(
      `insert into newsroom.source_states (
         source_id, adapter, kind, name, region, language, enabled, cursor, last_success_at, last_error, category, updated_at
       ) values ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, now())
       on conflict (source_id) do update set
         adapter = excluded.adapter,
         kind = excluded.kind,
         name = excluded.name,
         region = excluded.region,
         language = excluded.language,
         category = excluded.category,
         enabled = excluded.enabled,
         cursor = coalesce(excluded.cursor, newsroom.source_states.cursor),
         last_success_at = coalesce(excluded.last_success_at, newsroom.source_states.last_success_at),
         last_error = excluded.last_error,
         consecutive_failures = case when excluded.last_error is null then 0 else newsroom.source_states.consecutive_failures + 1 end,
         updated_at = now()`,
      [
        descriptor.id,
        descriptor.adapter,
        descriptor.kind,
        descriptor.name,
        descriptor.region ?? null,
        descriptor.language ?? null,
        descriptor.enabled,
        descriptor.cursor ?? null,
        descriptor.lastSuccessAt ?? null,
        descriptor.lastError ?? null,
        descriptor.category ?? null
      ]
    );
  }

  async listSourceStates(): Promise<SourceDescriptor[]> {
    const res = await this.pool.query(
      `select source_id, adapter, kind, name, region, language, category, enabled, last_success_at, last_error
       from newsroom.source_states
       order by source_id asc`
    );
    return res.rows.map((r) => ({
      id: String(r.source_id),
      adapter: String(r.adapter),
      kind: r.kind as SourceDescriptor["kind"],
      name: String(r.name),
      region: r.region ?? undefined,
      language: r.language ?? undefined,
      category: r.category ?? undefined,
      enabled: Boolean(r.enabled),
      lastSuccessAt: r.last_success_at ? new Date(r.last_success_at).toISOString() : null,
      lastError: r.last_error ?? null
    }));
  }

  async getArticleCursor(adapter: string): Promise<string | undefined> {
    const res = await this.pool.query<{ last_cursor: string }>(
      "select last_cursor from newsroom.article_cursors where adapter = $1", [adapter]
    );
    return res.rows[0]?.last_cursor;
  }

  async saveArticleCursor(adapter: string, cursor: string): Promise<void> {
    await this.pool.query(
      `insert into newsroom.article_cursors (adapter, last_cursor) values ($1, $2)
       on conflict (adapter) do update set last_cursor = excluded.last_cursor`,
      [adapter, cursor]
    );
  }

  async clearAdapterError(adapter: string): Promise<void> {
    await this.pool.query("delete from newsroom.source_states where source_id = $1", [`${adapter}:adapter`]);
  }

  async upsertArticles(
    articles: ArticleCandidate[]
  ): Promise<{ inserted: number; revised: number; unchanged: number }> {
    let inserted = 0;
    let revised = 0;
    let unchanged = 0;

    for (const item of articles) {
      const existing = await this.pool.query<{ content_hash: string }>(
        `select content_hash from newsroom.articles where source_adapter = $1 and external_id = $2`,
        [item.sourceAdapter, item.id]
      );
      if (existing.rowCount === 0) {
        await this.pool.query(
          `insert into newsroom.articles (
             external_id, source_id, source_adapter, title, canonical_url, author,
             published_at, ingested_at, content_hash, readability, summary, content, topics, entities
           ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
          [
            item.id,
            item.sourceId,
            item.sourceAdapter,
            item.title,
            item.canonicalUrl,
            item.author ?? null,
            item.publishedAt ?? null,
            item.ingestedAt,
            item.contentHash,
            item.readability,
            item.summary ?? null,
            item.content ?? null,
            item.topics ?? [],
            item.entities ?? []
          ]
        );
        inserted += 1;
      } else if (existing.rows[0]!.content_hash !== item.contentHash) {
        await this.pool.query(
          `update newsroom.articles set
             title = $3,
             canonical_url = $4,
             author = $5,
             published_at = $6,
             content_hash = $7,
             readability = $8,
             summary = $9,
             content = $10,
             topics = $11,
             entities = $12,
             revision = revision + 1,
             updated_at = now()
           where source_adapter = $1 and external_id = $2`,
          [
            item.sourceAdapter,
            item.id,
            item.title,
            item.canonicalUrl,
            item.author ?? null,
            item.publishedAt ?? null,
            item.contentHash,
            item.readability,
            item.summary ?? null,
            item.content ?? null,
            item.topics ?? [],
            item.entities ?? []
          ]
        );
        revised += 1;
      } else {
        unchanged += 1;
      }
    }

    return { inserted, revised, unchanged };
  }

  async searchArticles(params: ArticleSearchParams): Promise<{ items: ArticleCandidate[]; total: number }> {
    const conditions = ["not exists (select 1 from newsroom.source_states s where s.source_id = articles.source_id and not s.enabled)"];
    const values: unknown[] = [];

    if (params.sourceId) {
      values.push(params.sourceId);
      conditions.push(`source_id = $${values.length}`);
    }
    if (params.since) {
      values.push(params.since);
      const start = `$${values.length}`;
      conditions.push(params.forEditorialIndex
        ? `(ingested_at > ${start} or (revision > 1 and updated_at > ${start}))`
        : `ingested_at >= ${start}`);
    }
    if (params.until) {
      values.push(params.until);
      conditions.push(`ingested_at <= $${values.length}`);
      if (params.forEditorialIndex) conditions.push(`(revision = 1 or updated_at <= $${values.length})`);
    }
    if (params.query?.trim()) {
      values.push(`%${params.query.trim()}%`);
      const idx = values.length;
      conditions.push(`(title ilike $${idx} or coalesce(summary, '') ilike $${idx} or coalesce(content, '') ilike $${idx})`);
    }

    const whereClause = conditions.length > 0 ? `where ${conditions.join(" and ")}` : "";
    const countRes = params.forEditorialIndex ? undefined : await this.pool.query<{ total: string }>(
      `select count(*)::text as total from newsroom.articles ${whereClause}`,
      values
    );
    const limit = params.forEditorialIndex ? null : params.limit ?? 50;
    const offset = params.offset ?? 0;
    values.push(limit, offset);
    const rowsRes = await this.pool.query(
      `select external_id, source_id, source_adapter, title, canonical_url, author,
              published_at, ingested_at, content_hash, readability, summary, ${params.forEditorialIndex ? "null as content" : "content"},
              revision, updated_at, topics, entities
       from newsroom.articles
       ${whereClause}
       order by ingested_at desc, id desc
       limit $${values.length - 1} offset $${values.length}`,
      values
    );

    return {
      total: Number(countRes?.rows[0]?.total ?? rowsRes.rows.length),
      items: rowsRes.rows.map((r) => ({
        id: String(r.external_id),
        sourceId: String(r.source_id),
        sourceAdapter: String(r.source_adapter),
        title: String(r.title),
        canonicalUrl: String(r.canonical_url),
        author: r.author ?? undefined,
        publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
        ingestedAt: new Date(r.ingested_at).toISOString(),
        contentHash: String(r.content_hash),
        readability: r.readability as ReadabilityScope,
        summary: r.summary ?? undefined,
        content: r.content ?? undefined,
        isRevision: Number(r.revision) > 1,
        revisedAt: Number(r.revision) > 1 ? new Date(r.updated_at).toISOString() : undefined,
        topics: Array.isArray(r.topics) ? r.topics : [],
        entities: Array.isArray(r.entities) ? r.entities : []
      }))
    };
  }

  async getArticle(sourceAdapter: string, externalId: string): Promise<ArticleCandidate | null> {
    const res = await this.pool.query(
      `select external_id, source_id, source_adapter, title, canonical_url, author,
              published_at, ingested_at, content_hash, readability, summary, content,
              revision, updated_at, topics, entities
       from newsroom.articles
       where source_adapter = $1 and external_id = $2`,
      [sourceAdapter, externalId]
    );
    const r = res.rows[0];
    if (!r) return null;
    return {
      id: String(r.external_id),
      sourceId: String(r.source_id),
      sourceAdapter: String(r.source_adapter),
      title: String(r.title),
      canonicalUrl: String(r.canonical_url),
      author: r.author ?? undefined,
      publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
      ingestedAt: new Date(r.ingested_at).toISOString(),
      contentHash: String(r.content_hash),
      readability: r.readability as ReadabilityScope,
      summary: r.summary ?? undefined,
      content: r.content ?? undefined,
      isRevision: Number(r.revision) > 1,
      revisedAt: Number(r.revision) > 1 ? new Date(r.updated_at).toISOString() : undefined,
      topics: Array.isArray(r.topics) ? r.topics : [],
      entities: Array.isArray(r.entities) ? r.entities : []
    };
  }

  private mapEditionRow(r: Record<string, unknown>): EditionRecord {
    return {
      editionId: String(r.edition_id) as EditionId,
      manifest: r.manifest_json as EditionManifest,
      draftRevision: Number(r.draft_revision),
      draftSha256: (r.draft_sha256 as string | null) ?? null,
      preferenceRevision: (r.preference_revision as string | null) ?? null,
      archiveStatus: r.archive_status as ArchiveStatus,
      deliveryStatus: r.delivery_status as DeliveryStatus,
      deliveryMode: r.delivery_mode as DeliveryMode,
      finalizedAt: r.finalized_at ? new Date(r.finalized_at as string).toISOString() : null,
      publishedAt: r.published_at ? new Date(r.published_at as string).toISOString() : null,
      updatedAt: new Date(r.updated_at as string).toISOString()
    };
  }

  async getEditorialIndex(editionId: EditionId): Promise<EditorialCandidate[] | null> {
    const result = await this.pool.query("select editorial_index from newsroom.editions where edition_id = $1", [editionId]);
    return result.rows[0]?.editorial_index ?? null;
  }

  async saveEditionManifest(manifest: EditionManifest, index?: EditorialCandidate[]): Promise<EditionRecord> {
    const res = await this.pool.query(
      `insert into newsroom.editions (
         edition_id, edition_date, edition, timezone, window_start, window_end, manifest_json, editorial_index
       ) values ($1, $2, $3, $4, $5, $6, $7, $8)
       on conflict (edition_id) do update set
         window_start = excluded.window_start,
         window_end = excluded.window_end,
         manifest_json = excluded.manifest_json,
         editorial_index = excluded.editorial_index,
         updated_at = now()
       returning ${EDITION_FIELDS}`,
      [
        manifest.editionId,
        manifest.date,
        manifest.edition,
        manifest.timezone,
        manifest.windowStart,
        manifest.windowEnd,
        JSON.stringify(manifest),
        index ? JSON.stringify(index) : null
      ]
    );
    return this.mapEditionRow(res.rows[0]!);
  }

  async getEdition(editionId: EditionId): Promise<EditionRecord | null> {
    const res = await this.pool.query(`select ${EDITION_FIELDS} from newsroom.editions where edition_id = $1`, [
      editionId
    ]);
    return res.rows[0] ? this.mapEditionRow(res.rows[0]) : null;
  }

  async listEditions(limit = 30, before?: EditionId): Promise<EditionRecord[]> {
    const res = await this.pool.query(
      `select ${EDITION_FIELDS} from newsroom.editions where ($2::text is null or edition_id < $2) order by edition_id desc limit $1`,
      [limit, before ?? null]
    );
    return res.rows.map((r) => this.mapEditionRow(r));
  }

  async updateEditionState(
    editionId: EditionId,
    patch: EditionStateUpdate
  ): Promise<EditionRecord | null> {
    const res = await this.pool.query(
      `update newsroom.editions set
         draft_revision = coalesce($2, draft_revision),
         draft_sha256 = coalesce($3, draft_sha256),
         preference_revision = coalesce($4, preference_revision),
         archive_status = coalesce($5, archive_status),
         delivery_status = coalesce($6, delivery_status),
         delivery_mode = coalesce($7, delivery_mode),
         finalized_at = coalesce($8, finalized_at),
         published_at = coalesce($9, published_at),
         updated_at = now()
       where edition_id = $1
       returning ${EDITION_FIELDS}`,
      [
        editionId,
        patch.draftRevision ?? null,
        patch.draftSha256 ?? null,
        patch.preferenceRevision ?? null,
        patch.archiveStatus ?? null,
        patch.deliveryStatus ?? null,
        patch.deliveryMode ?? null,
        patch.finalizedAt ?? null,
        patch.publishedAt ?? null
      ]
    );
    return res.rows[0] ? this.mapEditionRow(res.rows[0]) : null;
  }

  async saveRankingSnapshot(snapshot: RankingBoardSnapshot): Promise<void> {
    await this.pool.query(
      `insert into newsroom.ranking_snapshots (
         snapshot_id, edition_id, board_id, board_name, platform, board_kind, period,
         adapter, captured_at, upstream_updated_at, is_cached, upstream_limit,
         status, error_reason, last_success_at, items_json
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       on conflict (edition_id, board_id) do update set
         snapshot_id = excluded.snapshot_id,
         board_name = excluded.board_name,
         captured_at = excluded.captured_at,
         upstream_updated_at = excluded.upstream_updated_at,
         is_cached = excluded.is_cached,
         upstream_limit = excluded.upstream_limit,
         status = excluded.status,
         error_reason = excluded.error_reason,
         last_success_at = excluded.last_success_at,
         items_json = excluded.items_json`,
      [
        snapshot.snapshotId,
        snapshot.editionId,
        snapshot.boardId,
        snapshot.boardName,
        snapshot.platform,
        snapshot.boardKind,
        snapshot.period,
        snapshot.adapter,
        snapshot.capturedAt,
        snapshot.upstreamUpdatedAt ?? null,
        snapshot.isCached ?? null,
        snapshot.upstreamLimit ?? null,
        snapshot.status,
        snapshot.errorReason ?? null,
        snapshot.lastSuccessAt ?? null,
        JSON.stringify(snapshot.items)
      ]
    );
  }

  async getRankingSnapshots(params: {
    editionId?: EditionId;
    boardId?: string;
    limit?: number;
  }): Promise<RankingBoardSnapshot[]> {
    const conds: string[] = [];
    const vals: unknown[] = [];
    if (params.editionId) {
      vals.push(params.editionId);
      conds.push(`edition_id = $${vals.length}`);
    }
    if (params.boardId) {
      vals.push(params.boardId);
      conds.push(`board_id = $${vals.length}`);
    }
    const where = conds.length > 0 ? `where ${conds.join(" and ")}` : "";
    vals.push(params.limit ?? 50);

    const res = await this.pool.query(
      `select * from newsroom.ranking_snapshots ${where} order by captured_at desc limit $${vals.length}`,
      vals
    );
    return res.rows.map((r) => ({
      snapshotId: String(r.snapshot_id),
      editionId: String(r.edition_id) as EditionId,
      boardId: String(r.board_id),
      boardName: String(r.board_name),
      platform: String(r.platform),
      boardKind: String(r.board_kind),
      period: String(r.period),
      adapter: String(r.adapter),
      capturedAt: new Date(r.captured_at).toISOString(),
      upstreamUpdatedAt: r.upstream_updated_at ? new Date(r.upstream_updated_at).toISOString() : null,
      isCached: r.is_cached ?? null,
      upstreamLimit: r.upstream_limit ?? null,
      status: r.status as "ok" | "failed",
      errorReason: r.error_reason ?? undefined,
      lastSuccessAt: r.last_success_at ? new Date(r.last_success_at).toISOString() : null,
      items: Array.isArray(r.items_json) ? r.items_json : []
    }));
  }

  async saveBrief(brief: BriefDocument): Promise<{ record: BriefRecord; created: boolean }> {
    const existing = await this.pool.query(
      `select * from newsroom.briefs
       where source = $1 and channel = $2 and issue_id = $3
       order by revision desc limit 1`,
      [brief.source, brief.channel, brief.issueId]
    );

    if (existing.rows[0] && existing.rows[0].content_hash === brief.contentHash) {
      const r = existing.rows[0];
      return {
        created: false,
        record: {
          source: String(r.source),
          channel: String(r.channel),
          issueId: String(r.issue_id),
          revision: Number(r.revision),
          title: String(r.title),
          publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
          receivedAt: new Date(r.received_at).toISOString(),
          contentHash: String(r.content_hash),
          rawMarkdown: String(r.raw_markdown),
          tags: Array.isArray(r.tags) ? r.tags : [],
          syncedAt: r.synced_at ? new Date(r.synced_at).toISOString() : null
        }
      };
    }

    const nextRevision = existing.rows[0] ? Number(existing.rows[0].revision) + 1 : brief.revision;
    const inserted = await this.pool.query(
      `insert into newsroom.briefs (
         source, channel, issue_id, revision, title, published_at, received_at, content_hash, raw_markdown, tags
       ) values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       returning *`,
      [
        brief.source,
        brief.channel,
        brief.issueId,
        nextRevision,
        brief.title,
        brief.publishedAt ?? null,
        brief.receivedAt,
        brief.contentHash,
        brief.rawMarkdown,
        brief.tags
      ]
    );
    const r = inserted.rows[0]!;
    return {
      created: true,
      record: {
        source: String(r.source),
        channel: String(r.channel),
        issueId: String(r.issue_id),
        revision: Number(r.revision),
        title: String(r.title),
        publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
        receivedAt: new Date(r.received_at).toISOString(),
        contentHash: String(r.content_hash),
        rawMarkdown: String(r.raw_markdown),
        tags: Array.isArray(r.tags) ? r.tags : [],
        syncedAt: null
      }
    };
  }

  async listBriefs(params: {
    source?: string;
    channel?: string;
    unsyncedOnly?: boolean;
    since?: string;
    until?: string;
    limit?: number;
    offset?: number;
  }): Promise<BriefRecord[]> {
    const conds: string[] = [];
    const vals: unknown[] = [];
    if (params.source) {
      vals.push(params.source);
      conds.push(`source = $${vals.length}`);
    }
    if (params.channel) {
      vals.push(params.channel);
      conds.push(`channel = $${vals.length}`);
    }
    if (params.unsyncedOnly) {
      conds.push("synced_at is null");
    }
    if (params.since) {
      vals.push(params.since);
      conds.push(`received_at >= $${vals.length}`);
    }
    if (params.until) {
      vals.push(params.until);
      conds.push(`received_at <= $${vals.length}`);
    }
    const where = conds.length > 0 ? `where ${conds.join(" and ")}` : "";
    vals.push(params.limit ?? 50, Math.max(params.offset ?? 0, 0));

    const res = await this.pool.query(
      `select * from newsroom.briefs ${where} order by received_at desc, id desc limit $${vals.length - 1} offset $${vals.length}`,
      vals
    );
    return res.rows.map((r) => ({
      source: String(r.source),
      channel: String(r.channel),
      issueId: String(r.issue_id),
      revision: Number(r.revision),
      title: String(r.title),
      publishedAt: r.published_at ? new Date(r.published_at).toISOString() : null,
      receivedAt: new Date(r.received_at).toISOString(),
      contentHash: String(r.content_hash),
      rawMarkdown: String(r.raw_markdown),
      tags: Array.isArray(r.tags) ? r.tags : [],
      syncedAt: r.synced_at ? new Date(r.synced_at).toISOString() : null
    }));
  }

  async markBriefSynced(
    source: string,
    channel: string,
    issueId: string,
    revision: number
  ): Promise<boolean> {
    const res = await this.pool.query(
      `update newsroom.briefs set synced_at = now()
       where source = $1 and channel = $2 and issue_id = $3 and revision = $4`,
      [source, channel, issueId, revision]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async enqueueBreakingCandidate(
    input: Omit<BreakingCandidateRecord, "detectedAt" | "status">
  ): Promise<{ record: BreakingCandidateRecord; created: boolean }> {
    const inserted = await this.pool.query(
      `insert into newsroom.breaking_candidates (
         candidate_key, source_id, title, canonical_url, fact_hash, event_id, payload_json
       ) values ($1, $2, $3, $4, $5, $6, $7)
       on conflict (candidate_key) do nothing
       returning *`,
      [
        input.candidateKey,
        input.sourceId,
        input.title,
        input.canonicalUrl,
        input.factHash,
        input.eventId ?? null,
        JSON.stringify(input.payload)
      ]
    );
    if (inserted.rows[0]) {
      const r = inserted.rows[0];
      return {
        created: true,
        record: {
          candidateKey: String(r.candidate_key),
          sourceId: String(r.source_id),
          title: String(r.title),
          canonicalUrl: String(r.canonical_url),
          factHash: String(r.fact_hash),
          detectedAt: new Date(r.detected_at).toISOString(),
          status: r.status as BreakingCandidateRecord["status"],
          eventId: r.event_id ?? null,
          payload: (r.payload_json as Record<string, unknown>) ?? {}
        }
      };
    }

    const existing = await this.pool.query(
      "select * from newsroom.breaking_candidates where candidate_key = $1",
      [input.candidateKey]
    );
    const r = existing.rows[0]!;
    return {
      created: false,
      record: {
        candidateKey: String(r.candidate_key),
        sourceId: String(r.source_id),
        title: String(r.title),
        canonicalUrl: String(r.canonical_url),
        factHash: String(r.fact_hash),
        detectedAt: new Date(r.detected_at).toISOString(),
        status: r.status as BreakingCandidateRecord["status"],
        eventId: r.event_id ?? null,
        payload: (r.payload_json as Record<string, unknown>) ?? {}
      }
    };
  }

  async listPendingBreakingCandidates(limit = 20): Promise<BreakingCandidateRecord[]> {
    const res = await this.pool.query(
      `select * from newsroom.breaking_candidates
       where status = 'pending'
       order by detected_at asc
       limit $1`,
      [limit]
    );
    return res.rows.map((r) => ({
      candidateKey: String(r.candidate_key),
      sourceId: String(r.source_id),
      title: String(r.title),
      canonicalUrl: String(r.canonical_url),
      factHash: String(r.fact_hash),
      detectedAt: new Date(r.detected_at).toISOString(),
      status: r.status as BreakingCandidateRecord["status"],
      eventId: r.event_id ?? null,
      payload: (r.payload_json as Record<string, unknown>) ?? {}
    }));
  }

  async updateBreakingCandidateStatus(
    candidateKey: string,
    status: BreakingCandidateRecord["status"],
    eventId?: string
  ): Promise<boolean> {
    const res = await this.pool.query(
      `update newsroom.breaking_candidates
       set status = $2, event_id = coalesce($3, event_id)
       where candidate_key = $1`,
      [candidateKey, status, eventId ?? null]
    );
    return (res.rowCount ?? 0) > 0;
  }

  async recordBreakingDelivery(
    input: Omit<BreakingDeliveryRecord, "deliveredAt">
  ): Promise<{ record: BreakingDeliveryRecord; deduplicated: boolean }> {
    const inserted = await this.pool.query(
      `insert into newsroom.breaking_deliveries (
         event_id, fact_hash, channel, summary, evidence_urls
       ) values ($1, $2, $3, $4, $5)
       on conflict (event_id, fact_hash, channel) do nothing
       returning *`,
      [input.eventId, input.factHash, input.channel, input.summary, input.evidenceUrls]
    );
    if (inserted.rows[0]) {
      const r = inserted.rows[0];
      return {
        deduplicated: false,
        record: {
          eventId: String(r.event_id),
          factHash: String(r.fact_hash),
          channel: String(r.channel),
          deliveredAt: new Date(r.delivered_at).toISOString(),
          summary: String(r.summary),
          evidenceUrls: Array.isArray(r.evidence_urls) ? r.evidence_urls : []
        }
      };
    }

    const existing = await this.pool.query(
      `select * from newsroom.breaking_deliveries
       where event_id = $1 and fact_hash = $2 and channel = $3`,
      [input.eventId, input.factHash, input.channel]
    );
    const r = existing.rows[0]!;
    return {
      deduplicated: true,
      record: {
        eventId: String(r.event_id),
        factHash: String(r.fact_hash),
        channel: String(r.channel),
        deliveredAt: new Date(r.delivered_at).toISOString(),
        summary: String(r.summary),
        evidenceUrls: Array.isArray(r.evidence_urls) ? r.evidence_urls : []
      }
    };
  }
}
