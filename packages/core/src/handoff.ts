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
