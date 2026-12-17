import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { EditionId } from "@orca-newsroom/contracts";
import { parseEditionId, sha256Hex } from "./edition.js";
import { normalizeExternalUrl } from "./url.js";

export type BreakingDecision = {
  candidateKey: string;
  factHash: string;
  action: "dismiss" | "publish";
  eventId: string;
  summary: string;
  evidenceUrls: string[];
};

export type HealthAlertKind =
  | "missed_edition"
  | "stuck_delivery"
  | "blocked_draft"
  | "precheck_failed"
  | "sync_failed";

export interface HealthAlert {
  id: string;
  kind: HealthAlertKind;
  severity: "warning" | "error";
  title: string;
  detail: string;
  suggestion: string;
  detectedAt: string;
  editionId?: EditionId;
  deliveryKey?: string;
}

export interface PendingWork {
  missing: EditionId[];
  chat: string[];
  alerts?: HealthAlert[];
}

export interface SummaryHandoffRecord {
  editionId: EditionId;
  revision: number;
  hash: string;
  chatSummary: string;
}

export interface ReportLinks {
  label: string;
  relativePath: string;
  filePath: string | null;
  obsidianUri: string | null;
}

export function buildReportLinks(editionId: EditionId, vaultPath?: string): ReportLinks {
  const parsed = parseEditionId(editionId);
  const periodLabel = parsed.edition === "morning" ? "日报" : "晚报";
  const label = `${parsed.date} ${periodLabel}`;
  const relativePath = `01-每日资讯/${parsed.year}/${parsed.month}/${label}.md`;
  if (!vaultPath) {
    return { label, relativePath, filePath: null, obsidianUri: null };
  }
  const resolvedVault = path.resolve(vaultPath);
  const vaultName = path.basename(resolvedVault);
  const filePath = path.join(resolvedVault, relativePath);
  const fileNoExt = relativePath.replace(/\.md$/, "");
  const obsidianUri = `obsidian://open?vault=${encodeURIComponent(vaultName)}&file=${encodeURIComponent(fileNoExt)}`;
  return { label, relativePath, filePath, obsidianUri };
}

export function formatChatSummaryWithLinks(
  summary: string,
  editionId: EditionId,
  vaultPath?: string
): string {
  const trimmed = summary.trim();
  const links = buildReportLinks(editionId, vaultPath);
  if (!links.obsidianUri && !links.filePath) {
    return trimmed;
  }
  const hasObsidian = links.obsidianUri ? trimmed.includes(links.obsidianUri) : false;
  const hasPath = links.filePath ? trimmed.includes(links.filePath) : false;
  if (hasObsidian && hasPath) {
    return trimmed;
  }
  const lines = ["---", "", "**阅读完整报告**"];
  if (links.obsidianUri && !hasObsidian) {
    lines.push(`- Obsidian 打开：[${links.label}](${links.obsidianUri})`);
  }
  if (links.filePath && !hasPath) {
    lines.push(`- 本地路径：\`${links.filePath}\``);
  }
  return `${trimmed}\n\n${lines.join("\n")}`;
}

// MCP 只提交快讯核实结果，确认送达和写服务端账本均由归档进程执行。
export class Handoff {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = path.join(dataDir, "staging", "handoff");
  }

  async read<T>(key: string): Promise<T | undefined> {
    try {
      return JSON.parse(await fs.readFile(this.file(key), "utf8")) as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  private file(key: string): string {
    if (!/^[a-z0-9-]+$/i.test(key)) throw new Error("Invalid handoff name");
    return path.join(this.dir, key + ".json");
  }

  async write(key: string, value: unknown): Promise<void> {
    await fs.mkdir(this.dir, { recursive: true, mode: 0o700 });
    const target = this.file(key);
    const tmp = target + "." + randomUUID() + ".tmp";
    await fs.writeFile(tmp, JSON.stringify(value), { mode: 0o600 });
    await fs.rename(tmp, target);
  }

  async remove(key: string): Promise<void> {
    await fs.rm(this.file(key), { force: true });
  }

  async stat(key: string): Promise<{ mtimeMs: number } | undefined> {
    try {
      const s = await fs.stat(this.file(key));
      return { mtimeMs: s.mtimeMs };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  }

  async keys(prefix: string): Promise<string[]> {
    try {
      return (await fs.readdir(this.dir)).filter((f) => f.startsWith(prefix) && f.endsWith(".json"))
        .map((f) => f.slice(0, -5)).sort();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
  }

  async stageDecision(decision: BreakingDecision): Promise<void> {
    const id = "decision-" + sha256Hex(decision.candidateKey);
    const existing = await this.read<BreakingDecision>(id);
    if (existing && JSON.stringify(existing) !== JSON.stringify(decision)) {
      throw new Error("Candidate already has a pending decision");
    }
    await this.write(id, decision);
  }
}

export function chatCopy(markdown: string, reference: string): string {
  return markdown.trim() + "\n\n知讯 · " + reference;
}

/**
 * 统一事件标识规范：去除误带前缀 `^` 并强制以 `ev-` 开头，避免同一事件跨期分裂成多份追踪笔记。
 */
export function normalizeEventId(raw: string): string {
  const cleaned = raw.trim().replace(/^\^+/, "").toLowerCase();
  if (!cleaned) return "ev-untitled";
  return cleaned.startsWith("ev-") ? cleaned : `ev-${cleaned}`;
}

/**
 * 将正文中对应 eventUpdates 但漏写 `ev-` 前缀或大小写不一致的块锚点（如 `^g20-miami-summit-2026`）
 * 统一规范化为 `^ev-<slug>`，确保事件追踪页的反向块链接在 Obsidian 中准确跳转。
 */
export function normalizeEventBlockAnchors(markdown: string, eventIds: string[]): string {
  let out = markdown;
  const slugs = new Set<string>();
  for (const rawId of eventIds) {
    const normalized = normalizeEventId(rawId);
    const bare = normalized.slice(3);
    if (bare) slugs.add(bare);
  }
  for (const bare of slugs) {
    const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    out = out.replace(
      new RegExp(`(^|[ \\t])\\^(?:ev-)?${escaped}(?=[ \\t]*(?:\\r?\\n|$))`, "gim"),
      `$1^ev-${bare}`
    );
  }
  return out;
}

/**
 * 规范化报告实体标签，去掉前导 `#` 并去重，始终保留期次基础标签。
 */
export function normalizeReportTags(tags: string[] | undefined, edition: "morning" | "evening"): string[] {
  const baseTag = edition === "morning" ? "资料/日报" : "资料/晚报";
  const result = [baseTag];
  const seen = new Set<string>([baseTag]);
  for (const raw of tags ?? []) {
    const cleaned = raw.trim().replace(/^#+/, "").trim();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    result.push(cleaned);
  }
  return result;
}

function shiftDateYmd(dateYmd: string, deltaDays: number): string {
  const [y, m, d] = dateYmd.split("-").map(Number);
  const dt = new Date(Date.UTC(y!, m! - 1, d! + deltaDays));
  const yy = dt.getUTCFullYear();
  const mm = String(dt.getUTCMonth() + 1).padStart(2, "0");
  const dd = String(dt.getUTCDate()).padStart(2, "0");
  return `${yy}-${mm}-${dd}`;
}

/**
 * 生成每期 Obsidian 完整报告顶部的轻量翻刊导航栏。
 */
export function buildEditionNavBar(editionId: EditionId): string {
  const parsed = parseEditionId(editionId);
  const prevLink =
    parsed.edition === "morning"
      ? `[[${shiftDateYmd(parsed.date, -1)} 晚报|← 上一期晚报]]`
      : `[[${parsed.date} 日报|← 当日早报]]`;
  const nextLink =
    parsed.edition === "morning"
      ? `[[${parsed.date} 晚报|当日晚报 →]]`
      : `[[${shiftDateYmd(parsed.date, 1)} 日报|下一期早报 →]]`;
  const rankingLink =
    parsed.edition === "morning"
      ? `[[${parsed.date} 早间榜单|早间榜单]]`
      : `[[${parsed.date} 晚间榜单|晚间榜单]]`;
  return `> ${prevLink} · ${nextLink} · ${rankingLink} · [[开源项目发现清单|开源清单]] · [[资讯中心|资讯中心]]`;
}

export function prependEditionNavBar(markdown: string, editionId: EditionId): string {
  const trimmed = markdown.trim();
  const head = trimmed.split("\n").slice(0, 3).join("\n");
  if (head.includes("[[资讯中心")) {
    return trimmed;
  }
  return `${buildEditionNavBar(editionId)}\n\n${trimmed}`;
}

/**
 * 规整模型误写的嵌套双链语法 `[显示文本]([[路径|别名]])` -> `[[路径|显示文本]]`，
 * 避免在 Obsidian 中出现坏链渲染。
 */
export function normalizeNestedWikilinks(markdown: string): string {
  return markdown.replace(
    /\[([^\]]+)\]\(\[\[([^\]|]+?)(?:\|([^\]]+))?\]\]\)/g,
    (_match, label: string, target: string, alias?: string) => {
      const cleanTarget = target.trim();
      const cleanLabel = label.trim() || alias?.trim();
      return cleanLabel && cleanLabel !== cleanTarget
        ? `[[${cleanTarget}|${cleanLabel}]]`
        : `[[${cleanTarget}]]`;
    }
  );
}

function extractHttpUrls(markdown: string): string[] {
  const matches = markdown.match(/https?:\/\/[^\s<>()[\]"'`]+/g) ?? [];
  return matches.map((u) => u.replace(/[.,;:!?。，；：！？]+$/g, ""));
}

function damerauLevenshtein(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  const rows = a.length + 1;
  const cols = b.length + 1;
  const dp: number[][] = Array.from({ length: rows }, () => new Array<number>(cols).fill(0));
  for (let i = 0; i < rows; i++) dp[i]![0] = i;
  for (let j = 0; j < cols; j++) dp[0]![j] = j;
  for (let i = 1; i < rows; i++) {
    let rowMin = maxDist + 1;
    for (let j = 1; j < cols; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(
        dp[i - 1]![j]! + 1,
        dp[i]![j - 1]! + 1,
        dp[i - 1]![j - 1]! + cost
      );
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, dp[i - 2]![j - 2]! + 1);
      }
      dp[i]![j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
  }
  return dp[a.length]![b.length]!;
}

export interface DriftedSummaryUrl {
  summaryUrl: string;
  bodyUrl: string;
  distance: number;
}

/**
 * 检测聊天摘要中是否存在与完整报告正文 URL 仅差 1–2 个字符（如手打错位）的漂移链接。
 */
export function findDriftedSummaryUrls(summary: string, fullMarkdown: string): DriftedSummaryUrl[] {
  const bodyUrls = [...new Set(extractHttpUrls(fullMarkdown))];
  const bodySet = new Set(bodyUrls);
  const summaryUrls = [...new Set(extractHttpUrls(summary))];
  const drifted: DriftedSummaryUrl[] = [];

  for (const sUrl of summaryUrls) {
    if (bodySet.has(sUrl)) continue;
    let sParsed: URL;
    try {
      sParsed = new URL(sUrl);
    } catch {
      continue;
    }
    let best: DriftedSummaryUrl | null = null;
    for (const bUrl of bodyUrls) {
      let bParsed: URL;
      try {
        bParsed = new URL(bUrl);
      } catch {
        continue;
      }
      if (sParsed.origin !== bParsed.origin) continue;
      const sTail = `${sParsed.pathname}${sParsed.search}${sParsed.hash}`;
      const bTail = `${bParsed.pathname}${bParsed.search}${bParsed.hash}`;
      if (sTail.length < 6 || bTail.length < 6) continue;
      const dist = damerauLevenshtein(sTail, bTail, 2);
      if (dist > 0 && dist <= 2 && (!best || dist < best.distance)) {
        best = { summaryUrl: sUrl, bodyUrl: bUrl, distance: dist };
      }
    }
    if (best) drifted.push(best);
  }

  return drifted;
}

export interface NormalizedExternalUrlRef {
  rawUrl: string;
  normalizedUrl: string;
  host: string;
  pathname: string;
}

const NON_REPO_TOP_LEVEL = new Set([
  "topics",
  "trending",
  "explore",
  "search",
  "orgs",
  "settings",
  "features",
  "sponsors",
  "marketplace",
  "pricing",
  "login",
  "signup",
  "about",
  "collections",
  "events"
]);

const CODE_FORGE_HOSTS = new Set(["github.com", "gitlab.com", "codeberg.org", "gitee.com"]);

const OVERSEAS_COMMUNITY_HOSTS = [
  "news.ycombinator.com",
  "lobste.rs",
  "discuss.huggingface.co",
  "reddit.com",
  "dev.to"
];

const CN_FORUM_HOSTS = [
  "v2ex.com",
  "nodeseek.com",
  "juejin.cn",
  "nowcoder.com",
  "newsmth.net",
  "mysmth.net",
  "52pojie.cn",
  "chongbuluo.com",
  "sspai.com",
  "solidot.org",
  "zhihu.com",
  "segmentfault.com",
  "rustcc.cn",
  "ruby-china.org",
  "cnblogs.com",
  "linux.do",
  "oschina.net"
];

function matchesDomainList(host: string, domains: string[]): boolean {
  const lower = host.toLowerCase();
  return domains.some((d) => lower === d || lower.endsWith(`.${d}`));
}

/**
 * 提取 Markdown 中所有规范化外部 HTTP(S) URL（去掉追踪参数与 `#fragment`，便于跨期去重比对）。
 */
export function extractNormalizedExternalUrls(markdown: string): NormalizedExternalUrlRef[] {
  const seen = new Set<string>();
  const refs: NormalizedExternalUrlRef[] = [];
  for (const rawUrl of extractHttpUrls(markdown)) {
    try {
      const normalized = normalizeExternalUrl(rawUrl);
      const parsed = new URL(normalized);
      parsed.hash = "";
      const key = parsed.toString();
      if (seen.has(key)) continue;
      seen.add(key);
      refs.push({
        rawUrl,
        normalizedUrl: key,
        host: parsed.hostname.toLowerCase(),
        pathname: parsed.pathname
      });
    } catch {
      // Ignore malformed URLs
    }
  }
  return refs;
}

/**
 * 将代码托管平台仓库链接规整为 `https://<host>/<owner>/<repo>` 以便 30 天开源去重。
 */
export function normalizeRepoUrlKey(rawUrl: string): string | null {
  try {
    const parsed = new URL(normalizeExternalUrl(rawUrl));
    const host = parsed.hostname.toLowerCase();
    if (!CODE_FORGE_HOSTS.has(host)) return null;
    const segments = parsed.pathname.split("/").filter(Boolean);
    if (segments.length < 2) return null;
    const owner = segments[0]!.toLowerCase();
    if (NON_REPO_TOP_LEVEL.has(owner)) return null;
    const repo = segments[1]!.replace(/\.git$/i, "").toLowerCase();
    if (!repo) return null;
    return `https://${host}/${owner}/${repo}`;
  } catch {
    return null;
  }
}

/**
 * 校验社区讨论板块是否包含对应开发者社区的真实原帖链接，避免退化为无链接导语或纯长文列表。
 */
export function checkCommunitySectionLinks(
  sectionKey: string,
  markdown: string
): { ok: true } | { ok: false; reason: string } {
  const key = sectionKey.toLowerCase();
  if (key !== "overseas_community" && key !== "cn_forums") {
    return { ok: true };
  }
  const urls = extractNormalizedExternalUrls(markdown);
  if (key === "overseas_community") {
    const hasCommunityLink = urls.some(
      (u) =>
        matchesDomainList(u.host, OVERSEAS_COMMUNITY_HOSTS) ||
        (u.host === "github.com" && /\/discussions(?:\/|$)/i.test(u.pathname))
    );
    if (!hasCommunityLink) {
      return {
        ok: false,
        reason:
          "overseas_community 章节必须包含至少 1 条海外开发者社区原帖链接（如 news.ycombinator.com、lobste.rs、discuss.huggingface.co、reddit.com 或 GitHub Discussions），不得退化为无链接泛评或纯长文列表。"
      };
    }
    return { ok: true };
  }

  const hasCnForumLink = urls.some((u) => matchesDomainList(u.host, CN_FORUM_HOSTS));
  if (!hasCnForumLink) {
    return {
      ok: false,
      reason:
        "cn_forums 章节必须包含至少 1 条国内开发者社区/论坛原帖链接（如 v2ex.com、nodeseek.com、juejin.cn、52pojie.cn、solidot.org、sspai.com、zhihu.com 等），不得无链凑数。"
    };
  }
  return { ok: true };
}

/**
 * 拦截 `follow_builders` / `benefits` 等可选板块在无内容或取数失败时被写成无链接空占位节。
 */
export function isEmptyPlaceholderSection(sectionKey: string, markdown: string): boolean {
  const key = sectionKey.toLowerCase();
  if (key !== "follow_builders" && key !== "benefits") {
    return false;
  }
  if (extractNormalizedExternalUrls(markdown).length > 0) {
    return false;
  }
  const body = markdown
    .split(/\r?\n/)
    .filter((line) => !/^#{1,6}\s+/.test(line.trim()))
    .join(" ")
    .replace(/\s+/g, " ")
    .trim();
  if (!body) return true;
  return (
    body.length < 240 &&
    /(?:未取得|取数失败|未能获取|无新增|暂无|没有新增|无合格|本节不以旧帖|不留空占位|未单列|无更新)/.test(body)
  );
}
