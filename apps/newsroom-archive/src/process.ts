import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { DeliveryChannel, EditionId, NewsroomConfig } from "@orca-newsroom/contracts";
import { NewsroomServerClient, type ServerEditionRecord } from "@orca-newsroom/client-sdk";
import { Handoff, sha256Hex, StagingQueue, type BreakingDecision, type PendingWork } from "@orca-newsroom/core";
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
  try {
    db.exec("BEGIN IMMEDIATE");
    return await task();
  } finally {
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

    const staged = await new StagingQueue(config.client.dataDir).listStagedDrafts();
    const blocked = new Set<EditionId>();
    const hasPendingDrafts = staged.some((s) => !reserved.has(s.draft.editionId));
    const hasUnsyncedBriefs = !hasPendingDrafts &&
      (await client.listBriefs({ unsyncedOnly: true, limit: 1 })).briefs.length > 0;
    if (hasPendingDrafts || hasUnsyncedBriefs) {
      await syncWorkspace({
        config, client, skipGitSync: options.skipGitSync, onDraftFailure: (id) => blocked.add(id)
      });
    }
    for (const key of await queue.keys("ready-")) {
      const id = await queue.read<EditionId>(key);
      if (!id || blocked.has(id)) continue;
      if (!batch.includes(id) && !reserved.has(id)) {
        const record = await client.getEdition(id);
        if (record.deliveryStatus !== "delivered" && (await outbox.enqueueReports([record], false)).length) {
          blocked.add(id);
          continue;
        }
      }
      await queue.remove(key);
    }

    const work: PendingWork = { missing: [], chat: [] };
    if (batch.length && !batch.some((id) => blocked.has(id))) {
      const records = [];
      for (const id of batch) {
        const record = await client.getEdition(id);
        if (record.deliveryStatus !== "delivered") records.push(record);
      }
      work.missing = await outbox.enqueueReports(records, true);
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
        await outbox.enqueueBreaking(decision);
      }
    }

    const deliveries = await outbox.drain(options.retryUnknown, options.confirmSent);
    work.chat = deliveries.flatMap((d) => d.chat ? [d.chat] : []);
    const handled = new Set(await queue.keys("decision-"));
    const { candidates } = await client.listPendingBreakingCandidates(50);
    const unreviewed = candidates.filter((c) => !handled.has("decision-" + sha256Hex(c.candidateKey)));
    await queue.write("work", work);
    // 单次唤醒后只查回执。输出被截断或任务中止时，核实后可按 key 再次请求输出。
    if (options.precheck) {
      for (const d of deliveries) if (d.chat) await outbox.markChatRequested(d.key);
    }
    return {
      appliedCount: deliveries.reduce((sum, d) => sum + (d.status === "delivered" ? d.count : 0), 0),
      missing: work.missing, blocked: [...blocked], deliveries, candidates: unreviewed,
      count: unreviewed.length + work.missing.length + work.chat.length
    };
  });
}
