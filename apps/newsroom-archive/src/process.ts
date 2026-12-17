import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeliveryChannel, EditionId, NewsroomConfig } from "@orca-newsroom/contracts";
import { NewsroomServerClient, type ServerEditionRecord } from "@orca-newsroom/client-sdk";
import { Handoff, sha256Hex, StagingQueue, type BreakingDecision, type PendingWork } from "@orca-newsroom/core";
import { clearCommandFailures, evaluateHealthAlerts, type HealthCheckOptions } from "./alerts.js";
import { planOfflineBackfill } from "./backfill.js";
import { configuredChannel } from "./channels.js";
import { DeliveryQueue, reservedEditions } from "./delivery.js";
import { syncWorkspace, verifyPrimary } from "./sync.js";
import { VaultArchiver } from "./vault.js";

export async function listBackfill(client: NewsroomServerClient) {
  const records: ServerEditionRecord[] = [];
  let before: EditionId | undefined;
  for (;;) {
    const { editions } = await client.listEditions(100, before);
    records.push(...editions);
    if (editions.length < 100) return planOfflineBackfill(records);
    const last = editions.at(-1)!.editionId;
    if (before && last >= before) throw new Error("Edition pagination stalled");
    before = last;
  }
}

// SQLite 在进程异常退出时释放写锁，下一轮可以继续处理持久化的队列。
export async function withArchiveLock<T>(dataDir: string, task: () => Promise<T>): Promise<T> {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path.join(dataDir, "archive-lock.sqlite"));
  let locked = false;
  try {
    db.exec("PRAGMA busy_timeout = 15000;");
    db.exec("BEGIN IMMEDIATE");
    locked = true;
    return await task();
  } finally {
    if (locked) {
      try {
        db.exec("ROLLBACK");
      } catch {
        // Ignore rollback failure on close
      }
    }
    db.close();
  }
}

export interface ProcessOptions {
  config: NewsroomConfig;
  client?: NewsroomServerClient;
  channel?: DeliveryChannel;
  backfill?: boolean;
  precheck?: boolean;
  skipGitSync?: boolean;
  retryUnknown?: string;
  confirmSent?: string;
  alertOptions?: HealthCheckOptions;
}

export async function processPending(options: ProcessOptions) {
  const { config } = options;
  return withArchiveLock(config.client.dataDir, async () => {
    const client = options.client ?? new NewsroomServerClient({
      baseUrl: config.server.baseUrl, token: process.env[config.server.syncTokenEnv]
    });
    await verifyPrimary(config, client);
    const channel = options.channel ?? configuredChannel(config);
    if (["webhook", "feishu"].includes(channel.id) && !(await channel.healthCheck()).ok) {
      throw new Error("Invalid delivery endpoint");
    }
    const queue = new Handoff(config.client.dataDir);
    const outbox = new DeliveryQueue(queue, client, channel, new VaultArchiver(config.vault.path));
    let batch = await queue.read<EditionId[]>("backfill") ?? [];
    const reserved = await reservedEditions(queue);
    if (options.backfill && !batch.length) {
      const plan = await listBackfill(client);
      batch = plan.orderedEditions.map((e) => e.editionId).filter((id) => !reserved.has(id));
      if (batch.length) await queue.write("backfill", batch);
    }

    const stagingQueue = new StagingQueue(config.client.dataDir);
    const staged = await stagingQueue.listStagedDrafts();
    const blocked = new Set<EditionId>();
    const hasPendingDrafts = staged.some((s) => !reserved.has(s.draft.editionId));
    const hasUnsyncedBriefs = !hasPendingDrafts &&
      (await client.listBriefs({ unsyncedOnly: true, limit: 1 })).briefs.length > 0;
    if (hasPendingDrafts || hasUnsyncedBriefs) {
      await syncWorkspace({
        config, client, skipGitSync: options.skipGitSync, onDraftFailure: (id) => blocked.add(id)
      });
    }
    const nowDate = options.alertOptions?.nowImpl ? options.alertOptions.nowImpl() : new Date();
    const nowMs = nowDate.getTime();
    await stagingQueue.pruneStaleInProgressDrafts(48 * 3600_000, nowMs);
    for (const key of await queue.keys("ready-")) {
      const id = await queue.read<EditionId>(key);
      if (!id || blocked.has(id)) continue;
      if (!batch.includes(id) && !reserved.has(id)) {
        const record = await client.getEdition(id);
        if (record.deliveryStatus !== "delivered" && (await outbox.enqueueReports([record], false, nowMs)).length) {
          blocked.add(id);
          continue;
        }
      }
      await queue.remove(key);
    }

    const work: PendingWork = { missing: [], chat: [], alerts: [] };
    if (batch.length && !batch.some((id) => blocked.has(id))) {
      const records = [];
      for (const id of batch) {
        const record = await client.getEdition(id);
        if (record.deliveryStatus !== "delivered") records.push(record);
      }
      work.missing = await outbox.enqueueReports(records, true, nowMs);
      if (!work.missing.length) await queue.remove("backfill");
    }

    const pending = await client.listPendingBreakingCandidates(50);
    for (const candidate of pending.candidates) {
      const key = "decision-" + sha256Hex(candidate.candidateKey);
      const decision = await queue.read<BreakingDecision>(key);
      if (!decision || decision.factHash !== candidate.factHash || decision.candidateKey !== candidate.candidateKey) continue;
      if (decision.action === "dismiss") {
        await client.dismissBreakingCandidate(candidate.candidateKey);
        await queue.remove(key);
      } else if (decision.action === "publish" && decision.eventId && decision.summary.trim() && decision.evidenceUrls.length) {
        await outbox.enqueueBreaking(decision, nowMs);
      }
    }

    const deliveries = await outbox.drain(options.retryUnknown, options.confirmSent, nowMs);
    work.chat = deliveries.flatMap((d) => d.chat ? [d.chat] : []);
    const handled = new Set(await queue.keys("decision-"));
    const { candidates } = await client.listPendingBreakingCandidates(50);
    const unreviewed = candidates.filter((c) => !handled.has("decision-" + sha256Hex(c.candidateKey)));

    const { activeAlerts, dueAlerts } = await evaluateHealthAlerts({
      config,
      client,
      channel,
      deliveries,
      blocked: [...blocked],
      options: options.alertOptions
    });

    // 若本轮没有新到期告警但上一轮刚写入的告警在 3 分钟内且尚未消警（或为一次性离线故障补报），保留给 get_pending_work 读取且不重复计数。
    let persistedAlerts = dueAlerts;
    if (dueAlerts.length === 0) {
      const activeIds = new Set(activeAlerts.map((a) => a.id));
      const prevWork = await queue.read<PendingWork>("work");
      const freshPrev = (prevWork?.alerts ?? []).filter((a) => {
        const ts = Date.parse(a.detectedAt);
        const stillRelevant =
          activeIds.has(a.id) || a.kind === "precheck_failed" || a.kind === "sync_failed";
        return stillRelevant && Number.isFinite(ts) && nowMs - ts >= 0 && nowMs - ts < 3 * 60_000;
      });
      if (freshPrev.length > 0) {
        persistedAlerts = freshPrev;
      }
    }
    work.alerts = persistedAlerts;
    await queue.write("work", work);
    if (options.precheck) {
      await clearCommandFailures(config.client.dataDir, "check-breaking");
      // 单次唤醒后只查回执。输出被截断或任务中止时，核实后可按 key 再次请求输出。
      for (const d of deliveries) if (d.chat) await outbox.markChatRequested(d.key);
    }
    return {
      appliedCount: deliveries.reduce((sum, d) => sum + (d.status === "delivered" ? d.count : 0), 0),
      missing: work.missing,
      blocked: [...blocked],
      deliveries,
      candidates: unreviewed,
      alerts: dueAlerts,
      activeAlerts,
      count: unreviewed.length + work.missing.length + work.chat.length + dueAlerts.length
    };
  });
}
