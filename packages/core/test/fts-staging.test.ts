import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  buildReportLinks,
  findDriftedSummaryUrls,
  formatChatSummaryWithLinks,
  normalizeNestedWikilinks,
  sha256Hex,
  StagingQueue,
  stringifyMarkdownNote,
  VaultFtsIndex
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("VaultFtsIndex (rebuildable local cache)", () => {
  it("indexes English and Chinese notes, supports kind/event filters, and rebuilds cleanly", async () => {
    const vaultRoot = await makeTempDir("newsroom-vault-");
    const dataDir = await makeTempDir("newsroom-data-");

    await fs.mkdir(path.join(vaultRoot, "01-每日资讯/2026/12"), { recursive: true });
    await fs.mkdir(path.join(vaultRoot, "04-事件追踪/软件开发"), { recursive: true });

    await fs.writeFile(
      path.join(vaultRoot, "01-每日资讯/2026/12/2026-12-13 日报.md"),
      stringifyMarkdownNote(
        { kind: "report", edition_id: "2026-12-13-AM", tags: ["资料/日报", "技术/NodeJS"] },
        "# 全球开发者日报 · 2026-12-13\n\nNovaKit 4.0 拟要求 Node.js 22，注意部署兼容性。\n"
      )
    );
    await fs.writeFile(
      path.join(vaultRoot, "04-事件追踪/软件开发/2026-12-13 NovaKit 4.0 运行环境调整.md"),
      stringifyMarkdownNote(
        { kind: "event", event_id: "ev-novakit-4-runtime", tags: ["资料/事件追踪"] },
        "# NovaKit 4.0 运行环境调整\n\n维护者已合并变更。\n"
      )
    );

    const dbPath = path.join(dataDir, "fts-cache.sqlite");
    const fts = new VaultFtsIndex(dbPath);
    const { indexedCount } = await fts.rebuildFromVault(vaultRoot);
    expect(indexedCount).toBe(2);

    // English FTS search
    const enHits = fts.search({ query: "NovaKit" });
    expect(enHits).toHaveLength(2);

    // Chinese substring fallback search
    const zhHits = fts.search({ query: "兼容性" });
    expect(zhHits).toHaveLength(1);
    expect(zhHits[0]?.kind).toBe("report");
    expect(zhHits[0]?.editionId).toBe("2026-12-13-AM");

    // Filter by event_id
    const evHits = fts.search({ kind: "event", eventId: "ev-novakit-4-runtime" });
    expect(evHits).toHaveLength(1);
    expect(evHits[0]?.title).toContain("NovaKit 4.0");
    fts.close();

    // Delete cache & rebuild to simulate cold migration
    await fs.rm(dbPath);
    const ftsRebuilt = new VaultFtsIndex(dbPath);
    const rebuilt = await ftsRebuilt.rebuildFromVault(vaultRoot);
    expect(rebuilt.indexedCount).toBe(2);
    expect(ftsRebuilt.search({ query: "维护者" })).toHaveLength(1);
    ftsRebuilt.close();
  });
});

describe("StagingQueue (protected handoff & idempotency)", () => {
  it("validates draft sha256 and deduplicates proposals by requestId", async () => {
    const dataDir = await makeTempDir("newsroom-staging-");
    const queue = new StagingQueue(dataDir);

    const md = "# 全球开发者日报 · 2026-12-13\n\n完整内容。";
    const staged = await queue.stageEditionDraft({
      editionId: "2026-12-13-AM",
      revision: 1,
      finalizedAt: "2026-12-13T08:58:00+08:00",
      preferenceRevision: "topics-1/preferences-1",
      markdown: md,
      contentSha256: sha256Hex(md),
      eventUpdates: [],
      completeMarker: true
    });
    expect(staged.draft.editionId).toBe("2026-12-13-AM");
    expect(await queue.getLatestStagedDraft("2026-12-13-AM")).not.toBeNull();

    await expect(
      queue.stageEditionDraft({
        editionId: "2026-12-13-AM",
        revision: 1,
        finalizedAt: "2026-12-13T08:58:00+08:00",
        preferenceRevision: "topics-1/preferences-1",
        markdown: md,
        contentSha256: "bad-hash",
        eventUpdates: [],
        completeMarker: true
      })
    ).rejects.toThrow(/SHA-256 mismatch/);

    const p1 = await queue.submitProposal({
      requestId: "req-100",
      action: "collect",
      target: "NovaKit",
      reason: "检查部署兼容性"
    });
    expect(p1.deduplicated).toBe(false);
    expect(p1.proposal.status).toBe("pending_verification");

    const p2 = await queue.submitProposal({
      requestId: "req-100",
      action: "collect",
      target: "NovaKit"
    });
    expect(p2.deduplicated).toBe(true);
    expect(p2.proposal.proposalId).toBe(p1.proposal.proposalId);
  });

  it("supports incremental section staging, ordering, event merging, and report link formatting", async () => {
    const dataDir = await makeTempDir("newsroom-sections-");
    const queue = new StagingQueue(dataDir);

    await queue.upsertDraftSection({
      editionId: "2026-12-15-AM",
      revision: 1,
      sectionKey: "open_source",
      order: 40,
      title: "开源项目深度精选",
      markdown: "## 开源项目深度精选\n\n项目详情 A。",
      eventUpdates: [
        {
          eventId: "ev-demo",
          title: "测试事件",
          primaryTopic: "软件开发",
          state: "已确认",
          summary: "第一版摘要",
          evidenceUrls: ["https://example.org/a"]
        }
      ]
    });
    const status = await queue.upsertDraftSection({
      editionId: "2026-12-15-AM",
      revision: 1,
      sectionKey: "header",
      order: 10,
      title: "导读",
      markdown: "# 全球开发者早报 · 12 月 15 日\n\n## 今日导读\n\n概览。"
    });
    expect(status.sectionCount).toBe(2);
    expect(status.sections.map((s) => s.sectionKey)).toEqual(["header", "open_source"]);

    const assembled = await queue.assembleInProgressDraft("2026-12-15-AM", 1, [
      {
        eventId: "ev-demo",
        title: "测试事件",
        primaryTopic: "软件开发",
        state: "跟进中",
        summary: "补充摘要",
        evidenceUrls: ["https://example.org/b"]
      }
    ]);
    expect(assembled.markdown).toBe(
      "# 全球开发者早报 · 12 月 15 日\n\n## 今日导读\n\n概览。\n\n## 开源项目深度精选\n\n项目详情 A。"
    );
    expect(assembled.eventUpdates).toHaveLength(1);
    expect(assembled.eventUpdates[0]?.state).toBe("跟进中");
    expect(assembled.eventUpdates[0]?.evidenceUrls).toEqual(["https://example.org/a", "https://example.org/b"]);

    await queue.clearInProgressDraft("2026-12-15-AM", 1);
    expect(await queue.getInProgressDraftStatus("2026-12-15-AM", 1)).toBeNull();

    const links = buildReportLinks("2026-12-15-AM", "/home/xyz/NewsroomArchive");
    expect(links.obsidianUri).toContain("obsidian://open?vault=NewsroomArchive&file=");
    expect(links.filePath).toBe("/home/xyz/NewsroomArchive/01-每日资讯/2026/12/2026-12-15 日报.md");
    const withLinks = formatChatSummaryWithLinks("# 全球开发者早报 · 12 月 15 日\n\n核心摘要。", "2026-12-15-AM", "/home/xyz/NewsroomArchive");
    expect(withLinks).toContain("**阅读完整报告**");
    expect(withLinks).toContain(links.obsidianUri!);
    expect(withLinks).toContain(links.filePath!);
    // Idempotent if called again
    expect(formatChatSummaryWithLinks(withLinks, "2026-12-15-AM", "/home/xyz/NewsroomArchive")).toBe(withLinks);

    // Nested Obsidian wikilink normalization
    expect(
      normalizeNestedWikilinks(
        "参考 [原始简报]([[02-原始简报/2026/12/2026-12-15 0803 iDaily 人工智能|iDaily 人工智能原始简报]]) 与 [正常链接](https://example.org)。"
      )
    ).toBe(
      "参考 [[02-原始简报/2026/12/2026-12-15 0803 iDaily 人工智能|原始简报]] 与 [正常链接](https://example.org)。"
    );

    // URL drift detection (adjacent character transposition like Yz vs zY)
    const drifted = findDriftedSummaryUrls(
      "- [Apple 智能](https://tech.ifeng.com/c/8pBQYzOrcu1) 与 [Skydive](https://openai.com/index/meet-skydive/)",
      "正文：[凤凰科技](https://tech.ifeng.com/c/8pBQzYOrcu1) 与 [Skydive](https://openai.com/index/meet-skydive/)"
    );
    expect(drifted).toEqual([
      {
        summaryUrl: "https://tech.ifeng.com/c/8pBQYzOrcu1",
        bodyUrl: "https://tech.ifeng.com/c/8pBQzYOrcu1",
        distance: 1
      }
    ]);
  });

  it("handles parallel upsertDraftSection calls without lost updates and prunes stale drafts", async () => {
    const dataDir = await makeTempDir("newsroom-parallel-sections-");
    const queue = new StagingQueue(dataDir);

    const keys = [
      { key: "header", order: 10, md: "# 全球开发者晚报 · 12 月 17 日" },
      { key: "followups", order: 20, md: "## 早间事件进展\n\n进展正文。" },
      { key: "cn_dev_ai", order: 30, md: "## 开发与 AI\n\n工程正文。" },
      { key: "cn_open_source", order: 40, md: "## 国内开源\n\n项目正文。" },
      { key: "cn_forums", order: 50, md: "## 国内论坛\n\n社区正文。" },
      { key: "closing", order: 100, md: "## 明日关注\n\n收尾正文。" }
    ];

    await Promise.all(
      keys.map((item) =>
        queue.upsertDraftSection({
          editionId: "2026-12-17-PM",
          revision: 1,
          sectionKey: item.key,
          order: item.order,
          markdown: item.md
        })
      )
    );

    const status = await queue.getInProgressDraftStatus("2026-12-17-PM", 1);
    expect(status?.sectionCount).toBe(6);
    expect(status?.sections.map((s) => s.sectionKey)).toEqual([
      "header",
      "followups",
      "cn_dev_ai",
      "cn_open_source",
      "cn_forums",
      "closing"
    ]);

    // 写入一个陈旧遗留单文件草稿并把 mtime 拨回 72 小时前
    const staleFile = path.join(dataDir, "staging", "in-progress", "2026-12-14-AM-r2.json");
    await fs.writeFile(staleFile, JSON.stringify({ editionId: "2026-12-14-AM", revision: 2, sections: {} }));
    const oldTime = new Date(Date.now() - 72 * 3600_000);
    await fs.utimes(staleFile, oldTime, oldTime);

    const pruned = await queue.pruneStaleInProgressDrafts(48 * 3600_000);
    expect(pruned).toContain("2026-12-14-AM-r2.json");
    expect(await queue.getInProgressDraftStatus("2026-12-17-PM", 1)).not.toBeNull();
  });
});
