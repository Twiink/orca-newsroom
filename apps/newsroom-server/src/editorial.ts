import type {
  ArticleCandidate, EditorialCandidate, EditorialSection, EditorialStats, SourceDescriptor
} from "@orca-newsroom/contracts";
import { normalizeExternalUrl } from "@orca-newsroom/core";
import type { LedgerStore } from "./store/index.js";

const DAY = 86400_000;
const technical = new Set(["开发与开源", "优质技术阅读", "国内开发社区", "海外技术社区"]);
const ai = new Set(["人工智能", "AI 聚合", "AI 编程工具"]);
const globalNews = new Set(["综合", "地区新闻", "政务", "医疗健康", "气候与能源", "数据与统计"]);

// 分类只决定阅读队列，不代表已经核实，也不预先淘汰低频栏目。
function sectionFor(a: ArticleCandidate, source?: SourceDescriptor): EditorialSection {
  const category = source?.category ?? a.topics?.[0] ?? "";
  const name = source?.name ?? "";
  if ((a.sourceAdapter === "official-cn" && category === "政务") || /^(国家统计局|中新网社会|中新网生活)/.test(name)) return "policy";
  if (category === "娱乐") return "leisure";
  if (category === "免费资源与福利" || /喜加一|限时免费|免费额度|免费领取|免费试用|free tier/i.test(a.title)) return "benefits";
  if (ai.has(category) || a.sourceAdapter === "aihot" || /\bMCP\b|^OpenAI 官方新闻/.test(name)) return "ai";
  if (category === "安全" || category === "标准与数字治理" ||
      /Docker|Kubernetes|CNCF|OpenTelemetry|LWN|Cloudflare|Nacos|Google Cloud|Azure|AWS|Grafana|Tailscale/i.test(name)) return "infrastructure";
  if (technical.has(category) || a.sourceAdapter === "follow-builders") return "development";
  if (globalNews.has(category)) return "world";
  return "business";
}

function freshness(a: ArticleCandidate, start: number, end: number): EditorialCandidate["freshness"] {
  if (a.isRevision) return "revision";
  if (!a.publishedAt || !Number.isFinite(Date.parse(a.publishedAt))) return "undated";
  const published = Date.parse(a.publishedAt);
  if (a.topics?.includes("date_only")) return published + DAY > start ? "date_only" : "backfill";
  // 有些机构提供的是当天零点或成文日，不据此断言日内发布时间。
  if (a.sourceAdapter === "official-cn" && (published + 8 * 3600_000) % DAY === 0 && published + DAY > start) return "date_only";
  return published >= start && published <= end ? "new" : "backfill";
}

function articleKey(a: ArticleCandidate): string {
  if (a.sourceId === "follow-builders:podcasts") return `${a.sourceAdapter}:${a.id}`;
  let url: URL;
  try { url = new URL(normalizeExternalUrl(a.canonicalUrl)); }
  catch { return `${a.sourceAdapter}:${a.id}`; }
  // 同一个 n8n 版本常有 tag 和 stable/beta/vN 多个入口。版本不明时保持独立。
  const tag = url.hostname === "github.com" && /^\/n8n-io\/n8n\/releases\/tag\/([^/]+)$/i.exec(url.pathname)?.[1];
  if (tag) {
    const pinned = /^n8n(?:%40|@)(\d+\.\d+\.\d+(?:-[\w.-]+)?)$/i.exec(tag)?.[1];
    const alias = /^(?:stable|beta|v\d+)$/.test(tag) &&
      (/^(\d+\.\d+\.\d+(?:-[\w.-]+)?)\s+\(\d{4}-/.exec(a.summary ?? "")?.[1] ??
       /\bRelease (\d+\.\d+\.\d+(?:-[\w.-]+)?)\b/.exec(a.title)?.[1]);
    if (pinned || alias) return `n8n:${pinned || alias}`;
  }
  return url.href;
}

function titleKey(a: ArticleCandidate): string | undefined {
  // 不做模糊标题相似度匹配。型号、版本号、否定词和数字变化都保留为独立线索。
  const key = a.title.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
  if (key.length < 18 || /^(日报|早报|晚报|每日简报|weekly digest|daily briefing)/i.test(key)) return;
  return key;
}

function rank(a: EditorialCandidate): number {
  return (a.freshness === "backfill" ? 0 : 100) + (a.sourceAdapter === "official-cn" ? 20 : 0)
    + (/\/n8n-io\/n8n\/releases\/tag\/n8n(?:%40|@)/i.test(a.canonicalUrl) ? 10 : 0)
    + (a.isRevision ? 5 : 0) + (a.readability === "full_text" ? 2 : 0);
}

function groupArticles(rows: EditorialCandidate[]): EditorialCandidate[] {
  const byUrl = new Map<string, EditorialCandidate[]>();
  const byTitle = new Map<string, EditorialCandidate[]>();
  const groups: EditorialCandidate[][] = [];
  for (const row of rows) {
    const url = articleKey(row);
    const title = titleKey(row);
    let group = byUrl.get(url);
    const other = title && byTitle.get(title);
    if (!group && other) {
      const first = other[0]!;
      if (first.sourceId !== row.sourceId && first.publishedAt && row.publishedAt &&
          Math.abs(Date.parse(first.publishedAt) - Date.parse(row.publishedAt)) <= 3 * DAY) group = other;
    }
    if (!group) { group = []; groups.push(group); }
    group.push(row);
    byUrl.set(url, group);
    if (title) byTitle.set(title, group);
  }
  return groups.map((group) => {
    group.sort((a, b) => rank(b) - rank(a));
    const best = group[0]!;
    if (group.length > 1) {
      best.evidence = group.slice(1).map(({ id, sourceAdapter, sourceId, title, canonicalUrl, publishedAt, revisedAt }) =>
        ({ id, sourceAdapter, sourceId, title, canonicalUrl, publishedAt, revisedAt }));
      if (group.some((a) => a.isRevision)) best.freshness = "revision";
    }
    return best;
  });
}

export function indexArticles(articles: ArticleCandidate[], sources: SourceDescriptor[], since: string, until: string) {
  const start = Date.parse(since), end = Date.parse(until);
  const bySource = new Map(sources.map((s) => [s.id, s]));
  const rows: EditorialCandidate[] = [];
  for (const { content, ...article } of articles) {
    const source = bySource.get(article.sourceId);
    if (source?.enabled === false || (article.publishedAt && Date.parse(article.publishedAt) > end)) continue;
    const age = freshness(article, start, end);
    rows.push({ ...article, freshness: age, section: age === "backfill" ? "background" : sectionFor(article, source) });
  }
  const items = groupArticles(rows);
  const stats: EditorialStats = { articleCount: rows.length, mergedCount: rows.length - items.length, sections: {} };
  for (const item of items) stats.sections[item.section] = (stats.sections[item.section] ?? 0) + 1;
  return { items, stats };
}

export async function readEditorialWindow(store: LedgerStore, since: string, until: string) {
  const [articles, sources] = await Promise.all([
    store.searchArticles({ since, until, forEditorialIndex: true }), store.listSourceStates()
  ]);
  return { ...indexArticles(articles.items, sources, since, until), sources };
}
