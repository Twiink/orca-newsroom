import type { ArticleCandidate, SourceAdapter, SourceDescriptor } from "@orca-newsroom/contracts";
import { normalizeExternalUrl, sha256Hex } from "@orca-newsroom/core";

export type FetchLike = typeof fetch;

export interface MinifluxAdapterOptions {
  baseUrl: string;
  apiKey: string;
  fetchImpl?: FetchLike;
}

interface RawMinifluxFeed {
  id: number;
  title: string;
  site_url?: string;
  feed_url?: string;
  checked_at?: string;
  parsing_error_message?: string;
  disabled?: boolean;
  category?: { id: number; title: string };
  // Sensitive fields that MUST be stripped and never exposed:
  cookie?: string;
  username?: string;
  password?: string;
}

interface RawMinifluxEntry {
  id: number;
  feed_id: number;
  title: string;
  url: string;
  author?: string;
  published_at?: string;
  created_at?: string;
  content?: string;
  feed?: Pick<RawMinifluxFeed, "id" | "title" | "disabled">;
}

export class MinifluxSourceAdapter implements SourceAdapter {
  readonly id = "miniflux";
  readonly kind = "rss" as const;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: MinifluxAdapterOptions) {
    this.baseUrl = options.baseUrl.replace(/\/+$/, "");
    this.apiKey = options.apiKey;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private async requestJson<T>(pathAndQuery: string): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${pathAndQuery}`, {
      headers: {
        "X-Auth-Token": this.apiKey,
        Accept: "application/json"
      }
    });
    if (!res.ok) {
      throw new Error(`Miniflux API ${pathAndQuery} failed with HTTP ${res.status}`);
    }
    return (await res.json()) as T;
  }

  /**
   * 仅透传订阅的公开安全字段，彻底过滤 Cookie、认证凭据和抓取规则。
   */
  async describe(): Promise<SourceDescriptor[]> {
    const feeds = await this.requestJson<RawMinifluxFeed[]>("/v1/feeds");
    return feeds.map((feed) => ({
      id: `miniflux:${feed.id}`,
      name: feed.title,
      adapter: this.id,
      kind: "rss",
      category: feed.category?.title,
      enabled: !feed.disabled,
      lastSuccessAt: feed.checked_at ?? null,
      lastError: feed.parsing_error_message?.trim() ? feed.parsing_error_message.trim() : null
    }));
  }

  async fetchArticles(params: {
    since?: string;
    until?: string;
    cursor?: string;
    limit?: number;
    includeRecentRevisions?: boolean;
  }): Promise<{ items: ArticleCandidate[]; nextCursor?: string; hasMore: boolean }> {
    const query = new URLSearchParams({
      order: "id",
      direction: "asc",
      limit: String(params.limit ?? 100)
    });
    if (params.cursor && /^\d+$/.test(params.cursor)) {
      query.set("after_entry_id", params.cursor);
    }

    const data = await this.requestJson<{ total: number; entries: RawMinifluxEntry[] }>(
      `/v1/entries?${query.toString()}`
    );

    const nowIso = new Date().toISOString();
    const items: ArticleCandidate[] = [];
    let maxId: number | null = null;
    const page = data.entries;
    for (const entry of page) {
      if (maxId === null || entry.id > maxId) {
        maxId = entry.id;
      }
    }
    // 只在每轮开始时复查最近一页。旧文修订与增量翻页分别计数，避免回退游标。
    let recent: RawMinifluxEntry[] = [];
    if (params.includeRecentRevisions && params.cursor) {
      const result = await this.requestJson<{ entries: RawMinifluxEntry[] }>(
        "/v1/entries?order=id&direction=desc&limit=100"
      );
      recent = result.entries.filter((entry) => entry.id <= Number(params.cursor));
    }
    const entries = [...page, ...recent];
    // 旧版接口可能省略内嵌的订阅状态。整页均停用时仍按原始 ID 推进游标。
    const disabled = entries.some((e) => e.feed?.disabled === undefined)
      ? new Set((await this.describe()).filter((f) => !f.enabled).map((f) => f.id))
      : undefined;
    for (const entry of entries) {
      if (entry.feed?.disabled || disabled?.has(`miniflux:${entry.feed_id}`)) continue;
      let canonicalUrl = entry.url;
      try {
        canonicalUrl = normalizeExternalUrl(entry.url);
      } catch {
        continue;
      }
      const content = entry.content ?? "";
      const summary = content.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim().slice(0, 320);
      items.push({
        id: String(entry.id),
        sourceId: `miniflux:${entry.feed_id}`,
        sourceAdapter: this.id,
        title: entry.title.trim(),
        canonicalUrl,
        author: entry.author?.trim() || undefined,
        publishedAt: entry.published_at ?? null,
        ingestedAt: entry.created_at ?? nowIso,
        contentHash: sha256Hex(`${entry.title}\n${canonicalUrl}\n${content}`),
        readability: content.length > 400 ? "full_text" : content.length > 0 ? "summary_only" : "title_only",
        summary: summary || undefined,
        content: content || undefined
      });
    }

    return {
      items,
      // 游标以原始页为准。过滤掉无法解析的链接也要继续翻页。
      hasMore: page.length > 0 && (Number.isFinite(data.total)
        ? data.total > page.length
        : page.length === (params.limit ?? 100)),
      nextCursor: maxId !== null ? String(maxId) : params.cursor
    };
  }
}
