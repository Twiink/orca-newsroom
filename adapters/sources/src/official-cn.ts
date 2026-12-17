import type { ArticleCandidate, SourceAdapter, SourceDescriptor } from "@orca-newsroom/contracts";
import { normalizeExternalUrl, sha256Hex } from "@orca-newsroom/core";
import { parseSimpleRssItems } from "./aihot.js";
import type { FetchLike } from "./miniflux.js";

interface Notice {
  title: string;
  url: string;
  date: string;
  detail?: string;
}

interface Channel {
  key: string;
  name: string;
  url: string;
  parse: (text: string) => Notice[];
  category?: string;
  dateLabel?: string;
  region?: string;
  language?: string;
  allowSubdomain?: string;
  keepHash?: boolean;
  method?: "GET" | "POST";
  body?: string;
  contentType?: string;
  allowedLinkHosts?: string[];
  maxBytes?: number;
}

function plain(text: string): string {
  return text.replace(/<[^>]*>/g, " ").replace(/&(?:nbsp|#160);/g, " ").replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"').replace(/&#x27;|&#39;/g, "'").replace(/\s+/g, " ").trim();
}

// 各栏目只从固定的链接路径和其所在记录中提取日期，避开导航、解读和页面生成时间。
function links(text: string, path: RegExp, datePattern: RegExp, dateFirst = false): Notice[] {
  const notices: Notice[] = [];
  const anchors = [...text.matchAll(/<a\s+([^>]{1,2500})>([\s\S]{0,3500}?)<\/a>/gi)];
  for (const [i, anchor] of anchors.entries()) {
    const attrs = anchor[1]!;
    const url = /\bhref\s*=\s*["']?([^"'\s>]+)/i.exec(attrs)?.[1];
    if (!url || !path.test(url)) continue;
    const body = anchor[2]!;
    const titleAttr = /\btitle\s*=\s*(?:"([^"]+)"|'([^']+)')/i.exec(attrs);
    const title = titleAttr?.[1] ?? titleAttr?.[2] ??
      /<p class="bt">([^<]+)<\/p>/.exec(body)?.[1] ?? body;
    const pos = anchor.index!;
    const context = dateFirst ? text.slice(Math.max(0, pos - 110), pos)
      : text.slice(pos + anchor[0].length, Math.min(pos + 10000, anchors[i + 1]?.index ?? text.length));
    const date = datePattern.exec(context)?.[1] ?? /<p class="cwrq">([\d-]+)<\/p>/.exec(body)?.[1];
    if (date) notices.push({ url, title: plain(title), date: date.replace(/[./]/g, "-") });
  }
  return notices;
}

function rss(text: string): Notice[] {
  return parseSimpleRssItems(text).filter((item) => item.link && item.pubDate).map((item) => ({
    title: plain(item.title), url: item.link.replace(/^www\.pbc\.gov\.cn\//, "https://www.pbc.gov.cn/"),
    date: item.pubDate!, detail: plain(item.description).slice(0, 300)
  }));
}

function ndrc(text: string): Notice[] {
  // 部分通知与解读列表内嵌 popbox 相关链接与脚本，先剥离嵌套块再提取顶层条目与日期。
  return links(
    text
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
      .replace(/<!--[\s\S]*?-->/g, "")
      .replace(/<div\s+class="popbox"[^>]*>[\s\S]*?<\/div>/gi, "")
      .replace(/<a\s+href="\.\.\/[^"]*"[^>]*>[\s\S]*?<\/a>/gi, ""),
    /^\.\/\d{6}\/t\d+_\d+\.html$/,
    /<span>(\d{4}\/\d{2}\/\d{2})<\/span>/
  );
}

function govJson(text: string): Notice[] {
  return (JSON.parse(text) as Array<Record<string, string>>).slice(0, 40).map((item) => {
    const sub = plain(item["SUB_TITLE"] ?? "");
    return {
      title: plain(item["TITLE"] ?? ""),
      url: item["URL"] ?? "",
      date: item["DOCRELPUBTIME"] ?? "",
      detail: sub ? sub.slice(0, 300) : undefined
    };
  });
}

function wechat(text: string): Notice[] {
  return [...text.matchAll(/<h2 id="(v[\d-]+)">(v[\d.]+) \(([\d-]+)\)<\/h2>/g)].map((m) => ({
    title: `微信小程序基础库 ${m[2]} 更新`, date: m[3]!, url: `#${m[1]}`,
    detail: plain(text.slice(m.index! + m[0].length, m.index! + 1800).split("<h2")[0]!).slice(0, 300)
  }));
}

function deepseek(text: string): Notice[] {
  const notices: Notice[] = [];
  const sections = text.split(/<h2\b/i).slice(1);
  for (const section of sections) {
    const h2End = section.indexOf("</h2>");
    if (h2End < 0) continue;
    const date = /(\d{4}-\d{2}-\d{2})/.exec(section.slice(0, h2End))?.[1];
    if (!date) continue;
    const body = section.slice(h2End + 5);
    const headings = [...body.matchAll(/<h3\b[^>]*\bid="([^"]+)"[^>]*>([\s\S]*?)<\/h3>/gi)];
    for (const [i, heading] of headings.entries()) {
      const id = heading[1]!;
      const title = plain(heading[2]!.replace(/<a\b[^>]*>[\s\S]*?<\/a>/gi, ""));
      if (!title) continue;
      const start = heading.index! + heading[0].length;
      const end = headings[i + 1]?.index ?? body.length;
      const detail = plain(body.slice(start, Math.min(end, start + 1800))).slice(0, 300);
      notices.push({ title: `DeepSeek ${title}`.replace(/^DeepSeek DeepSeek/i, "DeepSeek"), url: `#${id}`, date, detail });
    }
  }
  return notices;
}

function unescapeJsonText(value: string): string {
  return value.replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\n/g, " ").replace(/\\'/g, "'").replace(/\\\\/g, "\\").trim();
}

function anthropic(text: string, mode: "news" | "engineering"): Notice[] {
  const normalized = text.replace(/\\"/g, '"');
  const seen = new Set<string>();
  const notices: Notice[] = [];
  for (const m of normalized.matchAll(/"publishedOn"\s*:\s*"(\d{4}-\d{2}-\d{2})"/g)) {
    const date = m[1]!;
    const pos = m.index!;
    const slice = normalized.slice(Math.max(0, pos - 700), Math.min(normalized.length, pos + 700));
    const leftBound = Math.max(slice.lastIndexOf('{"_id":', pos - Math.max(0, pos - 700)), slice.lastIndexOf('{"_type":', pos - Math.max(0, pos - 700)));
    const block = leftBound >= 0 ? slice.slice(leftBound) : slice;
    const slug = /"slug"\s*:\s*\{[^{}]*"current"\s*:\s*"([a-z0-9-]+)"/i.exec(block)?.[1];
    const rawTitle = /"title"\s*:\s*"([^"]{4,240})"/i.exec(block)?.[1];
    if (!slug || !rawTitle) continue;
    const articleType = /"articleType"\s*:\s*"([^"]+)"/i.exec(block)?.[1];
    const category = /"category"\s*:\s*"([^"]+)"/i.exec(block)?.[1];
    const linkedUrl = /"linkedUrl"\s*:\s*"(\/[^"]+)"/i.exec(block)?.[1];
    if (mode === "engineering" && articleType === "news" && category !== "Engineering") continue;
    if (mode === "news" && category === "Engineering") continue;
    const url = linkedUrl ?? (mode === "engineering" ? `/engineering/${slug}` : articleType === "research" ? `/research/${slug}` : `/news/${slug}`);
    if (seen.has(url)) continue;
    seen.add(url);
    const rawSummary = /"summary"\s*:\s*"([^"]{10,400})"/i.exec(block)?.[1] ??
      /"seoDescription"\s*:\s*"([^"]{10,400})"/i.exec(block)?.[1];
    notices.push({
      title: plain(unescapeJsonText(rawTitle)),
      url,
      date,
      detail: rawSummary ? plain(unescapeJsonText(rawSummary)).slice(0, 300) : (category ? `分类：${category}` : undefined)
    });
  }
  return notices;
}

function cursorChangelog(text: string): Notice[] {
  const bySlug = new Map<string, { title?: string; date?: string }>();
  for (const m of text.matchAll(/<a\b[^>]*href="(\/changelog\/(?!page\/)([a-z0-9-]+))"[^>]*>([\s\S]{0,600}?)<\/a>/gi)) {
    const slug = m[2]!;
    const body = m[3]!;
    const entry = bySlug.get(slug) ?? {};
    const ctx = text.slice(Math.max(0, m.index! - 260), Math.min(text.length, m.index! + m[0].length + 260));
    const dt = /dateTime="(\d{4}-\d{2}-\d{2})/i.exec(body)?.[1] ?? /dateTime="(\d{4}-\d{2}-\d{2})/i.exec(ctx)?.[1];
    if (dt && !entry.date) entry.date = dt;
    const label = plain(body);
    if (label && !/^(?:[A-Z][a-z]{2}\s+\d{1,2},\s+\d{4}|\d{4}[-/年]\d{1,2}[-/月]\d{1,2}日?)$/.test(label) && !entry.title) {
      entry.title = label;
    }
    bySlug.set(slug, entry);
  }
  const notices: Notice[] = [];
  for (const [slug, entry] of bySlug) {
    if (entry.title && entry.date) {
      notices.push({ title: `Cursor: ${entry.title}`.replace(/^Cursor:\s*Cursor/i, "Cursor"), url: `/changelog/${slug}`, date: entry.date });
    }
  }
  return notices;
}

function meituan(text: string): Notice[] {
  return parseSimpleRssItems(text).map((item) => {
    const dateMatch = /\/(\d{4})\/(\d{2})\/(\d{2})\//.exec(item.link);
    const date = item.pubDate || (dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : "");
    return {
      title: plain(item.title),
      url: item.link,
      date,
      detail: plain(item.description).slice(0, 300)
    };
  }).filter((item) => item.title && item.url && item.date);
}

function juejinUser(text: string): Notice[] {
  const payload = JSON.parse(text) as { data?: Array<{ article_id?: string; article_info?: Record<string, string | number> }> };
  const notices: Notice[] = [];
  for (const row of payload.data ?? []) {
    const info = row.article_info;
    const id = String(info?.["article_id"] ?? row.article_id ?? "");
    const title = plain(String(info?.["title"] ?? ""));
    const ctime = Number(info?.["ctime"] ?? 0);
    if (!id || !title || !Number.isFinite(ctime) || ctime <= 0) continue;
    notices.push({
      title,
      url: `https://juejin.cn/post/${id}`,
      date: new Date(ctime * 1000).toISOString(),
      detail: plain(String(info?.["brief_content"] ?? "")).slice(0, 300) || undefined
    });
  }
  return notices;
}

function oceanbase(text: string): Notice[] {
  const notices: Notice[] = [];
  const seen = new Set<string>();
  const re = /\[##\s+([^\n\]]+)\s*([\s\S]{0,600}?)\]\((https:\/\/www\.oceanbase\.com\/blog\/[^\s)]+)\)[\s\S]{0,600}?(\d{4})年(\d{1,2})月(\d{1,2})日/g;
  for (const m of text.matchAll(re)) {
    const url = m[3]!;
    if (seen.has(url)) continue;
    seen.add(url);
    const title = plain(m[1]!);
    const detail = plain(m[2]!).slice(0, 300) || undefined;
    const date = `${m[4]}-${m[5]!.padStart(2, "0")}-${m[6]!.padStart(2, "0")}`;
    if (title) notices.push({ title, url, date, detail });
  }
  return notices;
}

function dewu(text: string): Notice[] {
  const notices: Notice[] = [];
  const seen = new Set<string>();
  for (const m of text.matchAll(/<li class="article-item"[^>]*>([\s\S]{0,3500}?)<\/li>/gi)) {
    const item = m[1]!;
    const heading = /<h3[^>]*>\s*<a[^>]+href="(\/article\?id=\d+)"[^>]*>([\s\S]*?)<\/a>\s*<\/h3>/i.exec(item);
    const dt = /(\d{4}-\d{2}-\d{2})\s+(\d{2}:\d{2}:\d{2})/.exec(item);
    if (!heading || !dt) continue;
    const url = heading[1]!;
    if (seen.has(url)) continue;
    seen.add(url);
    const desc = /<p class="description"[^>]*>([\s\S]*?)<\/p>/i.exec(item)?.[1];
    notices.push({
      title: plain(heading[2]!),
      url,
      date: `${dt[1]}T${dt[2]}+08:00`,
      detail: desc ? plain(desc).slice(0, 300) : undefined
    });
  }
  return notices;
}

const nhsa = (text: string) => links(text, /^\/art\/\d{4}\/\d+\/\d+\/art_/, /<span[^>]*>(\d{4}-\d{2}-\d{2})<\/span>/);
const channels: Channel[] = [
  {
    key: "gov", name: "中国政府网 · 最新政策", url: "https://www.gov.cn/zhengce/zuixin/ZUIXINZHENGCE.json",
    parse: govJson
  },
  {
    key: "gov-yaowen", name: "中国政府网 · 政务要闻", url: "https://www.gov.cn/yaowen/liebiao/YAOWENLIEBIAO.json",
    parse: govJson
  },
  {
    key: "gov-jiedu", name: "中国政府网 · 政策解读", url: "https://www.gov.cn/zhengce/jiedu/ZCJD_QZ.json",
    parse: govJson,
    maxBytes: 6_000_000
  },
  {
    key: "gov-lianbo", name: "中国政府网 · 政务联播", url: "https://www.gov.cn/lianbo/YAOWENLIEBIAO.json",
    parse: govJson
  },
  {
    key: "fmprc", name: "外交部 · 发言人表态与例行记者会", url: "https://www.fmprc.gov.cn/fyrbt_673021/",
    parse: (s) => links(s, /^\.\/[a-z0-9_]+\/\d{6}\/t\d+_\d+\.shtml$/i, /\((\d{4}-\d{2}-\d{2})\)/)
  },
  {
    key: "miit", name: "工信部 · 首页政策文件", url: "https://www.miit.gov.cn/",
    parse: (s) => links(s, /\/zwgk\/zcwj\/wjfb\/.+\/art\//, /<li>\s*<span>([\d-]+)<\/span>\s*<p>\s*$/i, true)
  },
  {
    key: "miit-consult", name: "工信部 · 意见征集",
    url: "https://www.miit.gov.cn/api-gateway/jpaas-plugins-web-server/front/rss/getinfo?webId=8d828e408d90447786ddbe128d495e9e&columnIds=33cead5b96d5432f8f03383a1907bd6b,52db7a81f164415f879c3c42e9307d34,ff3aac0962cb45e48e8e4da69450e847",
    parse: (s) => rss(s).filter((entry) => entry.url.includes("/gzcy/yjzj/"))
  },
  {
    key: "cac", name: "中央网信办 · 网信发布", url: "https://www.cac.gov.cn/wxzw/wxfb/A093702index_1.htm",
    parse: (s) => links(s, /\/\d{4}-\d{2}\/\d{2}\/c_\d+\.htm/, /class="times">([\d-]+)</)
  },
  {
    key: "nda", name: "国家数据局 · 政策发布", url: "https://www.nda.gov.cn/sjj/zwgk/zcfb/list/index_pc_1.html",
    parse: (s) => links(s.replace(/<div class="popbox">[\s\S]*?<\/div>/g, ""),
      /\/sjj\/zwgk\/zcfb\/\d+\//, /<span>(\d{4}\.\d{2}\.\d{2})<\/span>/)
  },
  {
    key: "tax", name: "国家税务总局 · 政策法规库", url: "https://fgk.chinatax.gov.cn/zcfgk/c100027/list.html",
    parse: (s) => links(s, /^\/zcfgk\/c\d+\/c\d+\/content.html$/, /<p class="cwrq">([\d-]+)<\/p>/),
    dateLabel: "成文日期，公布时间需查原文"
  },
  {
    key: "mof", name: "财政部 · 政策发布", url: "https://www.mof.gov.cn/zhengwuxinxi/zhengcefabu/",
    parse: (s) => links(s, /^https?:\/\/[a-z0-9-]+\.mof\.gov\.cn\/.*\/t\d+_\d+\.htm$/i, /<span>(\d{4}-\d{2}-\d{2})<\/span>/),
    allowSubdomain: "mof.gov.cn"
  },
  {
    key: "mof-jd", name: "财政部 · 政策解读", url: "https://www.mof.gov.cn/zhengwuxinxi/zhengcejiedu/",
    parse: (s) => links(s, /^https?:\/\/[a-z0-9-]+\.mof\.gov\.cn\/.*\/t\d+_\d+\.htm$/i, /<span>(\d{4}-\d{2}-\d{2})<\/span>/),
    allowSubdomain: "mof.gov.cn"
  },
  {
    key: "mofcom", name: "商务部 · 政策发布",
    url: "https://www.mofcom.gov.cn/api-gateway/jpaas-publish-server/front/page/build/unit?parseType=bulidstatic&webId=8f43c7ad3afc411fb56f281724b73708&tplSetId=52551ea0e2c14bca8c84792f7aa37ead&pageType=column&tagId=%E5%88%86%E9%A1%B5%E5%88%97%E8%A1%A8&editType=null&pageId=fc8bdff48fa345a48b651c1285b70b8f",
    parse: (s) => links(JSON.parse(s).data.html, /\/zwgk\/zcfb\/art\/\d{4}\/art_/, /<span>\[(\d{4}-\d{2}-\d{2})\]<\/span>/)
  },
  { key: "ndrc", name: "国家发改委 · 通知", url: "https://www.ndrc.gov.cn/xxgk/zcfb/tz/", parse: ndrc },
  { key: "ndrc-orders", name: "国家发改委 · 委令", url: "https://www.ndrc.gov.cn/xxgk/zcfb/fzggwl/", parse: ndrc },
  { key: "ndrc-jd", name: "国家发改委 · 政策解读", url: "https://www.ndrc.gov.cn/xxgk/jd/jd/", parse: ndrc },
  { key: "nhsa", name: "国家医保局 · 政策法规", url: "https://www.nhsa.gov.cn/col/col104/index.html", parse: nhsa },
  { key: "nhsa-notices", name: "国家医保局 · 通知公告", url: "https://www.nhsa.gov.cn/col/col109/index.html", parse: nhsa },
  {
    key: "samr", name: "市场监管总局 · 法规司文件",
    url: "https://www.samr.gov.cn/api-gateway/jpaas-publish-server/front/page/build/unit?parseType=bulidstatic&webId=29e9522dc89d4e088a953d8cede72f4c&tplSetId=5c30fb89ae5e48b9aefe3cdf49853830&pageType=column&tagId=%E5%86%85%E5%AE%B9%E5%8C%BA%E5%9F%9F&editType=null&pageId=8395bc4a17d04d118c93e9904b258182",
    parse: (s) => links(JSON.parse(s).data.html, /\/fgs\/art\//, /class="nav04Left02_contenttime">([\d-]+)</)
  },
  { key: "pbc", name: "中国人民银行 · 新闻", url: "https://www.pbc.gov.cn/goutongjiaoliu/113456/2986536/index.html", parse: rss },
  {
    key: "wechat", name: "腾讯 · 微信小程序基础库更新", category: "开发与开源", keepHash: true,
    url: "https://developers.weixin.qq.com/miniprogram/dev/framework/release/", parse: wechat
  },
  {
    key: "deepseek", name: "DeepSeek · API 更新日志", category: "AI 编程工具", keepHash: true,
    url: "https://api-docs.deepseek.com/zh-cn/updates/", parse: deepseek
  },
  {
    key: "anthropic-news", name: "Anthropic · 官方新闻与研究", category: "人工智能", region: "US", language: "en",
    url: "https://www.anthropic.com/news", parse: (s) => anthropic(s, "news")
  },
  {
    key: "anthropic-eng", name: "Anthropic · 工程博客", category: "AI 编程工具", region: "US", language: "en",
    url: "https://www.anthropic.com/engineering", parse: (s) => anthropic(s, "engineering")
  },
  {
    key: "cursor", name: "Cursor · 更新日志", category: "AI 编程工具", region: "US", language: "zh-CN",
    url: "https://cursor.com/cn/changelog", parse: cursorChangelog
  },
  {
    key: "meituan", name: "美团技术团队 · 工程博客", category: "优质技术阅读",
    url: "https://tech.meituan.com/rss.xml", parse: meituan
  },
  {
    key: "aliyun-cloudnative", name: "阿里巴巴云原生 · 技术专栏", category: "优质技术阅读",
    url: "https://api.juejin.cn/content_api/v1/article/query_list",
    method: "POST",
    body: JSON.stringify({ user_id: "3808363977648493", sort_type: 2, cursor: "0" }),
    contentType: "application/json",
    allowedLinkHosts: ["juejin.cn"],
    parse: juejinUser
  },
  {
    key: "oceanbase", name: "OceanBase · 技术博客", category: "优质技术阅读",
    url: "https://www.oceanbase.com/blog/index.md", parse: oceanbase
  },
  {
    key: "dewu", name: "得物技术 · 官方博客", category: "优质技术阅读",
    url: "https://tech.dewu.com/", parse: dewu
  }
];

function isAllowedHost(linkHost: string, channel: Channel): boolean {
  const expected = new URL(channel.url).host;
  if (linkHost === expected) return true;
  if (channel.allowedLinkHosts?.includes(linkHost)) return true;
  if (channel.allowSubdomain && (linkHost === channel.allowSubdomain || linkHost.endsWith(`.${channel.allowSubdomain}`))) return true;
  return false;
}

function noticeArticle(channel: Channel, notice: Notice, now: number): ArticleCandidate | null {
  if (!notice.title || !notice.url || !notice.date) return null;
  const dateOnly = /^\d{4}-\d\d-\d\d$/.test(notice.date);
  const stamp = Date.parse(dateOnly ? `${notice.date}T00:00:00+08:00` : notice.date);
  if (!Number.isFinite(stamp) || stamp > now) return null;
  if (dateOnly && new Date(stamp + 8 * 3600_000).toISOString().slice(0, 10) !== notice.date) return null;
  let link: URL;
  try { link = new URL(notice.url, channel.url); } catch { return null; }
  if (!/^https?:$/.test(link.protocol) || !isAllowedHost(link.host, channel) || link.username || link.password) return null;
  link.protocol = "https:";
  const canonicalUrl = channel.keepHash ? link.href : normalizeExternalUrl(link.href);
  const sourceId = `official-cn:${channel.key}`;
  const summary = [dateOnly ? (channel.dateLabel ?? "官网仅标注日期") : "", notice.detail].filter(Boolean).join("。 ");
  return {
    id: sha256Hex(`${sourceId}\n${canonicalUrl}`).slice(0, 24), sourceId, sourceAdapter: "official-cn",
    title: notice.title, canonicalUrl, publishedAt: new Date(stamp).toISOString(), ingestedAt: new Date(now).toISOString(),
    contentHash: sha256Hex(`${notice.title}\n${notice.date}\n${summary}`),
    summary: summary || undefined, readability: notice.detail ? "summary_only" : "title_only",
    topics: [channel.category ?? "政务", ...(dateOnly ? ["date_only"] : []), ...(channel.dateLabel ? ["document_date"] : [])]
  };
}

export class ChinaOfficialSourceAdapter implements SourceAdapter {
  readonly id = "official-cn";
  readonly kind = "official_api" as const;
  private readonly states = new Map<string, SourceDescriptor>();
  constructor(private readonly fetchImpl: FetchLike = fetch, private readonly nowImpl: () => number = Date.now) {
    for (const channel of channels) {
      this.states.set(channel.key, {
        id: `${this.id}:${channel.key}`, adapter: this.id, name: channel.name,
        kind: this.kind, region: channel.region ?? "CN", language: channel.language ?? "zh-CN",
        category: channel.category ?? "政务", enabled: true
      });
    }
  }

  async describe(): Promise<SourceDescriptor[]> {
    return Array.from(this.states.values(), (s) => ({ ...s }));
  }

  private async load(channel: Channel): Promise<ArticleCandidate[]> {
    const state = this.states.get(channel.key)!;
    try {
      const res = await this.fetchImpl(channel.url, {
        method: channel.method ?? "GET",
        body: channel.body,
        redirect: "error", signal: AbortSignal.timeout(12000),
        headers: {
          "User-Agent": "Newsroom/0.1",
          Accept: "application/rss+xml, application/atom+xml, text/html, application/json, */*",
          ...(channel.contentType ? { "Content-Type": channel.contentType } : {})
        }
      });
      if (!res.ok || !res.body) throw new Error(`HTTP ${res.status}`);
      const reader = res.body.getReader();
      const chunks: Uint8Array[] = [];
      let size = 0;
      for (;;) {
        const chunk = await reader.read();
        if (chunk.done) break;
        size += chunk.value.length;
        if (size > (channel.maxBytes ?? 3_000_000)) { await reader.cancel(); throw new Error("size_limit"); }
        chunks.push(chunk.value);
      }
      const now = this.nowImpl();
      const valid = channel.parse(Buffer.concat(chunks).toString("utf8"))
        .map((n) => noticeArticle(channel, n, now)).filter((a): a is ArticleCandidate => !!a)
        .sort((a, b) => b.publishedAt!.localeCompare(a.publishedAt!));
      if (!valid.length) throw new Error("no_valid_notices");
      state.lastError = null;
      state.lastSuccessAt = new Date(now).toISOString();
      // 保留低频栏目的最近记录供复查，避免整页历史资料涌入新刊。
      return [...new Map(valid.map((a) => [a.id, a])).values()].slice(0, 20)
        .filter((a, i) => !i || Date.parse(a.publishedAt!) >= now - 14 * 86400_000);
    } catch (err) {
      const message = err instanceof Error ? err.message : "";
      const cause = err instanceof Error ? err.cause as { code?: string } | undefined : undefined;
      if (err instanceof Error && (err.name === "TimeoutError" || cause?.code === "UND_ERR_CONNECT_TIMEOUT")) {
        state.lastError = "timeout";
      } else {
        state.lastError = /^(HTTP \d{3}|size_limit|no_valid_notices)$/.test(message) ? message : "fetch_or_parse_failed";
      }
      return [];
    }
  }

  async fetchArticles(): Promise<{ items: ArticleCandidate[] }> {
    const items: ArticleCandidate[] = [];
    // 部分官网分配的 CDN 节点偶有连接超时。完成首轮后只重试超时栏目一次。
    let pending = channels;
    for (let pass = 0; pass < 2 && pending.length; pass++) {
      for (let i = 0; i < pending.length; i += 4) {
        const batch = await Promise.all(pending.slice(i, i + 4).map((channel) => this.load(channel)));
        items.push(...batch.flat());
      }
      pending = pending.filter(({ key }) => this.states.get(key)?.lastError === "timeout");
    }
    return { items };
  }
}
