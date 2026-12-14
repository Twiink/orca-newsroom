import { describe, expect, it } from "vitest";
import type { ArticleCandidate } from "@orca-newsroom/contracts";
import { evaluateBreakingCandidate, segmentMarkdownForChannel, sha256Hex } from "../src/index.js";

function makeArticle(overrides: Partial<ArticleCandidate>): ArticleCandidate {
  return {
    id: "a1",
    sourceId: "miniflux:1",
    sourceAdapter: "miniflux",
    title: "Normal release",
    canonicalUrl: "https://example.org/post",
    ingestedAt: "2026-12-13T14:00:00+08:00",
    contentHash: sha256Hex("body"),
    readability: "full_text",
    ...overrides
  };
}

describe("Breaking news whitelist hard rules", () => {
  it("qualifies official status outage and critical CVE from whitelisted hosts", () => {
    const outage = evaluateBreakingCandidate(
      makeArticle({
        title: "Major Outage affecting GitHub Actions and API",
        canonicalUrl: "https://www.githubstatus.com/incidents/abc123"
      })
    );
    expect(outage.qualified).toBe(true);

    const cve = evaluateBreakingCandidate(
      makeArticle({
        title: "Critical vulnerability CVE-2026-99999 requires immediate action",
        canonicalUrl: "https://www.cisa.gov/known-exploited-vulnerabilities"
      })
    );
    expect(cve.qualified).toBe(true);
  });

  it("rejects non-whitelist rumors, scheduled maintenance, and entertainment noise", () => {
    const rumor = evaluateBreakingCandidate(
      makeArticle({
        title: "Major outage rumored on random blog",
        canonicalUrl: "https://random-blog.example.com/post"
      })
    );
    expect(rumor.qualified).toBe(false);
    expect(rumor.reason).toBe("source_not_in_whitelist");

    const maintenance = evaluateBreakingCandidate(
      makeArticle({
        title: "Scheduled maintenance causing brief service disruption",
        canonicalUrl: "https://www.githubstatus.com/incidents/maint-1"
      })
    );
    expect(maintenance.qualified).toBe(false);
    expect(maintenance.reason).toBe("matched_excluded_noise");
  });
});

describe("Markdown channel segmentation", () => {
  it("enforces the channel limit even for a single unbroken line of emoji and links", () => {
    const line = "📝".repeat(500) + "[原文](https://example.org/a(b))" + "测试".repeat(500);
    const segments = segmentMarkdownForChannel(line, { titlePrefix: "日报", maxCodeUnits: 120 });
    for (const part of segments) {
      expect(part.markdown.length).toBeLessThanOrEqual(120);
      expect(part.markdown).not.toMatch(/[\ud800-\udfff]/u);
    }
    expect(segments.map((s) => s.markdown.slice(s.title.length + 6)).join("")).toBe(line);
    expect(segments.some((s) => s.markdown.includes("[原文](https://example.org/a(b))"))).toBe(true);
  });
  it("splits long markdown cleanly without breaking markdown links", () => {
    const link = "[Official Release Notes](https://example.org/very/long/release/path/2026-12-13)";
    const para = `核心进展说明与详细影响分析，附直达原文：${link}。`.repeat(6);
    const fullDoc = [para, para, para].join("\n\n");

    const segments = segmentMarkdownForChannel(fullDoc, {
      titlePrefix: "知讯早报 · 2026-12-13",
      maxCodeUnits: 600
    });

    expect(segments.length).toBeGreaterThan(1);
    for (const seg of segments) {
      expect(seg.markdown.length).toBeLessThanOrEqual(600);
      expect(seg.title).toContain(`（${seg.index}/${seg.total}）`);
      // Ensure no broken markdown link syntax
      const openBrackets = (seg.markdown.match(/\[Official Release Notes\]/g) ?? []).length;
      const fullLinks = (seg.markdown.match(/\[Official Release Notes\]\(https:\/\/example\.org\/very\/long\/release\/path\/2026-12-13\)/g) ?? []).length;
      expect(openBrackets).toBe(fullLinks);
    }
  });
});
