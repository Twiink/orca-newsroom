import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createS3VaultSync, GitVaultSyncAdapter } from "@orca-newsroom/adapter-vault-sync";
import { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import type { EditionId, NewsroomConfig, RankingBoardSnapshot } from "@orca-newsroom/contracts";
import { Handoff, StagingQueue, VaultFtsIndex, type SummaryHandoffRecord } from "@orca-newsroom/core";
import { reservedEditions } from "./delivery.js";
import { loadNewsroomConfig, saveNewsroomConfig } from "./config.js";
import { EventTimelineManager } from "./events.js";
import { VaultArchiver } from "./vault.js";

export interface InitWorkspaceOptions {
  configPath: string;
  exampleConfigPath: string;
  presetDir: string;
  vaultPath?: string;
  serverUrl?: string;
  claimLease?: boolean;
  restore?: boolean;
}

export async function initWorkspace(options: InitWorkspaceOptions): Promise<{
  configPath: string;
  vaultPath: string;
  clientId: string;
  indexedCount: number;
  leaseClaimed: boolean;
}> {
  let config: NewsroomConfig;
  try {
    config = await loadNewsroomConfig(options.configPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    config = await loadNewsroomConfig(options.exampleConfigPath);
  }

  if (options.vaultPath) {
    config.vault.path = path.resolve(options.vaultPath);
  }
  if (options.serverUrl) {
    config.server.baseUrl = options.serverUrl;
  }
  if (!config.client.clientId) {
    config.client.clientId = `${os.hostname()}-${randomUUID().slice(0, 8)}`;
  }

  await saveNewsroomConfig(options.configPath, config);
  await fs.mkdir(config.client.dataDir, { recursive: true, mode: 0o700 });

  const archiver = new VaultArchiver(config.vault.path);
  if (options.restore) {
    if (config.vault.sync.adapter !== "s3") throw new Error("--restore requires S3 sync");
    await createS3VaultSync().pull(config.vault.path);
  }
  await archiver.initializeVault(options.presetDir);

  const fts = new VaultFtsIndex(path.join(config.client.dataDir, "fts-cache.sqlite"));
  let indexedCount = 0;
  try {
    const res = await fts.rebuildFromVault(config.vault.path);
    indexedCount = res.indexedCount;
  } finally {
    fts.close();
  }

  let leaseClaimed = false;
  if (options.claimLease) {
    const syncToken = process.env[config.server.syncTokenEnv];
    const client = new NewsroomServerClient({
      baseUrl: config.server.baseUrl,
      token: syncToken
    });
    await client.claimPrimaryLease({
      clientId: config.client.clientId,
      hostname: os.hostname(),
      os: process.platform
    });
    leaseClaimed = true;
  }

  return {
    configPath: options.configPath,
    vaultPath: config.vault.path,
    clientId: config.client.clientId,
    indexedCount,
    leaseClaimed
  };
}

export interface SyncWorkspaceOptions {
  config: NewsroomConfig;
  client?: NewsroomServerClient;
  editionId?: EditionId;
  skipRemote?: boolean;
  skipGitSync?: boolean;
  onDraftFailure?: (id: EditionId) => void;
}

export interface SyncWorkspaceSummary {
  archivedBriefs: number;
  archivedRankings: number;
  archivedDrafts: number;
  deferredEditions: EditionId[];
  indexedNotes: number;
  gitCommitted: boolean;
  gitPushed: boolean;
  s3Uploaded: number;
}

function isTransientPrimaryError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const msg = error.message;
  if (msg.includes("当前设备未持有主力机租约")) return false;
  if (/failed with HTTP (400|401|403|404)\b/i.test(msg)) return false;
  return (
    /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|UND_ERR_|socket|network|timeout/i.test(msg) ||
    /failed with HTTP (408|429|5\d{2})\b/i.test(msg)
  );
}

export async function verifyPrimary(
  config: NewsroomConfig,
  client: NewsroomServerClient,
  options: { retries?: number; retryDelayMs?: number } = {}
): Promise<void> {
  const retries = options.retries ?? 2;
  const retryDelayMs = options.retryDelayMs ?? 1500;
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      const { lease } = await client.getPrimaryLease();
      if (!lease) return;
      if (lease.clientId !== config.client.clientId || !(await client.heartbeatLease(config.client.clientId)).ok) {
        throw new Error("当前设备未持有主力机租约，已停止同步和投递");
      }
      return;
    } catch (error) {
      lastError = error;
      if (attempt < retries && isTransientPrimaryError(error)) {
        const delay = retryDelayMs * (attempt + 1);
        if (delay > 0) {
          await new Promise((resolve) => setTimeout(resolve, delay));
        }
        continue;
      }
      throw error;
    }
  }
  throw lastError;
}

export async function syncWorkspace(options: SyncWorkspaceOptions): Promise<SyncWorkspaceSummary> {
  const { config } = options;
  await fs.mkdir(config.client.dataDir, { recursive: true, mode: 0o700 });

  const archiver = new VaultArchiver(config.vault.path);
  const events = new EventTimelineManager(config.vault.path, config.general.timezone);
  const staging = new StagingQueue(config.client.dataDir);
  const syncToken = process.env[config.server.syncTokenEnv];
  const client =
    options.client ??
    new NewsroomServerClient({
      baseUrl: config.server.baseUrl,
      token: syncToken
    });

  let archivedBriefs = 0;
  let archivedRankings = 0;
  let archivedDrafts = 0;

  const queue = new Handoff(config.client.dataDir);
  const reserved = await reservedEditions(queue);
  const all = await staging.listStagedDrafts(options.editionId);
  // 在途分段必须属于同一版本，上一版的回执处理完后再接收修订。
  const deferredEditions = [...new Set(all.map((s) => s.draft.editionId).filter((id) => reserved.has(id)))];
  const blocked = new Set<EditionId>();
  const staged = all.filter((s) => !reserved.has(s.draft.editionId));
  const latest = new Map<EditionId, (typeof staged)[number]>();
  for (const item of staged) {
    const previous = latest.get(item.draft.editionId);
    if (previous?.draft.revision === item.draft.revision &&
        previous.draft.contentSha256 !== item.draft.contentSha256) {
      if (!options.onDraftFailure) throw new Error("Conflicting drafts for " + item.draft.editionId);
      blocked.add(item.draft.editionId);
      options.onDraftFailure(item.draft.editionId);
    }
    latest.set(item.draft.editionId, item);
  }
  if (!options.skipRemote) {
    await verifyPrimary(config, client);
    // 1. Sync unsynced raw briefs -> archive -> ack-sync
    const syncedBriefKeys = new Set<string>();
    for (;;) {
      const { briefs } = await client.listBriefs({ unsyncedOnly: true, limit: 100 });
      let progress = 0;
      for (const brief of briefs) {
        const briefKey = `${brief.source}::${brief.channel}::${brief.issueId}::${brief.revision}`;
        if (syncedBriefKeys.has(briefKey)) continue;
        syncedBriefKeys.add(briefKey);
        await archiver.archiveBrief(brief, config.general.timezone);
        await client.ackBriefSync({
          source: brief.source,
          channel: brief.channel,
          issueId: brief.issueId,
          revision: brief.revision
        });
        archivedBriefs += 1;
        progress += 1;
      }
      if (briefs.length < 100 || progress === 0) break;
    }

    // 2. Sync rankings for requested or latest edition
    for (const editionId of options.editionId ? [options.editionId] : latest.keys()) {
      const { snapshots } = await client.getRankings({ editionId, limit: 100 });
      if (snapshots.length > 0) {
        let prevSnapshots: RankingBoardSnapshot[] = [];
        if (editionId.endsWith("-PM")) {
          const amEdition = `${editionId.slice(0, 10)}-AM` as EditionId;
          prevSnapshots = (await client.getRankings({ editionId: amEdition, limit: 100 })).snapshots;
        }
        await archiver.archiveRankingEdition(editionId, snapshots, prevSnapshots);
        archivedRankings += 1;
      }
    }

    // 3. Update sources directory note
    const { sources } = await client.listSources();
    if (sources.length > 0) {
      await archiver.updateSourcesIndex(sources);
    }
  }

  // 4. Archive validated staged drafts + update event timelines -> optionally update Server ledger
  const ready = new Set<EditionId>();
  const summaryUpdates = new Map<EditionId, SummaryHandoffRecord | null>();
  for (const { draft } of latest.values()) {
    const id = draft.editionId;
    if (blocked.has(id)) continue;
    try {
      const remote = options.skipRemote ? undefined : await client.getEdition(id);
      if (remote && remote.draftRevision > draft.revision) continue;
      if (remote?.draftRevision === draft.revision && remote.draftSha256 &&
          remote.draftSha256 !== draft.contentSha256) {
        throw new Error(`${id} 与服务端同一修订号的校验值冲突`);
      }
      const deliveryMode = draft.deliveryMode ?? (draft.chatSummary?.trim() ? "summary" : remote?.deliveryMode);
      const res = await archiver.archiveEditionDraft(draft, {
        cutoffAt: remote?.manifest.windowEnd,
        deliveryMode,
        deliveryStatus: remote?.deliveryStatus,
        publishedAt: remote?.publishedAt
      });
      if (res.stale) throw new Error(`${id} 的本机归档版本更高，已保留原件和暂存稿`);
      if (res.changed) archivedDrafts++;
      if (res.changed || (remote && (remote.archiveStatus !== "archived" ||
          remote.draftSha256 !== res.contentSha256))) {
        for (const ev of draft.eventUpdates) {
          await events.upsertEventProgress({
            ...ev, editionId: id, occurredAt: draft.finalizedAt
          });
        }
        if (draft.openSourcePicks?.length) {
          await archiver.appendOpenSourcePicks(id, draft.openSourcePicks);
        }
      }
      if (remote && (remote.archiveStatus !== "archived" || remote.draftSha256 !== res.contentSha256 ||
          remote.draftRevision !== draft.revision)) {
        if (!res.changed && !(await archiver.readReport(id))?.markdown) {
          throw new Error(`${id} 正文无法校验，已保留原件和暂存稿`);
        }
        await client.updateEditionState(id, {
          draftRevision: draft.revision,
          draftSha256: res.contentSha256,
          preferenceRevision: draft.preferenceRevision,
          archiveStatus: "archived",
          deliveryMode,
          finalizedAt: draft.finalizedAt
        });
      }
      if (remote && remote.deliveryStatus !== "delivered") {
        ready.add(id);
        summaryUpdates.set(
          id,
          draft.chatSummary?.trim()
            ? {
                editionId: id,
                revision: draft.revision,
                hash: res.contentSha256,
                chatSummary: draft.chatSummary.trim()
              }
            : null
        );
      }
    } catch (error) {
      if (!options.onDraftFailure) throw error;
      blocked.add(id);
      options.onDraftFailure(id);
    }
  }

  // 4b. 自动归档超过 14 天无更新的休眠事件，并刷新首页导航
  await events.archiveStaleEvents();
  const latestDraftDate = [...latest.values()]
    .map((item) => item.draft.editionId.slice(0, 10))
    .sort()
    .at(-1);
  if (latestDraftDate) {
    await archiver.updateHomeIndex(latestDraftDate);
  }

  // 5. Rebuild local FTS cache
  const fts = new VaultFtsIndex(path.join(config.client.dataDir, "fts-cache.sqlite"));
  let indexedNotes = 0;
  try {
    indexedNotes = (await fts.rebuildFromVault(config.vault.path)).indexedCount;
  } finally {
    fts.close();
  }

  // 6. Optional Git sync
  let gitCommitted = false;
  let gitPushed = false;
  let s3Uploaded = 0;
  if (!options.skipRemote && config.vault.sync.adapter === "s3") {
    const synced = await createS3VaultSync().sync({ vaultRoot: config.vault.path, message: "同步知讯归档" });
    s3Uploaded = synced.changedFiles.length;
  }
  if (!options.skipRemote && !options.skipGitSync && config.vault.sync.adapter === "git") {
    const git = new GitVaultSyncAdapter({
      remote: config.vault.sync.remote,
      branch: config.vault.sync.branch,
      autoCommit: config.vault.sync.autoCommit,
      autoPush: config.vault.sync.autoPush
    });
    const health = await git.healthCheck(config.vault.path);
    if (health.ok) {
      const syncRes = await git.sync({
        vaultRoot: config.vault.path,
        message: `chore(vault): sync newsroom archive (${new Date().toISOString().slice(0, 16)})`
      });
      gitCommitted = syncRes.committed;
      gitPushed = syncRes.pushed;
    }
  }

  // 只有全部步骤成功后才消费队列。本地模式保留待上报的定稿。
  if (!options.skipRemote) {
    // 手动 sync 和自动归档都先记录交接，再移除暂存稿。只有 process 可以发送。
    for (const [id, summaryRecord] of summaryUpdates.entries()) {
      if (summaryRecord) {
        await queue.write("summary-" + id, summaryRecord);
      } else {
        await queue.remove("summary-" + id);
      }
    }
    for (const id of ready) await queue.write("ready-" + id, id);
    for (const record of staged) {
      if (!blocked.has(record.draft.editionId)) await staging.acknowledgeDraft(record);
    }
  }

  return {
    archivedBriefs,
    archivedRankings,
    archivedDrafts,
    deferredEditions,
    indexedNotes,
    s3Uploaded,
    gitCommitted,
    gitPushed
  };
}
