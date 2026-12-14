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
