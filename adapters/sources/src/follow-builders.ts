import type { ArticleCandidate, SourceAdapter, SourceDescriptor } from "@orca-newsroom/contracts";
import { normalizeExternalUrl, sha256Hex } from "@orca-newsroom/core";
import type { FetchLike } from "./miniflux.js";

export interface FollowBuildersAdapterOptions {
  feedUrl?: string;
  fetchImpl?: FetchLike;
}

interface RawFollowBuildersFeed {
  updated_at?: string;
  items?: Array<{
    id?: string;
    author?: string;
    handle?: string;
    text?: string;
    title?: string;
    url?: string;
    created_at?: string;
    published_at?: string;
  }>;
}

const DEFAULT_FOLLOW_BUILDERS_X_URL =
  "https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/feed-x.json";

export class FollowBuildersSourceAdapter implements SourceAdapter {
  readonly id = "follow-builders";
  readonly kind = "builder_feed" as const;
  private readonly feedUrl: string;
  private readonly fetchImpl: FetchLike;

  constructor(options: FollowBuildersAdapterOptions = {}) {
    this.feedUrl = options.feedUrl ?? DEFAULT_FOLLOW_BUILDERS_X_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async describe(): Promise<SourceDescriptor[]> {
    return [
      {
        id: "follow-builders:x",
        name: "Follow Builders (X / Builders Feed)",
        adapter: this.id,
        kind: "builder_feed",
        region: "global",
        language: "en",
        enabled: true
      }
    ];
  }

  async fetchArticles(): Promise<{ items: ArticleCandidate[] }> {
    const res = await this.fetchImpl(this.feedUrl, {
      headers: { Accept: "application/json" }
    });
    if (!res.ok) {
      throw new Error(`Follow Builders fetch failed with HTTP ${res.status}`);
    }
    const raw = (await res.json()) as RawFollowBuildersFeed | RawFollowBuildersFeed["items"];
    const rawItems = Array.isArray(raw) ? raw : (raw?.items ?? []);

    const ingestedAt = new Date().toISOString();
    const seenKeys = new Set<string>();
    const items: ArticleCandidate[] = [];

    for (const entry of rawItems) {
      if (!entry.url) continue;
      let canonicalUrl: string;
      try {
        canonicalUrl = normalizeExternalUrl(entry.url);
      } catch {
        continue;
      }
      const dedupeKey = entry.id ? `id:${entry.id}` : `url:${canonicalUrl}`;
      if (seenKeys.has(dedupeKey)) continue;
      seenKeys.add(dedupeKey);

      const content = (entry.text ?? "").trim();
      const author = entry.author ?? entry.handle ?? undefined;
      const title =
        entry.title?.trim() ||
        `${author ? `${author}: ` : ""}${content.slice(0, 96).replace(/\s+/g, " ")}`.trim() ||
        canonicalUrl;

      items.push({
        id: entry.id ?? sha256Hex(canonicalUrl).slice(0, 16),
        sourceId: "follow-builders:x",
        sourceAdapter: this.id,
        title,
        canonicalUrl,
        author,
        publishedAt: entry.published_at ?? entry.created_at ?? null,
        ingestedAt,
        contentHash: sha256Hex(`${title}\n${canonicalUrl}\n${content}`),
        readability: content.length > 0 ? "full_text" : "title_only",
        summary: content.slice(0, 280) || undefined,
        content: content || undefined
      });
    }

    return { items };
  }
}
