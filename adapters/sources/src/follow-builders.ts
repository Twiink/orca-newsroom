import type { ArticleCandidate, SourceAdapter, SourceDescriptor } from "@orca-newsroom/contracts";
import { normalizeExternalUrl, sha256Hex } from "@orca-newsroom/core";
import type { FetchLike } from "./miniflux.js";

export interface FollowBuildersAdapterOptions {
  feedUrl?: string;
  blogsFeedUrl?: string;
  podcastsFeedUrl?: string;
  fetchImpl?: FetchLike;
}

interface LegacyFollowBuildersItem {
  id?: string;
  author?: string;
  handle?: string;
  text?: string;
  title?: string;
  url?: string;
  created_at?: string;
  published_at?: string;
}

interface RawTweet {
  id?: string;
  text?: string;
  createdAt?: string;
  created_at?: string;
  url?: string;
  likes?: number;
  retweets?: number;
  replies?: number;
  isQuote?: boolean;
  quotedTweetId?: string;
}

interface RawBuilderGroup {
  source?: string;
  name?: string;
  handle?: string;
  bio?: string;
  tweets?: RawTweet[];
}

interface RawFollowBuildersXFeed {
  generatedAt?: string;
  updated_at?: string;
  x?: RawBuilderGroup[];
  items?: LegacyFollowBuildersItem[];
}

interface RawBlogPost {
  id?: string;
  guid?: string;
  name?: string;
  blog?: string;
  author?: string;
  title?: string;
  url?: string;
  link?: string;
  publishedAt?: string;
  published_at?: string;
  summary?: string;
  content?: string;
  text?: string;
}

interface RawFollowBuildersBlogsFeed {
  generatedAt?: string;
  blogs?: RawBlogPost[];
}

interface RawPodcastEpisode {
  guid?: string;
  id?: string;
  name?: string;
  title?: string;
  url?: string;
  publishedAt?: string;
  published_at?: string;
  summary?: string;
  transcript?: string;
}

interface RawFollowBuildersPodcastsFeed {
  generatedAt?: string;
  podcasts?: RawPodcastEpisode[];
}

const RAW_FEED_BASE = "https://raw.githubusercontent.com/zarazhangrui/follow-builders/main/";
const GITHUB_CONTENTS_BASE = "https://api.github.com/repos/zarazhangrui/follow-builders/contents/";

const DEFAULT_FOLLOW_BUILDERS_X_URL = `${RAW_FEED_BASE}feed-x.json`;
const DEFAULT_FOLLOW_BUILDERS_BLOGS_URL = `${RAW_FEED_BASE}feed-blogs.json`;
const DEFAULT_FOLLOW_BUILDERS_PODCASTS_URL = `${RAW_FEED_BASE}feed-podcasts.json`;
const FETCH_TIMEOUT_MS = 15_000;
const MAX_TRANSCRIPT_CHARS = 12_000;

function toIsoTimestamp(raw: string | undefined): string | null {
  if (!raw?.trim()) return null;
  const ms = Date.parse(raw.trim());
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function compactLine(text: string, maxLen: number): string {
  return text.replace(/\s+/g, " ").trim().slice(0, maxLen);
}

export class FollowBuildersSourceAdapter implements SourceAdapter {
  readonly id = "follow-builders";
  readonly kind = "builder_feed" as const;
  private readonly feedUrl: string;
  private readonly blogsFeedUrl: string;
  private readonly podcastsFeedUrl: string;
  private readonly fetchImpl: FetchLike;
  private readonly customSingleFeedOnly: boolean;

  constructor(options: FollowBuildersAdapterOptions = {}) {
    this.feedUrl = options.feedUrl ?? DEFAULT_FOLLOW_BUILDERS_X_URL;
    this.blogsFeedUrl = options.blogsFeedUrl ?? DEFAULT_FOLLOW_BUILDERS_BLOGS_URL;
    this.podcastsFeedUrl = options.podcastsFeedUrl ?? DEFAULT_FOLLOW_BUILDERS_PODCASTS_URL;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.customSingleFeedOnly = Boolean(options.feedUrl && !options.blogsFeedUrl && !options.podcastsFeedUrl);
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
      },
      {
        id: "follow-builders:blogs",
        name: "Follow Builders (Engineering Blogs)",
        adapter: this.id,
        kind: "builder_feed",
        region: "global",
        language: "en",
        enabled: true
      },
      {
        id: "follow-builders:podcasts",
        name: "Follow Builders (AI Podcasts)",
        adapter: this.id,
        kind: "builder_feed",
        region: "global",
        language: "en",
        enabled: true
      }
    ];
  }

  private async fetchJsonWithFallback<T>(url: string, fallbackFilename?: string): Promise<T> {
    const candidates: Array<{ url: string; accept: string }> = [{ url, accept: "application/json" }];
    if (fallbackFilename && url.startsWith(RAW_FEED_BASE)) {
      candidates.push({
        url: `${GITHUB_CONTENTS_BASE}${fallbackFilename}`,
        accept: "application/vnd.github.raw+json"
      });
    }

    let lastError: Error | null = null;
    for (const candidate of candidates) {
      try {
        const res = await this.fetchImpl(candidate.url, {
          headers: { Accept: candidate.accept },
          signal: AbortSignal.timeout(FETCH_TIMEOUT_MS)
        });
        if (!res.ok) {
          lastError = new Error(`Follow Builders fetch ${candidate.url} failed with HTTP ${res.status}`);
          continue;
        }
        return (await res.json()) as T;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }
    throw lastError ?? new Error(`Follow Builders fetch ${url} failed`);
  }

  async fetchArticles(): Promise<{ items: ArticleCandidate[] }> {
    const ingestedAt = new Date().toISOString();
    const seenKeys = new Set<string>();
    const items: ArticleCandidate[] = [];
    const errors: string[] = [];

    const pushCandidate = (dedupeKey: string, candidate: ArticleCandidate) => {
      if (seenKeys.has(dedupeKey)) return;
      seenKeys.add(dedupeKey);
      items.push(candidate);
    };

    // 1. X / Builders Feed (supports both real `{ x: [{ tweets }] }` and legacy `{ items }` / array)
    let xLoaded = false;
    try {
      const raw = await this.fetchJsonWithFallback<RawFollowBuildersXFeed | LegacyFollowBuildersItem[]>(
        this.feedUrl,
        "feed-x.json"
      );
      xLoaded = true;

      if (!Array.isArray(raw) && Array.isArray(raw?.x)) {
        for (const builder of raw.x) {
          const handle = builder.handle?.trim().replace(/^@/, "");
          const displayName = builder.name?.trim();
          const author =
            displayName && handle
              ? `${displayName} (@${handle})`
              : displayName || (handle ? `@${handle}` : undefined);

          for (const tweet of builder.tweets ?? []) {
            if (!tweet?.url) continue;
            let canonicalUrl: string;
            try {
              canonicalUrl = normalizeExternalUrl(tweet.url);
            } catch {
              continue;
            }
            const externalId = tweet.id ? `x-${tweet.id}` : `x-${sha256Hex(canonicalUrl).slice(0, 16)}`;
            const text = (tweet.text ?? "").trim();
            const metrics = [
              typeof tweet.likes === "number" ? `likes:${tweet.likes}` : null,
              typeof tweet.retweets === "number" ? `retweets:${tweet.retweets}` : null,
              typeof tweet.replies === "number" ? `replies:${tweet.replies}` : null
            ].filter(Boolean);
            const content = metrics.length > 0 && text ? `${text}\n\n[${metrics.join(" · ")}]` : text;
            const title =
              `${author ? `${author}: ` : ""}${compactLine(text, 110)}`.trim() || canonicalUrl;
            pushCandidate(`x:${externalId}`, {
              id: externalId,
              sourceId: "follow-builders:x",
              sourceAdapter: this.id,
              title,
              canonicalUrl,
              author,
              publishedAt: toIsoTimestamp(tweet.createdAt ?? tweet.created_at),
              ingestedAt,
              contentHash: sha256Hex(`${title}\n${canonicalUrl}\n${text}`),
              readability: text.length > 0 ? "full_text" : "title_only",
              summary: compactLine(text, 280) || undefined,
              content: content || undefined,
              topics: ["一线Builder", "X动态"],
              entities: displayName ? [displayName] : handle ? [handle] : undefined
            });
          }
        }
      } else {
        const legacyItems = Array.isArray(raw) ? raw : (raw?.items ?? []);
        for (const entry of legacyItems) {
          if (!entry?.url) continue;
          let canonicalUrl: string;
          try {
            canonicalUrl = normalizeExternalUrl(entry.url);
          } catch {
            continue;
          }
          const dedupeKey = entry.id ? `id:${entry.id}` : `url:${canonicalUrl}`;
          const content = (entry.text ?? "").trim();
          const author = entry.author ?? entry.handle ?? undefined;
          const title =
            entry.title?.trim() ||
            `${author ? `${author}: ` : ""}${compactLine(content, 96)}`.trim() ||
            canonicalUrl;
          pushCandidate(dedupeKey, {
            id: entry.id ?? sha256Hex(canonicalUrl).slice(0, 16),
            sourceId: "follow-builders:x",
            sourceAdapter: this.id,
            title,
            canonicalUrl,
            author,
            publishedAt: toIsoTimestamp(entry.published_at ?? entry.created_at),
            ingestedAt,
            contentHash: sha256Hex(`${title}\n${canonicalUrl}\n${content}`),
            readability: content.length > 0 ? "full_text" : "title_only",
            summary: compactLine(content, 280) || undefined,
            content: content || undefined,
            topics: ["一线Builder", "X动态"]
          });
        }
      }
    } catch (err) {
      errors.push(err instanceof Error ? err.message : String(err));
    }

    // 2. Engineering Blogs & AI Podcasts (skip if caller explicitly passed only a custom single feedUrl)
    let blogsLoaded = false;
    let podcastsLoaded = false;
    if (!this.customSingleFeedOnly) {
      try {
        const rawBlogs = await this.fetchJsonWithFallback<RawFollowBuildersBlogsFeed>(
          this.blogsFeedUrl,
          "feed-blogs.json"
        );
        blogsLoaded = true;
        for (const post of rawBlogs?.blogs ?? []) {
          const rawUrl = post?.url ?? post?.link;
          if (!rawUrl) continue;
          let canonicalUrl: string;
          try {
            canonicalUrl = normalizeExternalUrl(rawUrl);
          } catch {
            continue;
          }
          const externalId = post.id ?? post.guid ?? `blog-${sha256Hex(canonicalUrl).slice(0, 16)}`;
          const blogName = post.name?.trim() || post.blog?.trim() || post.author?.trim();
          const rawTitle = post.title?.trim() || canonicalUrl;
          const title = blogName && !rawTitle.startsWith(blogName) ? `${blogName}: ${rawTitle}` : rawTitle;
          const body = (post.content ?? post.text ?? post.summary ?? "").trim();
          const summary = compactLine(post.summary ?? body, 320) || undefined;
          pushCandidate(`blog:${externalId}`, {
            id: externalId,
            sourceId: "follow-builders:blogs",
            sourceAdapter: this.id,
            title,
            canonicalUrl,
            author: blogName,
            publishedAt: toIsoTimestamp(post.publishedAt ?? post.published_at),
            ingestedAt,
            contentHash: sha256Hex(`${title}\n${canonicalUrl}\n${body}`),
            readability: body.length > 300 ? "full_text" : body.length > 0 ? "summary_only" : "title_only",
            summary,
            content: body ? body.slice(0, MAX_TRANSCRIPT_CHARS) : undefined,
            topics: ["一线Builder", "工程博客"],
            entities: blogName ? [blogName] : undefined
          });
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }

      try {
        const rawPodcasts = await this.fetchJsonWithFallback<RawFollowBuildersPodcastsFeed>(
          this.podcastsFeedUrl,
          "feed-podcasts.json"
        );
        podcastsLoaded = true;
        for (const ep of rawPodcasts?.podcasts ?? []) {
          if (!ep?.url) continue;
          let canonicalUrl: string;
          try {
            canonicalUrl = normalizeExternalUrl(ep.url);
          } catch {
            continue;
          }
          const baseKey = ep.guid ?? ep.id ?? `${ep.name ?? ""}:${ep.title ?? ""}:${canonicalUrl}`;
          const externalId = `podcast-${sha256Hex(baseKey).slice(0, 16)}`;
          const showName = ep.name?.trim();
          const epTitle = ep.title?.trim() || canonicalUrl;
          const title = showName && !epTitle.startsWith(showName) ? `${showName}: ${epTitle}` : epTitle;
          const transcript = (ep.transcript ?? "").trim();
          const summaryText = (ep.summary ?? transcript).trim();
          pushCandidate(`podcast:${externalId}`, {
            id: externalId,
            sourceId: "follow-builders:podcasts",
            sourceAdapter: this.id,
            title,
            canonicalUrl,
            author: showName,
            publishedAt: toIsoTimestamp(ep.publishedAt ?? ep.published_at),
            ingestedAt,
            contentHash: sha256Hex(`${title}\n${canonicalUrl}\n${transcript.slice(0, 4000)}`),
            readability: transcript.length > 300 ? "full_text" : summaryText.length > 0 ? "summary_only" : "title_only",
            summary: compactLine(summaryText, 320) || undefined,
            content: transcript ? transcript.slice(0, MAX_TRANSCRIPT_CHARS) : summaryText || undefined,
            topics: ["一线Builder", "播客"],
            entities: showName ? [showName] : undefined
          });
        }
      } catch (err) {
        errors.push(err instanceof Error ? err.message : String(err));
      }
    }

    if (!xLoaded && !blogsLoaded && !podcastsLoaded) {
      throw new Error(errors.join("; ") || "Follow Builders feeds unavailable");
    }

    return { items };
  }
}
