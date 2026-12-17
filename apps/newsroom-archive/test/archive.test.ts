import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { RankingBoardSnapshot } from "@orca-newsroom/contracts";
import { parseMarkdownNote, sha256Hex, StagingQueue } from "@orca-newsroom/core";
import {
  buildOrcaBootstrapPlan,
  expandHomeDir,
  initWorkspace,
  loadNewsroomConfig,
  saveNewsroomConfig,
  syncWorkspace,
  VaultArchiver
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

describe("newsroom-archive config, vault archiver, sync & Orca bootstrap", () => {
  it("parses newsroom.example.toml and expands tilde paths", async () => {
    const examplePath = path.resolve(process.cwd(), "config/newsroom.example.toml");
    const parsed = await loadNewsroomConfig(examplePath);
    expect(parsed.general.timezone).toBe("Asia/Shanghai");
    expect(parsed.vault.unicodeNormalization).toBe("NFC");
    expect(parsed.channel.adapter).toBe("orca-chat");
    expect(expandHomeDir("~/Documents/Vault")).not.toContain("~");
  });

  it("initializes vault without overwriting manual edits and archives briefs, rankings, and drafts", async () => {
    const vaultRoot = await makeTempDir("newsroom-vault-");
    const presetDir = path.resolve(process.cwd(), "presets/zh-dev");
    const archiver = new VaultArchiver(vaultRoot);

    const init1 = await archiver.initializeVault(presetDir);
    expect(init1.createdDirs).toBeGreaterThan(10);
    expect(init1.copiedFiles).toContain("00-首页/阅读偏好.md");

    // User manually edits preferences -> second init MUST preserve it
    const prefPath = path.join(vaultRoot, "00-首页/阅读偏好.md");
    await fs.appendFile(prefPath, "\n- 我的手写备注：重点关注 Rust 异步运行时\n");
    await archiver.initializeVault(presetDir);
    const prefAfter = await fs.readFile(prefPath, "utf8");
    expect(prefAfter).toContain("重点关注 Rust 异步运行时");

    // Archive brief + revision
    const b1 = await archiver.archiveBrief({
      source: "iDaily",
      channel: "开发",
      issueId: "idaily-dev-20261213-0800",
      revision: 1,
      title: "今日简报 · 开发",
      publishedAt: "2026-12-13T08:00:00+08:00",
      receivedAt: "2026-12-13T08:00:03+08:00",
      contentHash: sha256Hex("v1"),
      rawMarkdown: "# 今日简报 · 开发\n\nNovaKit 提案。",
      tags: ["资料/原始简报", "来源/iDaily"]
    });
    const b2 = await archiver.archiveBrief({
      source: "iDaily",
      channel: "开发",
      issueId: "idaily-dev-20261213-0800",
      revision: 2,
      title: "今日简报 · 开发",
      publishedAt: "2026-12-13T08:00:00+08:00",
      receivedAt: "2026-12-13T08:05:00+08:00",
      contentHash: sha256Hex("v2"),
      rawMarkdown: "# 今日简报 · 开发\n\nNovaKit 提案（修订）。",
      tags: ["资料/原始简报", "来源/iDaily"]
    });
    expect(b1.relativePath).not.toBe(b2.relativePath);
    expect(b2.relativePath).toContain("(修订2)");

    // Same-minute briefs sharing source/channel with different issueIds must never overwrite each other
    const sameMinA = await archiver.archiveBrief({
      source: "iDaily",
      channel: "人工智能",
      issueId: "idaily-same-min-a",
      revision: 1,
      title: "开发",
      publishedAt: null,
      receivedAt: "2026-12-14T10:09:18.090Z",
      contentHash: sha256Hex("dev"),
      rawMarkdown: "# 开发\n\n开发条。",
      tags: ["资料/原始简报", "来源/iDaily"]
    });
    const sameMinB = await archiver.archiveBrief({
      source: "iDaily",
      channel: "人工智能",
      issueId: "idaily-same-min-b",
      revision: 1,
      title: "政务",
      publishedAt: null,
      receivedAt: "2026-12-14T10:09:42.258Z",
      contentHash: sha256Hex("gov"),
      rawMarkdown: "# 政务\n\n政务条。",
      tags: ["资料/原始简报", "来源/iDaily"]
    });
    const sameMinReplay = await archiver.archiveBrief({
      source: "iDaily",
      channel: "人工智能",
      issueId: "idaily-same-min-a",
      revision: 1,
      title: "开发",
      publishedAt: null,
      receivedAt: "2026-12-14T10:09:18.090Z",
      contentHash: sha256Hex("dev"),
      rawMarkdown: "# 开发\n\n开发条。",
      tags: ["资料/原始简报", "来源/iDaily"]
    });
    expect(sameMinA.relativePath).toContain("1809");
    expect(sameMinB.relativePath).not.toBe(sameMinA.relativePath);
    expect(sameMinReplay.relativePath).toBe(sameMinA.relativePath);
    expect(await fs.readFile(path.join(vaultRoot, sameMinA.relativePath), "utf8")).toContain("开发条");
    expect(await fs.readFile(path.join(vaultRoot, sameMinB.relativePath), "utf8")).toContain("政务条");

    // Archive morning + evening rankings with comparable diff table
    const amSnap: RankingBoardSnapshot = {
      snapshotId: "ranking-2026-12-13-am",
      editionId: "2026-12-13-AM",
      boardId: "github-trending-today",
      boardName: "GitHub Trending",
      platform: "github",
      boardKind: "trending",
      period: "daily",
      adapter: "newsnow",
      capturedAt: "2026-12-13T08:45:00+08:00",
      upstreamLimit: 30,
      isCached: false,
      status: "ok",
      items: [
        { rank: 1, itemId: "demo/AlphaDB", title: "AlphaDB", url: "https://example.org/a", metricValue: 1850 },
        { rank: 3, itemId: "demo/NovaKit", title: "NovaKit", url: "https://example.org/n", metricValue: 980 }
      ]
    };
    const pmSnap: RankingBoardSnapshot = {
      ...amSnap,
      snapshotId: "ranking-2026-12-13-pm",
      editionId: "2026-12-13-PM",
      capturedAt: "2026-12-13T20:45:00+08:00",
      items: [
        { rank: 1, itemId: "demo/NovaKit", title: "NovaKit", url: "https://example.org/n", metricValue: 2850 }
      ]
    };
    await archiver.archiveRankingEdition("2026-12-13-AM", [amSnap]);
    const pmRank = await archiver.archiveRankingEdition("2026-12-13-PM", [pmSnap], [amSnap]);
    const pmRankContent = await fs.readFile(path.join(vaultRoot, pmRank.relativePath), "utf8");
    expect(pmRankContent).toContain("↑2");
    expect(pmRankContent).toContain("对照 [[2026-12-13 早间榜单|当日早间快照]]");

    // Archive complete report draft
    const reportMd = "# 全球开发者日报 · 2026-12-13\n\n重要进展正文。 ^ev-novakit-4-runtime";
    const rep = await archiver.archiveEditionDraft({
      editionId: "2026-12-13-AM",
      revision: 1,
      finalizedAt: "2026-12-13T08:58:00+08:00",
      preferenceRevision: "topics-1/preferences-1",
      markdown: reportMd,
      contentSha256: sha256Hex(reportMd),
      eventUpdates: [],
      completeMarker: true
    });
    const parsedReport = parseMarkdownNote(await fs.readFile(path.join(vaultRoot, rep.relativePath), "utf8"));
    expect(parsedReport.frontmatter["edition_id"]).toBe("2026-12-13-AM");
    expect(parsedReport.body).toContain("^ev-novakit-4-runtime");
  });

  it("initializes workspace, syncs staged drafts into vault + FTS, and builds Orca bootstrap plan", async () => {
    const tmpRoot = await makeTempDir("newsroom-ws-");
    const configPath = path.join(tmpRoot, "newsroom.toml");
    const vaultPath = path.join(tmpRoot, "vault");
    const isolated = await loadNewsroomConfig(path.resolve("config/newsroom.example.toml"));
    isolated.client.dataDir = path.join(tmpRoot, "data");
    await saveNewsroomConfig(configPath, isolated);

    const initRes = await initWorkspace({
      configPath,
      exampleConfigPath: path.resolve(process.cwd(), "config/newsroom.example.toml"),
      presetDir: path.resolve(process.cwd(), "presets/zh-dev"),
      vaultPath
    });
    expect(initRes.indexedCount).toBeGreaterThanOrEqual(5);

    const cfg = await loadNewsroomConfig(configPath);
    expect(cfg.client.dataDir).toBe(isolated.client.dataDir);

    const staging = new StagingQueue(cfg.client.dataDir);
    const md = "# 全球开发者日报 · 2026-12-13\n\n通过受控 Staging 归档。";
    await staging.stageEditionDraft({
      editionId: "2026-12-13-AM",
      revision: 1,
      finalizedAt: "2026-12-13T08:58:00+08:00",
      preferenceRevision: "topics-1/preferences-1",
      markdown: md,
      contentSha256: sha256Hex(md),
      eventUpdates: [],
      completeMarker: true
    });

    const summary = await syncWorkspace({
      config: cfg,
      skipRemote: true,
      skipGitSync: true
    });
    expect(summary.archivedDrafts).toBe(1);
    expect(summary.indexedNotes).toBeGreaterThanOrEqual(6);

    const note = path.join(vaultPath, "01-每日资讯/2026/12/2026-12-13 日报.md");
    await fs.appendFile(note, "\n手写批注\n");
    const local = { config: cfg, skipRemote: true, skipGitSync: true };
    const unrelated = await syncWorkspace({ ...local, editionId: "2026-12-13-PM" });
    expect(unrelated.archivedDrafts).toBe(0);
    expect((await syncWorkspace(local)).archivedDrafts).toBe(0);
    expect(await fs.readFile(note, "utf8")).toContain("手写批注");

    const plan = buildOrcaBootstrapPlan(cfg, {
      mcpCommand: "node /abs/newsroom-mcp.js", configPath: "/tmp/with spaces/newsroom.toml"
    });
    expect(plan).toHaveLength(4);
    expect(plan[0]?.args).toContain("tools");
    expect(plan[1]?.args).toContain("--runs-in");
    expect(plan[1]?.args).toContain("new");
    expect(plan[1]?.args).toContain("--results-to");
    expect(plan[1]?.args).toContain("chat");
    expect(plan[3]?.args).toContain("--precheck");
    expect(plan[0]?.args).toContain("node /abs/newsroom-mcp.js --config '/tmp/with spaces/newsroom.toml'");
    expect(plan[3]?.args).toContain("newsroom check-breaking --process --config '/tmp/with spaces/newsroom.toml'");
  });
});
