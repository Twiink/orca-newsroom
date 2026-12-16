import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type { EditionId, EventLifecycleState } from "@orca-newsroom/contracts";
import {
  normalizeEventId,
  normalizeNfc,
  parseEditionId,
  parseMarkdownNote,
  resolveSafeVaultPath,
  sanitizeFilenameSegment,
  sha256Hex,
  stringifyMarkdownNote
} from "@orca-newsroom/core";

export interface EventProgressInput {
  eventId: string;
  title: string;
  primaryTopic: string;
  state: EventLifecycleState;
  summary: string;
  evidenceUrls: string[];
  editionId?: EditionId;
  occurredAt?: string;
}

const TOPIC_TO_DIR: Record<string, string> = {
  人工智能: "人工智能",
  AI: "人工智能",
  ai: "人工智能",
  大模型: "人工智能",
  智能体: "人工智能",
  Agent: "人工智能",
  agent: "人工智能",
  开发: "软件开发",
  软件开发: "软件开发",
  开发工具: "软件开发",
  工程: "软件开发",
  基础设施: "软件开发",
  后端: "软件开发",
  前端: "软件开发",
  编程语言: "软件开发",
  开源: "开源项目",
  开源项目: "开源项目",
  科技: "科技商业",
  科技商业: "科技商业",
  商业: "科技商业",
  半导体: "科技商业",
  芯片: "科技商业",
  硬件: "科技商业",
  安全: "网络安全",
  网络安全: "网络安全",
  信息安全: "网络安全",
  安全漏洞: "网络安全",
  漏洞: "网络安全",
  财经: "全球经济",
  全球经济: "全球经济",
  经济: "全球经济",
  金融: "全球经济",
  宏观: "全球经济",
  宏观经济: "全球经济",
  政务: "政策法规",
  政策: "政策法规",
  政策法规: "政策法规",
  法规: "政策法规",
  监管: "政策法规",
  民生: "政策法规",
  全球要闻: "全球要闻",
  国际: "全球要闻",
  国际局势: "全球要闻",
  公共事件: "全球要闻"
};

export function resolveEventTopicDir(primaryTopic: string): string {
  const cleaned = primaryTopic.trim().replace(/^#?主题\//, "").trim();
  if (!cleaned) return "全球要闻";
  const exact = TOPIC_TO_DIR[cleaned] ?? TOPIC_TO_DIR[cleaned.toLowerCase()];
  if (exact) return exact;
  if (/安全|漏洞|攻击|勒索/.test(cleaned)) return "网络安全";
  if (/政策|政务|法规|监管|民生/.test(cleaned)) return "政策法规";
  if (/人工智能|\bAI\b|大模型|智能体/i.test(cleaned)) return "人工智能";
  if (/开源/.test(cleaned)) return "开源项目";
  if (/开发|工程|基础设施|工具|编程/.test(cleaned)) return "软件开发";
  if (/财经|经济|金融|宏观|市场/.test(cleaned)) return "全球经济";
  if (/科技|商业|芯片|半导体/.test(cleaned)) return "科技商业";
  return "全球要闻";
}

async function atomicWrite(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.${randomUUID()}.tmp`;
  await fs.writeFile(tmp, content, "utf8");
  await fs.rename(tmp, targetPath);
}

async function listMarkdownRecursive(rootDir: string, current = rootDir): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = path.join(current, e.name);
    if (e.isDirectory()) {
      out.push(...(await listMarkdownRecursive(rootDir, full)));
    } else if (e.isFile() && e.name.endsWith(".md")) {
      out.push(normalizeNfc(path.relative(rootDir, full).split(path.sep).join("/")));
    }
  }
  return out;
}

function extractUserNotesSection(body: string): string {
  const match = body.match(/##\s+我的笔记\s*\r?\n([\s\S]*)$/);
  return match?.[1] ? match[1].trim() : "（留给你补充个人观察）";
}

function extractTimelineBody(body: string): string {
  const match = body.match(/##\s+事件时间线\s*\r?\n([\s\S]*?)(?=\r?\n##\s+|$)/);
  return match?.[1] ? match[1].trim() : "";
}

function zonedDateAndTime(
  isoTimestamp: string,
  timeZone = "Asia/Shanghai"
): { dateYmd: string; timeHm: string } {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) {
    const dateYmd = isoTimestamp.slice(0, 10) || "2026-01-01";
    const timeHm = isoTimestamp.slice(11, 16) || "00:00";
    return { dateYmd, timeHm };
  }
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(new Date(ms));
  const map = new Map(parts.map((p) => [p.type, p.value]));
  const dateYmd = `${map.get("year")}-${map.get("month")}-${map.get("day")}`;
  const hour = map.get("hour") === "24" ? "00" : (map.get("hour") ?? "00");
  const minute = map.get("minute") ?? "00";
  return { dateYmd, timeHm: `${hour}:${minute}` };
}

export class EventTimelineManager {
  constructor(
    private readonly vaultRoot: string,
    private readonly timeZone = "Asia/Shanghai"
  ) {}

  private async findExistingEventPath(eventId: string): Promise<string | null> {
    const targetId = normalizeEventId(eventId);
    const eventsRoot = resolveSafeVaultPath(this.vaultRoot, "04-事件追踪");
    const relFiles = await listMarkdownRecursive(eventsRoot);
    for (const rel of relFiles) {
      const full = resolveSafeVaultPath(eventsRoot, rel);
      const raw = await fs.readFile(full, "utf8");
      const parsed = parseMarkdownNote(raw);
      const stored = parsed.frontmatter["event_id"];
      if (typeof stored === "string" && normalizeEventId(stored) === targetId) {
        return `04-事件追踪/${rel}`;
      }
    }
    return null;
  }

  /**
   * 自动把超过 staleDays 天无更新的活跃事件流转为 `已归档`，避免事件总览无限膨胀。
   */
  async archiveStaleEvents(now = new Date(), staleDays = 14): Promise<number> {
    const eventsRoot = resolveSafeVaultPath(this.vaultRoot, "04-事件追踪");
    const relFiles = await listMarkdownRecursive(eventsRoot);
    const cutoffMs = now.getTime() - staleDays * 24 * 60 * 60 * 1000;
    let archivedCount = 0;

    for (const rel of relFiles) {
      const full = resolveSafeVaultPath(eventsRoot, rel);
      const raw = await fs.readFile(full, "utf8");
      const parsed = parseMarkdownNote(raw);
      if (parsed.frontmatter["kind"] !== "event") continue;
      const state = String(parsed.frontmatter["state"] ?? "");
      if (state !== "待核实" && state !== "已确认" && state !== "跟进中") continue;
      const lastUpdate = String(parsed.frontmatter["last_update"] ?? parsed.frontmatter["first_seen"] ?? "");
      const parsedMs = Date.parse(`${lastUpdate}T00:00:00Z`);
      if (!Number.isFinite(parsedMs) || parsedMs > cutoffMs) continue;

      const updatedFm: Record<string, unknown> = {
        ...parsed.frontmatter,
        event_id: typeof parsed.frontmatter["event_id"] === "string"
          ? normalizeEventId(parsed.frontmatter["event_id"])
          : parsed.frontmatter["event_id"],
        state: "已归档"
      };
      await atomicWrite(full, stringifyMarkdownNote(updatedFm, parsed.body.replace(/^\r?\n/, "")));
      archivedCount += 1;
    }

    if (archivedCount > 0) {
      await this.rebuildEventOverview();
    }
    return archivedCount;
  }

  /**
   * 按稳定 event_id 建立或追加事件时间线：
   * - 同节点按证据+摘要指纹幂等去重；
   * - 始终完整保留人工维护的 `## 我的笔记` 区域；
   * - 同步刷新 `00-首页/事件总览.md`。
   */
  async upsertEventProgress(
    input: EventProgressInput
  ): Promise<{ relativePath: string; created: boolean; appended: boolean }> {
    const normalizedId = normalizeEventId(input.eventId);
    const existingRel = await this.findExistingEventPath(normalizedId);
    const nowIso = input.occurredAt ?? new Date().toISOString();
    const { dateYmd, timeHm } = zonedDateAndTime(nowIso, this.timeZone);

    const nodeFingerprint = sha256Hex(
      `${input.summary.trim()}|${[...input.evidenceUrls].sort().join(",")}`
    ).slice(0, 10);

    const evidenceLinks = input.evidenceUrls.map((u, idx) => `[证据 ${idx + 1}](${u})`).join(" · ");
    let reportLink = "";
    if (input.editionId) {
      const parsedEd = parseEditionId(input.editionId);
      const label = parsedEd.edition === "morning" ? "日报" : "晚报";
      reportLink = `[[${parsedEd.date} ${label}#^${normalizedId}|当期报道]]`;
    }
    const metaLinks = [evidenceLinks, reportLink].filter(Boolean).join(" · ");
    const nodeLines = [
      `### ${dateYmd} ${timeHm} · ${input.state}`,
      "",
      `${input.summary.trim()} <!-- node:${nodeFingerprint} -->`
    ];
    if (metaLinks) {
      nodeLines.push(metaLinks);
    }
    const nodeBlock = nodeLines.join("\n");

    let relativePath: string;
    let created = false;
    let appended = true;

    if (existingRel) {
      relativePath = existingRel;
      const fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);
      const existingRaw = await fs.readFile(fullPath, "utf8");
      const parsed = parseMarkdownNote(existingRaw);

      const userNotes = extractUserNotesSection(parsed.body);
      const existingTimeline = extractTimelineBody(parsed.body);
      const alreadyHasNode = existingTimeline.includes(`<!-- node:${nodeFingerprint} -->`);
      appended = !alreadyHasNode;

      const mergedTimeline = alreadyHasNode
        ? existingTimeline
        : existingTimeline
          ? `${existingTimeline}\n\n${nodeBlock}`
          : nodeBlock;

      const updatedFm: Record<string, unknown> = {
        ...parsed.frontmatter,
        kind: "event",
        event_id: normalizedId,
        last_update: dateYmd,
        state: input.state,
        primary_topic: parsed.frontmatter["primary_topic"] ?? input.primaryTopic
      };

      const body = [
        `# ${input.title}`,
        "",
        "## 当前结论",
        "",
        input.summary.trim(),
        "",
        "## 事件时间线",
        "",
        mergedTimeline,
        "",
        "## 我的笔记",
        "",
        userNotes,
        ""
      ].join("\n");

      await atomicWrite(fullPath, stringifyMarkdownNote(updatedFm, body));
    } else {
      created = true;
      const dirName = resolveEventTopicDir(input.primaryTopic);
      const fileName = `${dateYmd} ${sanitizeFilenameSegment(input.title, 80)}.md`;
      relativePath = `04-事件追踪/${dirName}/${fileName}`;
      const fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);

      const fm: Record<string, unknown> = {
        kind: "event",
        event_id: normalizedId,
        first_seen: dateYmd,
        last_update: dateYmd,
        state: input.state,
        primary_topic: input.primaryTopic,
        tags: ["资料/事件追踪", `主题/${input.primaryTopic}`]
      };

      const body = [
        `# ${input.title}`,
        "",
        "## 当前结论",
        "",
        input.summary.trim(),
        "",
        "## 事件时间线",
        "",
        nodeBlock,
        "",
        "## 我的笔记",
        "",
        "（留给你补充个人观察）",
        ""
      ].join("\n");

      await atomicWrite(fullPath, stringifyMarkdownNote(fm, body));
    }

    await this.rebuildEventOverview();
    return { relativePath, created, appended };
  }

  async rebuildEventOverview(): Promise<void> {
    const eventsRoot = resolveSafeVaultPath(this.vaultRoot, "04-事件追踪");
    const relFiles = await listMarkdownRecursive(eventsRoot);

    interface OverviewEntry {
      lastUpdate: string;
      noteName: string;
      line: string;
    }

    const ongoingEntries: OverviewEntry[] = [];
    const confirmedEntries: OverviewEntry[] = [];
    const closedEntries: OverviewEntry[] = [];

    for (const rel of relFiles) {
      const full = resolveSafeVaultPath(eventsRoot, rel);
      const raw = await fs.readFile(full, "utf8");
      const parsed = parseMarkdownNote(raw);
      if (parsed.frontmatter["kind"] !== "event") continue;

      const state = String(parsed.frontmatter["state"] ?? "跟进中");
      const lastUpdate = String(parsed.frontmatter["last_update"] ?? parsed.frontmatter["first_seen"] ?? "");
      const noteName = path.basename(rel, ".md");
      const conclusionMatch = parsed.body.match(/##\s+当前结论\s*\r?\n+([^\n]+)/);
      const summary = conclusionMatch?.[1]?.trim() ?? "";

      const entry: OverviewEntry = {
        lastUpdate,
        noteName,
        line: `- [[${noteName}]] · ${state}${lastUpdate ? `（${lastUpdate}）` : ""}${summary ? `：${summary}` : ""}`
      };
      if (state === "跟进中" || state === "待核实") {
        ongoingEntries.push(entry);
      } else if (state === "已确认") {
        confirmedEntries.push(entry);
      } else {
        closedEntries.push(entry);
      }
    }

    const sortEntries = (entries: OverviewEntry[]) =>
      entries
        .sort((a, b) => b.lastUpdate.localeCompare(a.lastUpdate) || b.noteName.localeCompare(a.noteName))
        .map((e) => e.line);

    const ongoingLines = sortEntries(ongoingEntries);
    const confirmedLines = sortEntries(confirmedEntries);
    const closedLines = sortEntries(closedEntries);

    const overviewBody = [
      "# 事件总览",
      "",
      "## 持续跟进中",
      "",
      ...(ongoingLines.length > 0 ? ongoingLines : ["当前暂无持续跟进的事件。"]),
      "",
      "## 近期已确认",
      "",
      ...(confirmedLines.length > 0 ? confirmedLines : ["暂无记录。"]),
      "",
      "## 已落地、已更正与已归档",
      "",
      ...(closedLines.length > 0 ? closedLines : ["暂无记录。"]),
      "",
      "[[资讯中心|回到首页]]",
      ""
    ].join("\n");

    const overviewPath = resolveSafeVaultPath(this.vaultRoot, "00-首页/事件总览.md");
    await atomicWrite(
      overviewPath,
      stringifyMarkdownNote(
        { kind: "event_index", updated_at: new Date().toISOString() },
        overviewBody
      )
    );
  }
}
