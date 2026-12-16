import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { EditionId } from "@orca-newsroom/contracts";
import { parseEditionId, sha256Hex } from "./edition.js";

export type BreakingDecision = {
  candidateKey: string;
  factHash: string;
  action: "dismiss" | "publish";
  eventId: string;
  summary: string;
  evidenceUrls: string[];
};

export interface PendingWork {
  missing: EditionId[];
  chat: string[];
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
