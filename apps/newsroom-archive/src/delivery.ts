import type { DeliveryChannel, EditionId } from "@orca-newsroom/contracts";
import type { NewsroomServerClient, ServerEditionRecord } from "@orca-newsroom/client-sdk";
import {
  chatCopy, Handoff, segmentMarkdownForChannel, sha256Hex,
  type BreakingDecision, type SummaryHandoffRecord
} from "@orca-newsroom/core";
import { formatBackfillSummaryMarkdown } from "./backfill.js";
import { VaultArchiver } from "./vault.js";

interface Outgoing {
  channel: string;
  mode: "full" | "summary";
  editions: Array<{ id: EditionId; hash: string; revision: number }>;
  breaking?: BreakingDecision;
  backfill?: boolean;
  omitFooter?: boolean;
  chatRequested?: boolean;
  markdown: string;
  reference: string;
  next: number;
  inFlight?: boolean;
  deliveredAt?: string;
  createdAt?: string;
  lastCheckedAt?: string;
}

export interface DeliveryResult {
  key: string;
  reference: string;
  segment?: number;
  status: "delivered" | "awaiting_chat" | "partial" | "failed" | "unknown" | "cancelled";
  chat?: string;
  count: number;
  createdAt?: string;
  ageMinutes?: number;
}

export async function reservedEditions(queue: Handoff): Promise<Set<EditionId>> {
  const ids = new Set<EditionId>();
  for (const key of await queue.keys("out-")) {
    const item = await queue.read<Outgoing>(key);
    for (const { id } of item?.editions ?? []) ids.add(id);
  }
  return ids;
}

export class DeliveryQueue {
  constructor(
    private readonly queue: Handoff,
    private readonly client: NewsroomServerClient,
    private readonly channel: DeliveryChannel,
    private readonly vault: VaultArchiver
  ) {}

  async enqueueReports(records: ServerEditionRecord[], backfill: boolean, nowMs = Date.now()): Promise<EditionId[]> {
    const missing: EditionId[] = [];
    const editions: Outgoing["editions"] = [];
    let body = "";
    for (const record of records) {
      const id = record.editionId;
      const report = await this.vault.readReport(id);
      if (record.archiveStatus !== "archived" || !report?.markdown || report.hash !== record.draftSha256 ||
          report.revision !== record.draftRevision) {
        missing.push(id);
        continue;
      }
      editions.push({ id, hash: report.hash, revision: report.revision });
      body = report.markdown;
    }
    if (missing.length || records.length === 0) return missing;
    const first = editions[0]!;
    const multiSummary = records.length > 1;
    const summaryHandoff = !multiSummary
      ? await this.queue.read<SummaryHandoffRecord>("summary-" + first.id)
      : undefined;
    const hasSingleSummary = Boolean(
      summaryHandoff &&
      summaryHandoff.hash === first.hash &&
      summaryHandoff.revision === first.revision &&
      summaryHandoff.chatSummary.trim()
    );
    const key = "out-" + sha256Hex(JSON.stringify(editions));
    if (!await this.queue.read(key)) {
      const mode: "full" | "summary" = multiSummary || hasSingleSummary ? "summary" : "full";
      const singleBody = hasSingleSummary ? summaryHandoff!.chatSummary.trim() : body;
      const item: Outgoing = {
        channel: this.channel.id, editions, mode, next: 0, backfill,
        omitFooter: hasSingleSummary && !backfill,
        markdown: multiSummary ? formatBackfillSummaryMarkdown(records) : (backfill ? "补发 · " + first.id + "\n\n" : "") + singleBody,
        reference: multiSummary ? "补报 " + key.slice(4, 16) : first.id + " r" + first.revision,
        createdAt: new Date(nowMs).toISOString()
      };
      await this.queue.write(key, item);
    }
    return [];
  }

  async enqueueBreaking(decision: BreakingDecision, nowMs = Date.now()): Promise<void> {
    const key = "out-breaking-" + sha256Hex(decision.candidateKey);
    if (await this.queue.read(key)) return;
    const item: Outgoing = {
      channel: this.channel.id, editions: [], mode: "full", next: 0,
      breaking: decision, markdown: decision.summary, reference: decision.candidateKey,
      createdAt: new Date(nowMs).toISOString()
    };
    await this.queue.write(key, item);
  }

  async drain(retryUnknown?: string, confirmSent?: string, nowMs = Date.now()): Promise<DeliveryResult[]> {
    const results: DeliveryResult[] = [];
    for (const key of await this.queue.keys("out-")) {
      const item = await this.queue.read<Outgoing>(key);
      if (!item) continue;
      if (!item.createdAt) {
        const meta = await this.queue.stat(key);
        item.createdAt = new Date(meta?.mtimeMs ?? nowMs).toISOString();
      }
      const result = await this.deliver(key, item, retryUnknown === key, confirmSent === key, nowMs);
      results.push(result);
    }
    return results;
  }

  async markChatRequested(key: string): Promise<void> {
    const item = await this.queue.read<Outgoing>(key);
    if (item) await this.queue.write(key, { ...item, chatRequested: true });
  }

  private async deliver(
    key: string,
    item: Outgoing,
    retryUnknown: boolean,
    confirmSent: boolean,
    nowMs = Date.now()
  ): Promise<DeliveryResult> {
    const createdMs = item.createdAt ? Date.parse(item.createdAt) : nowMs;
    const ageMinutes = Number.isFinite(createdMs) ? Math.max(0, Math.floor((nowMs - createdMs) / 60_000)) : 0;
    const result = (status: DeliveryResult["status"], chat?: string): DeliveryResult => ({
      key, reference: item.reference, status, chat, count: item.editions.length,
      segment: item.inFlight ? item.next + 1 : undefined,
      createdAt: item.createdAt,
      ageMinutes
    });
    if (item.channel !== this.channel.id) return result("unknown");
    const pending = [];
    for (const edition of item.editions) {
      const current = await this.client.getEdition(edition.id);
      if (current.deliveryStatus === "delivered") continue;
      if (current.archiveStatus !== "archived" || current.draftSha256 !== edition.hash ||
          current.draftRevision !== edition.revision) {
        await this.queue.remove(key);
        return result("cancelled");
      }
      pending.push(edition);
    }
    if (!item.breaking && !item.deliveredAt && pending.length !== item.editions.length) {
      await this.queue.remove(key);
      return result("cancelled");
    }
    if (item.breaking && !item.deliveredAt) {
      const { candidates } = await this.client.listPendingBreakingCandidates(50);
      if (!candidates.some((c) => c.candidateKey === item.breaking!.candidateKey && c.factHash === item.breaking!.factHash)) {
        await this.queue.remove(key);
        return result("cancelled");
      }
    }
    if (!item.deliveredAt) {
      if (this.channel.hasAssistantMessage) {
        const text = item.omitFooter ? item.markdown.trim() : chatCopy(item.markdown, item.reference);
        if (!confirmSent && !(await this.channel.hasAssistantMessage(text))) {
          if (retryUnknown) {
            item.backfill = true;
            item.chatRequested = false;
            await this.queue.write(key, item);
          }
          return result("awaiting_chat", item.backfill && !item.chatRequested ? text : undefined);
        }
      } else {
        if (!this.channel.deliver) throw new Error("Channel cannot send messages");
        if (item.inFlight && confirmSent) {
          // 人工核对的只是连接中断时的那一段。后续内容仍需逐段获取回执。
          item.inFlight = false;
          item.next++;
          await this.queue.write(key, item);
        }
        if (item.inFlight && !retryUnknown) return result("unknown");
        const segments = segmentMarkdownForChannel(item.markdown, {
          titlePrefix: item.reference, maxCodeUnits: this.channel.maxMessageCodeUnits
        });
        if (!segments.length) throw new Error("Empty delivery");
        for (; item.next < segments.length;) {
          // 非幂等网络调用先落盘。网络超时或进程中断后，等待人工核实才重试。
          item.inFlight = true;
          await this.queue.write(key, item);
          let receipt;
          try {
            receipt = await this.channel.deliver({
              editionId: item.mode === "full" ? item.editions[0]?.id : undefined,
              mode: item.mode, segments: [segments[item.next]!]
            });
          } catch {
            return result("unknown");
          }
          if (receipt.status !== "delivered" || receipt.channel !== item.channel) {
            if (receipt.status !== "failed") return result("unknown");
            item.inFlight = false;
            await this.queue.write(key, item);
            const status = item.next ? "partial" : "failed";
            for (const { id } of pending) {
              await this.client.updateEditionState(id, { deliveryStatus: status, deliveryMode: item.mode });
            }
            return result(status);
          }
          item.next++;
          item.inFlight = false;
          await this.queue.write(key, item);
        }
      }
      // 先持久化整次送达结果，账本回写失败时仅重试记账。
      item.deliveredAt = new Date().toISOString();
      await this.queue.write(key, item);
    }

    for (const { id, revision, hash } of pending) {
      await this.client.updateEditionState(id, {
        draftRevision: revision, draftSha256: hash,
        deliveryMode: item.mode, deliveryStatus: "delivered", publishedAt: item.deliveredAt
      });
    }
    for (const edition of item.editions) {
      await this.vault.recordDelivery(edition, item.mode, item.deliveredAt);
      await this.queue.remove("summary-" + edition.id);
    }
    if (item.breaking) {
      const { candidateKey, eventId, factHash, summary, evidenceUrls } = item.breaking;
      await this.client.recordBreakingDelivery({
        candidateKey, eventId, factHash, channel: item.channel, summary, evidenceUrls
      });
      await this.queue.remove("decision-" + sha256Hex(candidateKey));
    }
    await this.queue.remove(key);
    return result("delivered");
  }
}
