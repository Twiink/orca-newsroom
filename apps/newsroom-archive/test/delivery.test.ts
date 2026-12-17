import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import type { DeliveryChannel, EditionId, NewsroomConfig } from "@orca-newsroom/contracts";
import { chatCopy, Handoff, sha256Hex, StagingQueue } from "@orca-newsroom/core";
import { OrcaChatChannel } from "@orca-newsroom/adapter-channels";
import { buildServer } from "../../newsroom-server/src/app.js";
import { InMemoryLedgerStore } from "../../newsroom-server/src/store/memory.js";
import {
  listBackfill,
  loadNewsroomConfig,
  processPending,
  readRecentErrors,
  recordCommandFailure,
  syncWorkspace,
  VaultArchiver
} from "../src/index.js";

const AM = "2026-12-14-AM";
const PM = "2026-12-14-PM";

describe("Archive and acknowledged delivery", () => {
  let root: string, app: ReturnType<typeof buildServer>, store: InMemoryLedgerStore;
  let config: NewsroomConfig, client: NewsroomServerClient, channel: DeliveryChannel;
  let sent: string[], staging: StagingQueue;
  const freeze = (editionId: EditionId) => client.freezeEdition({
    editionId, windowStart: "2026-12-13T20:45:00+08:00", windowEnd: "2026-12-14T08:45:00+08:00"
  });
  const stage = (editionId: EditionId, markdown = "# 新闻\n\n测试正文", revision = 1) =>
    staging.stageEditionDraft({
      editionId, markdown, contentSha256: sha256Hex(markdown), revision,
      completeMarker: true, finalizedAt: new Date().toISOString(), preferenceRevision: "r1", eventUpdates: []
    });
  const processOnce = (backfill = false) => processPending({ config, channel, client, backfill, skipGitSync: true });

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "newsroom-delivery-"));
    config = await loadNewsroomConfig("config/newsroom.example.toml");
    config.vault.path = path.join(root, "vault");
    config.client.dataDir = path.join(root, "data");
    config.client.clientId = "A";
    store = new InMemoryLedgerStore();
    app = buildServer({ store });
    config.server.baseUrl = await app.listen({ host: "127.0.0.1", port: 0 });
    client = new NewsroomServerClient({ baseUrl: config.server.baseUrl });
    staging = new StagingQueue(config.client.dataDir);
    await new VaultArchiver(config.vault.path).initializeVault();
    sent = [];
    channel = {
      id: "mock", maxMessageCodeUnits: 400, supportsProactiveSegmentation: true,
      healthCheck: async () => ({ ok: true, details: "ready" }),
      deliver: async ({ segments, mode }) => {
        sent.push(segments[0]!.markdown);
        return { channel: "mock", mode, status: "delivered" };
      }
    };
    await freeze(AM);
  });

  afterEach(async () => {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it("keeps a draftless edition pending until the missing draft is supplied", async () => {
    expect(await processOnce(true)).toMatchObject({ appliedCount: 0, missing: [AM] });
    expect((await listBackfill(client)).pendingCount).toBe(1);
    expect(await client.getEdition(AM)).toMatchObject({ archiveStatus: "pending", deliveryStatus: "pending", publishedAt: null });
    expect(sent).toEqual([]);
    await stage(AM);
    expect((await processOnce()).appliedCount).toBe(1);
    expect(sent[0]).toContain("补发");
    expect(sent[0]).toContain("测试正文");
    expect((await listBackfill(client)).pendingCount).toBe(0);
    await processOnce(true);
    expect(sent).toHaveLength(1);
  });

  it("retains a handoff after manual sync and confirms only the requested edition", async () => {
    await freeze(PM);
    await stage(PM, "晚报原文");
    await stage(AM, "早报原文");
    await syncWorkspace({ config, client, editionId: AM, skipGitSync: true });
    expect(sent).toEqual([]);
    expect((await staging.listStagedDrafts()).map((s) => s.draft.editionId)).toEqual([PM]);
    const file = path.join(config.vault.path, "01-每日资讯/2026/12/2026-12-14 日报.md");
    await fs.appendFile(file, "\n用户私有批注\n");
    await processOnce();
    await processOnce();
    expect(sent.sort()).toEqual(["早报原文", "晚报原文"]);
    const text = await fs.readFile(file, "utf8");
    expect(text).toContain("delivery_status: delivered");
    expect(text).toContain("用户私有批注");
    expect((await client.getEdition(AM)).deliveryStatus).toBe("delivered");
  });

  it("sends one batch summary only when both reports are archived", async () => {
    await freeze(PM);
    await stage(AM);
    expect((await processOnce(true)).missing).toEqual([PM]);
    expect(sent).toEqual([]);
    await stage(PM);
    expect((await processOnce()).appliedCount).toBe(2);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("共 2 期");
    for (const id of [AM, PM]) {
      expect(await client.getEdition(id as EditionId)).toMatchObject({
        archiveStatus: "archived", deliveryMode: "summary", deliveryStatus: "delivered"
      });
    }
  });

  it("retries the remaining segments and does not send again on a ledger error", async () => {
    const calls: number[] = [];
    channel.deliver = async ({ segments, mode }) => {
      calls.push(segments[0]!.index);
      return { channel: "mock", mode, status: calls.length === 2 ? "failed" : "delivered" };
    };
    await stage(AM, "a".repeat(240) + "\n\n" + "b".repeat(240));
    await processOnce();
    expect((await client.getEdition(AM)).deliveryStatus).toBe("partial");
    vi.spyOn(client, "updateEditionState").mockRejectedValueOnce(new Error("offline"));
    await expect(processOnce()).rejects.toThrow("offline");
    await processOnce();
    expect(calls).toEqual([1, 2, 2]);
    expect((await client.getEdition(AM)).deliveryStatus).toBe("delivered");
  });

  it("never retries an ambiguous network outcome automatically", async () => {
    let calls = 0;
    channel.deliver = async () => { calls++; throw new Error("timeout"); };
    await stage(AM);
    const unknown = (await processOnce()).deliveries[0]!;
    expect(unknown).toMatchObject({ status: "unknown", segment: 1 });
    await processOnce(true);
    expect(calls).toBe(1);
    expect((await client.getEdition(AM)).deliveryStatus).not.toBe("delivered");
    await processPending({ config, channel, client, confirmSent: unknown.key });
    expect(calls).toBe(1);
    expect((await client.getEdition(AM)).deliveryStatus).toBe("delivered");
  });

  it("limits a manual retry to the selected unknown message", async () => {
    await freeze(PM);
    await stage(AM);
    await stage(PM);
    channel.deliver = async () => { throw new Error("offline"); };
    const pending = (await processOnce()).deliveries;
    expect(pending).toHaveLength(2);
    channel.deliver = async ({ mode, editionId }) => {
      sent.push(editionId!);
      return { channel: "mock", mode, status: "delivered" };
    };
    const retryUnknown = pending.find((d) => d.reference.includes(PM))!.key;
    await processPending({ config, client, channel, retryUnknown });
    expect(sent).toEqual([PM]);
    expect((await client.getEdition(AM)).deliveryStatus).toBe("pending");
  });

  it("reads only the original draft for delivery and preserves notes on a revision", async () => {
    await stage(AM, "version one");
    await syncWorkspace({ config, client, skipGitSync: true });
    const file = path.join(config.vault.path, "01-每日资讯/2026/12/2026-12-14 日报.md");
    await fs.appendFile(file, "\n私人批注\n");
    await stage(AM, "version two", 2);
    await stage(AM, "version ten", 10);
    await processOnce();
    expect(sent).toEqual(["version ten"]);
    expect(await fs.readFile(file, "utf8")).toContain("私人批注");
    expect((await client.getEdition(AM)).draftRevision).toBe(10);
    expect(await staging.listStagedDrafts()).toEqual([]);
    const edited = (await fs.readFile(file, "utf8")).replace("version ten", "人工改稿");
    await fs.writeFile(file, edited);
    await stage(AM, "new version", 11);
    await freeze(PM);
    await stage(PM, "晚报");
    expect((await processOnce()).blocked).toEqual([AM]);
    expect(sent).toEqual(["version ten", "晚报"]);
    await expect(syncWorkspace({ config, client, editionId: AM, skipGitSync: true })).rejects.toThrow("已保留原件");
    expect(await fs.readFile(file, "utf8")).toBe(edited);
    expect(await staging.listStagedDrafts()).toHaveLength(1);
  });

  it("requires an exact assistant reply in the configured Orca home chat", async () => {
    const entries: object[] = [];
    channel = new OrcaChatChannel({ botName: "demo", execFileImpl: async (_, args) => ({
      stdout: JSON.stringify({ result: args[0] === "bot" ? { chats: [{ id: "h", home: true }] } : { entries } }),
      stderr: ""
    }) });
    const expected = chatCopy("新闻", AM + " r1");
    entries.push({ kind: "message", role: "user", text: expected }, { kind: "message", role: "assistant", text: "新闻" });
    await stage(AM, "新闻");
    expect((await processOnce()).deliveries[0]?.status).toBe("awaiting_chat");
    expect((await client.getEdition(AM)).deliveryStatus).toBe("pending");
    entries.push({ kind: "message", role: "assistant", text: expected });
    expect((await processOnce()).appliedCount).toBe(1);
    expect((await client.getEdition(AM)).deliveryStatus).toBe("delivered");
  });

  it("requests a chat backfill once and waits for a complete message before recording it", async () => {
    let reply = "";
    channel = { ...channel, id: "orca-chat", hasAssistantMessage: async (copy) => copy === reply };
    await stage(AM);
    const run = () => processPending({ config, channel, client, precheck: true, skipGitSync: true });
    await processOnce(true);
    const first = await run();
    expect(first.count).toBe(1);
    const copy = first.deliveries[0]!.chat!;
    reply = copy.slice(0, -12);
    expect((await run()).count).toBe(0);
    expect((await client.getEdition(AM)).deliveryStatus).toBe("pending");
    await processPending({ config, channel, client, retryUnknown: first.deliveries[0]!.key });
    expect((await run()).count).toBe(1);
    reply = copy;
    expect((await run()).appliedCount).toBe(1);
    expect((await run()).count).toBe(0);
  });

  it("acks verified breaking deliveries and dismisses non-news without another wake", async () => {
    const q = new Handoff(config.client.dataDir);
    for (const key of ["publish", "dismiss"] as const) {
      const factHash = sha256Hex(key);
      await store.enqueueBreakingCandidate({
        candidateKey: key, sourceId: "status:test", title: "test", canonicalUrl: "https://example.org",
        factHash, payload: {}
      });
      await q.stageDecision({
        candidateKey: key, factHash, action: key, eventId: "ev-test", summary: "通知", evidenceUrls: ["https://example.org"]
      });
    }
    expect((await processOnce()).count).toBe(0);
    expect((await client.listPendingBreakingCandidates()).count).toBe(0);
    expect((await processOnce()).count).toBe(0);
    expect(sent).toEqual(["通知"]);
  });

  it("syncs unsynced briefs promptly during processPending even without a staged draft", async () => {
    await store.saveBrief({
      source: "iDaily",
      channel: "开发",
      issueId: "idaily-dev-1809",
      revision: 1,
      title: "开发",
      publishedAt: null,
      receivedAt: "2026-12-14T10:09:25.000Z",
      contentHash: sha256Hex("# 开发\n\n- 摘要。"),
      rawMarkdown: "# 开发\n\n- 摘要。",
      tags: ["资料/原始简报", "来源/iDaily"]
    });
    const res = await processPending({ config, channel, client, precheck: true, skipGitSync: true });
    expect(res.count).toBe(0);
    const archived = await fs.readFile(
      path.join(config.vault.path, "02-原始简报/2026/12/2026-12-14 1809 iDaily 开发.md"),
      "utf8"
    );
    expect(archived).toContain("# 开发");
    expect((await store.listBriefs({ unsyncedOnly: true }))).toHaveLength(0);
  });

  it("archives full multi-section report to Obsidian while verifying Orca Home Chat receipt against clean summary", async () => {
    const fullMarkdown = "# 全球开发者早报 · 12 月 14 日\n\n## 开发与工程\n\n超详尽完整正文内容。";
    const summaryText =
      "# 全球开发者早报 · 12 月 14 日\n\n## 今日必看\n\n- 精炼摘要。\n\n---\n\n**阅读完整报告**\n- Obsidian 打开：[2026-12-14 日报](obsidian://open?vault=vault&file=01-%E6%AF%8F%E6%97%A5%E8%B5%84%E8%AE%AF%2F2026%2F12%2F2026-12-14%20%E6%97%A5%E6%8A%A5)";
    await staging.stageEditionDraft({
      editionId: AM,
      revision: 1,
      finalizedAt: new Date().toISOString(),
      preferenceRevision: "topics-1/preferences-1",
      markdown: fullMarkdown,
      contentSha256: sha256Hex(fullMarkdown),
      chatSummary: summaryText,
      deliveryMode: "summary",
      eventUpdates: [],
      completeMarker: true
    });

    const entries: object[] = [];
    channel = new OrcaChatChannel({
      botName: "demo",
      execFileImpl: async (_, args) => ({
        stdout: JSON.stringify({
          result: args[0] === "bot" ? { chats: [{ id: "h", home: true }] } : { entries }
        }),
        stderr: ""
      })
    });

    // First process archives full report to Obsidian and waits for clean summary in Home Chat
    const first = await processOnce();
    expect(first.deliveries[0]?.status).toBe("awaiting_chat");
    const archivedNote = await fs.readFile(
      path.join(config.vault.path, "01-每日资讯/2026/12/2026-12-14 日报.md"),
      "utf8"
    );
    expect(archivedNote).toContain("超详尽完整正文内容");
    expect(archivedNote).toContain("delivery_mode: summary");
    expect((await client.getEdition(AM)).deliveryStatus).toBe("pending");

    // Once assistant posts clean summary (without "知讯 · ... r1" footer), receipt confirms delivered
    entries.push({ kind: "message", role: "assistant", text: summaryText });
    const second = await processOnce();
    expect(second.appliedCount).toBe(1);
    expect((await client.getEdition(AM)).deliveryStatus).toBe("delivered");
    expect((await client.getEdition(AM)).deliveryMode).toBe("summary");
    const deliveredNote = await fs.readFile(
      path.join(config.vault.path, "01-每日资讯/2026/12/2026-12-14 日报.md"),
      "utf8"
    );
    expect(deliveredNote).toContain("delivery_status: delivered");
    expect(deliveredNote).toContain("超详尽完整正文内容");
  });

  it("stops the old machine when a new primary claims the lease", async () => {
    await stage(AM);
    await client.claimPrimaryLease({ clientId: "B", hostname: "test", os: "linux" });
    await expect(processOnce()).rejects.toThrow("租约");
    expect(sent).toEqual([]);
    expect((await client.getEdition(AM)).archiveStatus).toBe("pending");
  });

  it("allows manual --confirm-sent reconciliation for orca-chat items that scrolled past history", async () => {
    channel = {
      id: "orca-chat",
      supportsProactiveSegmentation: false,
      healthCheck: async () => ({ ok: true, details: "ok" }),
      hasAssistantMessage: async () => false
    };
    await stage(AM, "早报内容");
    const first = await processOnce();
    expect(first.deliveries[0]?.status).toBe("awaiting_chat");
    const key = first.deliveries[0]!.key;

    const confirmed = await processPending({ config, channel, client, confirmSent: key, skipGitSync: true });
    expect(confirmed.appliedCount).toBe(1);
    expect((await client.getEdition(AM)).deliveryStatus).toBe("delivered");
  });

  it("alerts on missed editions and stuck deliveries with cooldown deduplication and out-of-band webhook", async () => {
    await freeze(PM);
    let chatState: "working" | "done" = "working";
    const webhookBodies: unknown[] = [];
    const desktopCalls: string[][] = [];

    channel = {
      id: "orca-chat",
      supportsProactiveSegmentation: false,
      healthCheck: async () => ({ ok: true, details: "ok" }),
      hasAssistantMessage: async () => false,
      getChatState: async () => chatState
    };

    const alertBase = {
      webhookUrl: "https://hooks.example.invalid/alert",
      fetchImpl: async (_url: unknown, init?: RequestInit) => {
        webhookBodies.push(JSON.parse(String(init?.body ?? "{}")));
        return Response.json({ ok: true });
      },
      enableDesktopNotify: true,
      execFileImpl: async (_file: string, args: string[]) => {
        desktopCalls.push(args);
        return { stdout: "", stderr: "" };
      },
      publishSlaMinutes: 15,
      workingGraceMinutes: 15,
      stuckDeliveryMinutes: 10,
      cooldownMinutes: 120
    };

    // 21:20 (已超 21:00+15m) 但会话仍在 working 且未满 30m 宽限期 -> 暂不误报
    const tWorking = new Date("2026-12-14T21:20:00+08:00");
    const whileWorking = await processPending({
      config,
      channel,
      client,
      precheck: true,
      skipGitSync: true,
      alertOptions: { ...alertBase, nowImpl: () => tWorking }
    });
    expect(whileWorking.alerts).toEqual([]);
    expect(whileWorking.count).toBe(0);

    // 21:20 且会话已经 done（如被用户插话打断后中止）-> 立刻触发 missed_edition 告警 + 带外通知
    chatState = "done";
    const onMissed = await processPending({
      config,
      channel,
      client,
      precheck: true,
      skipGitSync: true,
      alertOptions: { ...alertBase, nowImpl: () => tWorking }
    });
    expect(onMissed.alerts).toHaveLength(1);
    expect(onMissed.alerts[0]?.kind).toBe("missed_edition");
    expect(onMissed.alerts[0]?.editionId).toBe(PM);
    expect(onMissed.count).toBe(1);
    expect(webhookBodies).toHaveLength(1);
    expect(desktopCalls).toHaveLength(1);

    // 2 分钟后再检 -> 处于冷却期内不重复刷屏（恢复零闲耗）
    const tCooldown = new Date("2026-12-14T21:22:00+08:00");
    const inCooldown = await processPending({
      config,
      channel,
      client,
      precheck: true,
      skipGitSync: true,
      alertOptions: { ...alertBase, nowImpl: () => tCooldown }
    });
    expect(inCooldown.alerts).toEqual([]);
    expect(inCooldown.count).toBe(0);

    // 定稿归档并入队投递，12 分钟后仍 awaiting_chat -> 触发 stuck_delivery 告警，且 missed_edition 已自动消警
    await stage(PM, "晚报补发内容");
    const tEnqueued = new Date("2026-12-14T21:23:00+08:00");
    await processPending({
      config,
      channel,
      client,
      precheck: true,
      skipGitSync: true,
      alertOptions: { ...alertBase, nowImpl: () => tEnqueued }
    });
    const tStuck = new Date("2026-12-14T21:40:00+08:00");
    const onStuck = await processPending({
      config,
      channel,
      client,
      precheck: true,
      skipGitSync: true,
      alertOptions: { ...alertBase, nowImpl: () => tStuck }
    });
    expect(onStuck.alerts.some((a) => a.kind === "stuck_delivery")).toBe(true);
    expect(onStuck.alerts.some((a) => a.kind === "missed_edition")).toBe(false);
    expect(onStuck.count).toBeGreaterThanOrEqual(1);
  });

  it("logs command failures, notifies immediately on check-primary failure, and drains pending alerts on recovery", async () => {
    const webhookCalls: number[] = [];
    const outOfBand = {
      webhookUrl: "https://hooks.example.invalid/alert",
      fetchImpl: async () => {
        webhookCalls.push(1);
        return Response.json({ ok: true });
      },
      enableDesktopNotify: false
    };

    // check-breaking 前两次瞬时失败不立刻弹窗，第 3 次连续失败才告警
    const f1 = await recordCommandFailure(config.client.dataDir, "check-breaking", new Error("fetch failed"), outOfBand);
    const f2 = await recordCommandFailure(config.client.dataDir, "check-breaking", new Error("fetch failed"), outOfBand);
    const f3 = await recordCommandFailure(config.client.dataDir, "check-breaking", new Error("fetch failed"), outOfBand);
    expect(f1.alerted).toBe(false);
    expect(f2.alerted).toBe(false);
    expect(f3.alerted).toBe(true);

    // check-primary 失败（会导致整期早晚报跳过）第 1 次就立即告警
    const p1 = await recordCommandFailure(
      config.client.dataDir,
      "check-primary",
      new Error("GET https://secret.example/api failed with token=abc123"),
      outOfBand
    );
    expect(p1.alerted).toBe(true);
    expect(webhookCalls).toHaveLength(2);

    const recentErrors = await readRecentErrors(config.client.dataDir, 10);
    expect(recentErrors.length).toBeGreaterThanOrEqual(4);
    expect(recentErrors[0]?.message).not.toContain("secret.example");
    expect(recentErrors[0]?.message).not.toContain("abc123");

    // 恢复后执行一次 processPending，积压的离线告警应随 work.alerts 投递给 Bot
    const recovered = await processPending({
      config,
      channel,
      client,
      precheck: true,
      skipGitSync: true,
      alertOptions: { disableOutOfBand: true }
    });
    expect(recovered.alerts.some((a) => a.id === "precheck_failed:check-primary")).toBe(true);
    expect(recovered.count).toBeGreaterThanOrEqual(1);
  });
});
