import { describe, expect, it } from "vitest";
import {
  compareRankingSnapshots,
  detectNoteKind,
  formatDateInTimeZone,
  formatEditionId,
  normalizeEventBlockAnchors,
  normalizeExternalUrl,
  normalizeNfc,
  parseEditionId,
  parseMarkdownNote,
  resolveSafeVaultPath,
  sanitizeFilenameSegment,
  sha256Hex,
  stringifyMarkdownNote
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
