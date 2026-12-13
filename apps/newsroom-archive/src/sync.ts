import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GitVaultSyncAdapter } from "@orca-newsroom/adapter-vault-sync";
import { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import type { EditionId, NewsroomConfig, RankingBoardSnapshot } from "@orca-newsroom/contracts";
import { StagingQueue, VaultFtsIndex } from "@orca-newsroom/core";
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
  } catch {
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
}

export interface SyncWorkspaceSummary {
  archivedBriefs: number;
  archivedRankings: number;
  archivedDrafts: number;
  indexedNotes: number;
  gitCommitted: boolean;
  gitPushed: boolean;
}

export async function syncWorkspace(options: SyncWorkspaceOptions): Promise<SyncWorkspaceSummary> {
  const { config } = options;
  await fs.mkdir(config.client.dataDir, { recursive: true, mode: 0o700 });

  const archiver = new VaultArchiver(config.vault.path);
  const events = new EventTimelineManager(config.vault.path);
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

  if (!options.skipRemote) {
    // 1. Sync unsynced raw briefs -> archive -> ack-sync
    const { briefs } = await client.listBriefs({ unsyncedOnly: true, limit: 100 });
    for (const brief of briefs) {
      await archiver.archiveBrief(brief);
      await client.ackBriefSync({
        source: brief.source,
        channel: brief.channel,
        issueId: brief.issueId,
        revision: brief.revision
      });
      archivedBriefs += 1;
    }

    // 2. Sync rankings for requested or latest edition
    if (options.editionId) {
      const { snapshots } = await client.getRankings({ editionId: options.editionId, limit: 100 });
      if (snapshots.length > 0) {
        let prevSnapshots: RankingBoardSnapshot[] = [];
        if (options.editionId.endsWith("-PM")) {
          const amEdition = `${options.editionId.slice(0, 10)}-AM` as EditionId;
          prevSnapshots = (await client.getRankings({ editionId: amEdition, limit: 100 })).snapshots;
        }
        await archiver.archiveRankingEdition(options.editionId, snapshots, prevSnapshots);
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
  const stagedDrafts = await staging.listStagedDrafts();
  for (const item of stagedDrafts) {
    const res = await archiver.archiveEditionDraft(item.draft);
    for (const ev of item.draft.eventUpdates) {
      await events.upsertEventProgress({
        ...ev,
        editionId: item.draft.editionId,
        occurredAt: item.draft.finalizedAt
      });
    }
    archivedDrafts += 1;
    if (!options.skipRemote) {
      await client
        .updateEditionState(item.draft.editionId, {
          draftRevision: item.draft.revision,
          draftSha256: res.contentSha256,
          preferenceRevision: item.draft.preferenceRevision,
          archiveStatus: "archived",
          finalizedAt: item.draft.finalizedAt
        })
        .catch(() => {
          // Edition manifest might not be frozen on server in local-only draft tests
        });
    }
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
  if (!options.skipGitSync && config.vault.sync.adapter === "git") {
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

  return {
    archivedBriefs,
    archivedRankings,
    archivedDrafts,
    indexedNotes,
    gitCommitted,
    gitPushed
  };
}
