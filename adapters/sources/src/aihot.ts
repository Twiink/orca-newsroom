import type {
  ArticleCandidate,
  BriefDocument,
  SourceAdapter,
  SourceDescriptor
} from "@orca-newsroom/contracts";
import { normalizeExternalUrl, sha256Hex } from "@orca-newsroom/core";
import type { FetchLike } from "./miniflux.js";

export interface AihotAdapterOptions {
  allFeedUrl?: string;
  dailyFeedUrl?: string;
  /**
   * AIHOT 同出口 IP 限制每小时 150 次；默认保守预留给 Server 端 120 次/小时，余量留给 Miniflux 与主动查询。
   */
  maxRequestsPerHour?: number;
  fetchImpl?: FetchLike;
  nowImpl?: () => number;
}

interface ParsedRssItem {
  title: string;
  link: string;
  guid: string;
  pubDate: string | null;
  description: string;
}

function decodeXmlEntities(input: string): string {
  return input
    .replace(/^<!\[CDATA\[([\s\S]*?)\]\]>$/, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .trim();
}

function extractTag(block: string, tag: string): string {
  const match = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i"));
  return match?.[1] ? decodeXmlEntities(match[1]) : "";
}

export function parseSimpleRssItems(xml: string): ParsedRssItem[] {
  const items: ParsedRssItem[] = [];
  const itemMatches = xml.match(/<item\b[^>]*>[\s\S]*?<\/item>/gi) ?? [];

  for (const block of itemMatches) {
    const title = extractTag(block, "title");
    const link = extractTag(block, "link");
    const guid = extractTag(block, "guid") || link;
    const pubDateRaw = extractTag(block, "pubDate");
    const description = extractTag(block, "description");

    let pubDate: string | null = null;
    if (pubDateRaw) {
      const parsed = new Date(/^\d{13}$/.test(pubDateRaw) ? Number(pubDateRaw) : pubDateRaw);
      if (!Number.isNaN(parsed.getTime())) {
        pubDate = parsed.toISOString();
      }
    }

    if (title || link) {
      items.push({ title, link, guid, pubDate, description });
    }
  }
  return items;
}

export class AihotSourceAdapter implements SourceAdapter {
  readonly id = "aihot";
  readonly kind = "brief" as const;
  private readonly allFeedUrl: string;
  private readonly dailyFeedUrl: string;
  private readonly maxRequestsPerHour: number;
  private readonly fetchImpl: FetchLike;
  private readonly nowImpl: () => number;
  private readonly requestTimestamps: number[] = [];

  constructor(options: AihotAdapterOptions = {}) {
    this.allFeedUrl = options.allFeedUrl ?? "https://aihot.news/feed/all.xml";
    this.dailyFeedUrl = options.dailyFeedUrl ?? "https://aihot.news/feed/daily.xml";
    this.maxRequestsPerHour = options.maxRequestsPerHour ?? 120;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.nowImpl = options.nowImpl ?? (() => Date.now());
  }

  private assertHourlyRateBudget(): void {
    const now = this.nowImpl();
    const oneHourAgo = now - 3600_000;
    while (this.requestTimestamps.length > 0 && this.requestTimestamps[0]! < oneHourAgo) {
      this.requestTimestamps.shift();
    }
    if (this.requestTimestamps.length >= this.maxRequestsPerHour) {
      throw new Error(
        `AIHOT hourly rate budget reached (${this.maxRequestsPerHour}/hour); pausing to respect upstream IP limit`
      );
    }
    this.requestTimestamps.push(now);
  }

  private async fetchCompressedXml(url: string): Promise<string> {
    this.assertHourlyRateBudget();
    const res = await this.fetchImpl(url, {
      headers: {
        "Accept-Encoding": "gzip, br",
        Accept: "application/rss+xml, application/xml, text/xml"
      }
    });
    if (!res.ok) {
      throw new Error(`AIHOT feed ${url} returned HTTP ${res.status}`);
    }
    return await res.text();
  }

  async describe(): Promise<SourceDescriptor[]> {
    return [
      {
        id: "aihot:all",
        name: "AIHOT 全部动态",
        adapter: this.id,
        kind: "rss",
        region: "global",
        language: "zh",
        enabled: true
      },
      {
        id: "aihot:daily",
        name: "AIHOT 日报",
        adapter: this.id,
        kind: "brief",
        region: "global",
        language: "zh",
        enabled: true
      }
    ];
  }

  async fetchArticles(): Promise<{ items: ArticleCandidate[] }> {
    const xml = await this.fetchCompressedXml(this.allFeedUrl);
    const parsed = parseSimpleRssItems(xml);
    const ingestedAt = new Date(this.nowImpl()).toISOString();

    const items: ArticleCandidate[] = [];
    for (const item of parsed) {
      if (!item.link) continue;
      let canonicalUrl: string;
      try {
        canonicalUrl = normalizeExternalUrl(item.link);
      } catch {
        continue;
      }
      const plainSummary = item.description.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
      items.push({
        id: sha256Hex(item.guid || canonicalUrl).slice(0, 16),
        sourceId: "aihot:all",
        sourceAdapter: this.id,
        title: item.title,
        canonicalUrl,
        publishedAt: item.pubDate,
        ingestedAt,
        contentHash: sha256Hex(`${item.title}\n${canonicalUrl}\n${item.description}`),
        readability: plainSummary.length > 300 ? "full_text" : plainSummary.length > 0 ? "summary_only" : "title_only",
        summary: plainSummary.slice(0, 320) || undefined,
        content: item.description || undefined
      });
    }

    return { items };
  }

  async fetchBriefs(): Promise<BriefDocument[]> {
    const xml = await this.fetchCompressedXml(this.dailyFeedUrl);
    const parsed = parseSimpleRssItems(xml);
    const receivedAt = new Date(this.nowImpl()).toISOString();

    return parsed.map((item) => {
      const datePart = (item.pubDate ?? receivedAt).slice(0, 10).replace(/-/g, "");
      const issueId = `aihot-${datePart}`;
      const rawMarkdown = `# ${item.title}\n\n${item.description}\n\n[AIHOT 原文](${item.link})\n`;
      return {
        source: "AIHOT",
        channel: "日报",
        issueId,
        revision: 1,
        title: item.title || "AIHOT 日报",
        publishedAt: item.pubDate,
        receivedAt,
        contentHash: sha256Hex(rawMarkdown),
        rawMarkdown,
        tags: ["资料/原始简报", "来源/AIHOT", "主题/人工智能"]
      };
    });
  }
}
