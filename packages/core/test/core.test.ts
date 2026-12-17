import { describe, expect, it } from "vitest";
import {
  checkCommunitySectionLinks,
  compareRankingSnapshots,
  detectNoteKind,
  extractNormalizedExternalUrls,
  formatDateInTimeZone,
  formatEditionId,
  isEmptyPlaceholderSection,
  normalizeEventBlockAnchors,
  normalizeExternalUrl,
  normalizeNfc,
  normalizeRepoUrlKey,
  parseBriefBullets,
  parseEditionId,
  parseMarkdownNote,
  resolveSafeVaultPath,
  sanitizeFilenameSegment,
  sha256Hex,
  stringifyMarkdownNote,
  triageBriefs
} from "../src/index.js";
import type { RankingBoardSnapshot } from "@orca-newsroom/contracts";

describe("paths (NFC & vault boundary)", () => {
  it("normalizes macOS NFD strings to Linux NFC", () => {
    const nfd = "e\u0301";
    const nfc = "\u00e9";
    expect(normalizeNfc(nfd)).toBe(nfc);
    expect(sanitizeFilenameSegment(`NovaKit: ${nfd} / v4?`)).toBe(`NovaKit ${nfc} v4`);
  });

  it("rejects path traversal outside vault root", () => {
    expect(() => resolveSafeVaultPath("/tmp/newsroom-vault", "../secret.md")).toThrow(
      /outside dedicated vault root/
    );
    expect(resolveSafeVaultPath("/tmp/newsroom-vault", "01-每日资讯", "2026-12-13 日报.md")).toBe(
      "/tmp/newsroom-vault/01-每日资讯/2026-12-13 日报.md"
    );
  });
});

describe("frontmatter", () => {
  it("roundtrips YAML frontmatter and detects note kind", () => {
    const raw = stringifyMarkdownNote(
      {
        kind: "report",
        edition_id: "2026-12-13-AM",
        tags: ["资料/日报"]
      },
      "# 全球开发者日报 · 2026-12-13\n"
    );
    const parsed = parseMarkdownNote(raw);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(detectNoteKind(parsed.frontmatter)).toBe("report");
    expect(parsed.frontmatter["edition_id"]).toBe("2026-12-13-AM");
    expect(parsed.body).toContain("# 全球开发者日报");
  });
});

describe("edition helpers", () => {
  it("formats, parses edition ids and computes stable sha256", () => {
    const id = formatEditionId("2026-12-13", "AM");
    expect(id).toBe("2026-12-13-AM");
    expect(parseEditionId(id)).toMatchObject({
      year: "2026",
      month: "12",
      day: "13",
      period: "AM",
      edition: "morning"
    });
    expect(sha256Hex("hello")).toHaveLength(64);
    expect(formatDateInTimeZone(new Date("2026-12-13T16:30:00.000Z"), "Asia/Shanghai")).toBe(
      "2026-12-14"
    );
  });
});

describe("url normalization", () => {
  it("strips tracking params, normalizes host, and blocks unsafe schemes", () => {
    expect(
      normalizeExternalUrl(
        "HTTPS://Example.ORG:443/posts/1/?utm_source=x&b=2&a=1&spm=123"
      )
    ).toBe("https://example.org/posts/1?a=1&b=2");
    expect(() => normalizeExternalUrl("javascript:alert(1)")).toThrow(/Unsupported URL protocol/);
  });
});

describe("ranking comparison", () => {
  const baseSnapshot = (overrides: Partial<RankingBoardSnapshot>): RankingBoardSnapshot => ({
    snapshotId: "snap-1",
    editionId: "2026-12-13-AM",
    boardId: "github-trending-today",
    boardName: "GitHub Trending",
    platform: "github",
    boardKind: "trending",
    period: "daily",
    adapter: "newsnow",
    capturedAt: "2026-12-13T08:45:00+08:00",
    status: "ok",
    items: [],
    ...overrides
  });

  it("computes rank & metric deltas for matching boards", () => {
    const am = baseSnapshot({
      items: [
        { rank: 1, itemId: "demo/AlphaDB", title: "AlphaDB", url: "https://example.org/a", metricValue: 1850 },
        { rank: 3, itemId: "demo/NovaKit", title: "NovaKit", url: "https://example.org/n", metricValue: 980 }
      ]
    });
    const pm = baseSnapshot({
      snapshotId: "snap-2",
      editionId: "2026-12-13-PM",
      capturedAt: "2026-12-13T20:45:00+08:00",
      items: [
        { rank: 1, itemId: "demo/NovaKit", title: "NovaKit", url: "https://example.org/n", metricValue: 2850 },
        { rank: 2, itemId: "demo/PineCoder", title: "PineCoder", url: "https://example.org/p", metricValue: 2150 }
      ]
    });

    const res = compareRankingSnapshots(am, pm);
    expect(res.comparable).toBe(true);
    const novakit = res.diffs.find((d) => d.itemId === "demo/NovaKit");
    expect(novakit).toMatchObject({
      previousRank: 3,
      currentRank: 1,
      rankDelta: 2,
      metricDelta: 1870,
      changeKind: "moved_up"
    });
    expect(res.diffs.find((d) => d.itemId === "demo/PineCoder")?.changeKind).toBe("new");
    expect(res.diffs.find((d) => d.itemId === "demo/AlphaDB")?.changeKind).toBe("dropped");
  });

  it("marks failed or mismatched boards as not comparable", () => {
    const am = baseSnapshot({ status: "failed", errorReason: "timeout" });
    const pm = baseSnapshot({ editionId: "2026-12-13-PM" });
    const res = compareRankingSnapshots(am, pm);
    expect(res.comparable).toBe(false);
    expect(res.reason).toContain("Snapshot unavailable");
  });

  it.each(["latest", "list"])("does not compare the position of entries in %s feeds as ranks", (boardKind) => {
    const am = baseSnapshot({ boardId: "v2ex-share", platform: "v2ex", boardKind });
    const pm = { ...am, editionId: "2026-12-13-PM" } as const;
    expect(compareRankingSnapshots(am, pm)).toMatchObject({ comparable: false, diffs: [] });
  });
});

describe("normalizeEventBlockAnchors", () => {
  it("adds missing ev- prefix and lowercases standalone block anchors without touching wikilinks", () => {
    const input = [
      "G20 闭幕。[报道](https://example.org/g20) ^g20-miami-summit-2026",
      "参考 [[2026-12-15 日报#^g20-miami-summit-2026|旧链]]",
      "已有标准锚点 ^EV-nemesiis-cve-2026-142748"
    ].join("\n");
    const out = normalizeEventBlockAnchors(input, [
      "ev-g20-miami-summit-2026",
      "nemesiis-cve-2026-142748"
    ]);
    expect(out).toContain("[报道](https://example.org/g20) ^ev-g20-miami-summit-2026");
    expect(out).toContain("[[2026-12-15 日报#^g20-miami-summit-2026|旧链]]");
    expect(out).toContain("已有标准锚点 ^ev-nemesiis-cve-2026-142748");
  });
});

describe("brief triage & section validation helpers", () => {
  it("triages iDaily briefs against previous report, main pool, and cross-channel duplicates while surfacing promotion candidates", () => {
    const devRaw = [
      "# 开发",
      "",
      "- **AWS 宣布 Aurora PostgreSQL 与 S3 表的集成**：亚马逊云服务发布新功能，打通事务数据库与数据湖表格式。",
      "- **Google 发布 Lyria 4 音乐生成模型**：提供更强的音乐结构与分段控制能力。"
    ].join("\n");
    const techRaw = [
      "# 科技",
      "",
      "- **Meta 遭法国重罚 2.75 亿欧元**：欧洲反垄断机构剑指广告与 AI 业务。",
      "- **AWS 宣布 Aurora PostgreSQL 与 S3 表的集成**：重复出现在科技频道。"
    ].join("\n");
    const govRaw = [
      "# 政务",
      "",
      "- **国务院公布《生产安全事故隐患排查治理条例》**：自 2027 年 1 月 1 日起施行。"
    ].join("\n");

    expect(parseBriefBullets(devRaw)).toHaveLength(2);
    const triaged = triageBriefs({
      briefs: [
        { source: "iDaily", channel: "开发", issueId: "id-dev", revision: 1, title: "开发", receivedAt: "2026-12-16T00:03:00Z", rawMarkdown: devRaw },
        { source: "iDaily", channel: "科技", issueId: "id-tech", revision: 1, title: "科技", receivedAt: "2026-12-16T00:03:00Z", rawMarkdown: techRaw },
        { source: "iDaily", channel: "政务", issueId: "id-gov", revision: 1, title: "政务", receivedAt: "2026-12-16T00:04:00Z", rawMarkdown: govRaw }
      ],
      mainPoolHeadlines: ["Google DeepMind 推出 Lyria 4 音乐生成模型"],
      previousReportMarkdown: "## 国内政策法规\n\n国务院公布《生产安全事故隐患排查治理条例》，2027 年起施行。",
      vaultLinkByIssueId: new Map([["id-dev", "02-原始简报/2026/12/2026-12-16 0803 iDaily 开发"]])
    });

    expect(triaged.stats).toMatchObject({
      totalBriefs: 3,
      totalItems: 5,
      keptItems: 2,
      skippedPreviousEdition: 1,
      skippedMainPool: 1,
      skippedCrossChannel: 1
    });
    expect(triaged.promotionCandidates.map((c) => c.headline)).toEqual(
      expect.arrayContaining(["AWS 宣布 Aurora PostgreSQL 与 S3 表的集成", "Meta 遭法国重罚 2.75 亿欧元"])
    );
    expect(triaged.channels.find((c) => c.channel === "开发")?.vaultLink).toBe(
      "02-原始简报/2026/12/2026-12-16 0803 iDaily 开发"
    );
  });

  it("promotes pure-Chinese national politics and macro policy bullets from 政务 and 综合 without dropping tech items", () => {
    const triaged = triageBriefs({
      briefs: [
        {
          source: "iDaily",
          channel: "政务",
          issueId: "idaily:政务:2026-12-17",
          revision: 1,
          title: "iDaily 政务",
          receivedAt: "2026-12-17T00:03:00Z",
          rawMarkdown: [
            "- **中央经济工作会议定调明年财政货币与就业优先政策**：明确保持必要财政赤字与支出强度，同步推动民营经济稳预期。",
            "- **某地举办民俗文化节活动**：当地周末举办传统文化市集活动。"
          ].join("\n")
        },
        {
          source: "iDaily",
          channel: "综合",
          issueId: "idaily:综合:2026-12-17",
          revision: 1,
          title: "iDaily 综合",
          receivedAt: "2026-12-17T00:03:00Z",
          rawMarkdown: [
            "- **国务院常务会议部署扩内需与服务消费支持措施**：明确多部门协同推进稳就业与重点领域消费政策落地。",
            "- **周末全国多地晴好天气适合出行**：气象部门提醒注意昼夜温差。"
          ].join("\n")
        },
        {
          source: "iDaily",
          channel: "开发",
          issueId: "idaily:开发:2026-12-17",
          revision: 1,
          title: "iDaily 开发",
          receivedAt: "2026-12-17T00:03:00Z",
          rawMarkdown: "- **Node.js 24.22 发布修复 HTTP/2 漏洞 CVE-2026-9999**：建议生产环境尽快升级。"
        }
      ]
    });

    const headlines = triaged.promotionCandidates.map((c) => c.headline);
    expect(headlines).toEqual(
      expect.arrayContaining([
        "中央经济工作会议定调明年财政货币与就业优先政策",
        "国务院常务会议部署扩内需与服务消费支持措施",
        "Node.js 24.22 发布修复 HTTP/2 漏洞 CVE-2026-9999"
      ])
    );
    expect(headlines).not.toContain("某地举办民俗文化节活动");
    expect(headlines).not.toContain("周末全国多地晴好天气适合出行");
  });

  it("normalizes repo keys, enforces community thread links, and catches empty placeholder sections", () => {
    expect(normalizeRepoUrlKey("https://github.com/t8y2/motty/releases/tag/v1.0")).toBe(
      "https://github.com/t8y2/motty"
    );
    expect(normalizeRepoUrlKey("https://github.com/trending")).toBeNull();
    expect(
      extractNormalizedExternalUrls("[帖](https://www.v2ex.com/t/1264792#reply0)").map((u) => u.normalizedUrl)
    ).toEqual(["https://www.v2ex.com/t/1264792"]);

    expect(checkCommunitySectionLinks("overseas_community", "## 海外社区\n\n- [Oxide](https://rfd.shared.oxide.computer/rfd/0801)").ok).toBe(false);
    expect(checkCommunitySectionLinks("overseas_community", "## 海外社区\n\n- [HN 热议](https://news.ycombinator.com/item?id=50895017)").ok).toBe(true);
    expect(checkCommunitySectionLinks("cn_forums", "## 国内论坛\n\n- 大家今天聊了很多 AI 质量问题。").ok).toBe(false);
    expect(checkCommunitySectionLinks("cn_forums", "## 国内论坛\n\n- [V2EX 讨论](https://www.v2ex.com/t/1264729)").ok).toBe(true);

    expect(
      isEmptyPlaceholderSection(
        "follow_builders",
        "## 一线 Builder 动态与播客精选\n\n本期未取得可核验的一线 Builder 新增内容，本节不以旧帖或往期节目补空。"
      )
    ).toBe(true);
    expect(
      isEmptyPlaceholderSection(
        "follow_builders",
        "## 一线 Builder 动态与播客精选\n\nSwyx 分享 Harbor 评测观察。[原帖](https://x.com/swyx/status/1)"
      )
    ).toBe(false);
  });
});
