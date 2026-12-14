import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import type { EditionId } from "@orca-newsroom/contracts";
import { sha256Hex } from "./edition.js";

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
