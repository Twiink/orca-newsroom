import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import type {
  BriefDocument,
  EditionDraftPayload,
  EditionId,
  OpenSourcePick,
  RankingBoardSnapshot,
  SourceDescriptor
} from "@orca-newsroom/contracts";
import {
  compareRankingSnapshots,
  isRankedBoard,
  normalizeNfc,
  normalizeReportTags,
  parseEditionId,
  parseMarkdownNote,
  resolveSafeVaultPath,
  sanitizeFilenameSegment,
  sha256Hex,
  stringifyMarkdownNote
} from "@orca-newsroom/core";

const VAULT_DIRECTORIES = [
  "00-首页",
  "01-每日资讯",
  "02-原始简报",
  "03-热门榜单",
  "04-事件追踪/人工智能",
  "04-事件追踪/软件开发",
  "04-事件追踪/开源项目",
  "04-事件追踪/科技商业",
  "04-事件追踪/网络安全",
  "04-事件追踪/全球经济",
  "04-事件追踪/政策法规",
  "04-事件追踪/全球要闻",
  "05-专题研究",
  "06-知识收藏/技术文章",
  "06-知识收藏/开源项目",
  "06-知识收藏/开发工具",
  "06-知识收藏/AI 工具",
  "06-知识收藏/技术教程",
  "06-知识收藏/值得关注的人",
  "99-模板"
] as const;

async function atomicWriteFile(targetPath: string, content: string): Promise<void> {
  await fs.mkdir(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.${randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, content, "utf8");
  await fs.rename(tmpPath, targetPath);
}

async function fileExists(targetPath: string): Promise<boolean> {
  try {
    await fs.access(targetPath);
    return true;
  } catch {
    return false;
  }
}

async function listVaultMarkdownFiles(rootDir: string, current = rootDir): Promise<string[]> {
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
      out.push(...(await listVaultMarkdownFiles(rootDir, full)));
    } else if (e.isFile() && e.name.endsWith(".md")) {
      out.push(normalizeNfc(path.relative(rootDir, full).split(path.sep).join("/")));
    }
  }
  return out;
}

export function reportPath(editionId: EditionId): string {
  const parsed = parseEditionId(editionId);
  const label = parsed.edition === "morning" ? "日报" : "晚报";
  return `01-每日资讯/${parsed.year}/${parsed.month}/${parsed.date} ${label}.md`;
}

// 读取时只取经过校验的原稿，避免把后加的私人批注投递到聊天。
function originalMarkdown(body: string, meta: Record<string, unknown>): string | null {
  const text = body.replace(/^\r?\n/, "");
  const length = meta["draft_length"];
  const candidates = typeof length === "number"
    ? [text.slice(0, length)]
    : [text, text.replace(/\n$/, "")];
  return candidates.find((s) => s.trim() && sha256Hex(s) === meta["content_sha256"]) ?? null;
}

function zonedDateAndHhmm(isoTimestamp: string, timeZone = "Asia/Shanghai"): { dateIso: string; hhmm: string } {
  const ms = Date.parse(isoTimestamp);
  if (!Number.isFinite(ms)) {
    const dateIso = isoTimestamp.slice(0, 10) || "2026-01-01";
    const hhmm = isoTimestamp.slice(11, 16).replace(":", "") || "0000";
    return { dateIso, hhmm };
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
  const dateIso = `${map.get("year")}-${map.get("month")}-${map.get("day")}`;
  const hour = map.get("hour") === "24" ? "00" : (map.get("hour") ?? "00");
  const minute = map.get("minute") ?? "00";
  return { dateIso, hhmm: `${hour}${minute}` };
}

export class VaultArchiver {
  constructor(private readonly vaultRoot: string) {}

  private async briefFileStatus(fullPath: string, brief: BriefDocument): Promise<"missing" | "same" | "other"> {
    let existingRaw: string;
    try {
      existingRaw = await fs.readFile(fullPath, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return "missing";
      throw error;
    }
    const parsed = parseMarkdownNote(existingRaw);
    if (
      parsed.frontmatter["kind"] === "brief" &&
      parsed.frontmatter["source"] === brief.source &&
      parsed.frontmatter["issue_id"] === brief.issueId &&
      Number(parsed.frontmatter["revision"]) === brief.revision
    ) {
      return "same";
    }
    return "other";
  }

  async readReport(editionId: EditionId) {
    const full = resolveSafeVaultPath(this.vaultRoot, reportPath(editionId));
    let raw: string;
    try {
      raw = await fs.readFile(full, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    const { body, frontmatter: meta } = parseMarkdownNote(raw);
    const revision = Number(meta["revision"]);
    if (meta["kind"] !== "report" || meta["edition_id"] !== editionId ||
        !Number.isSafeInteger(revision) || revision < 1 || typeof meta["content_sha256"] !== "string") {
      throw new Error(`${editionId} 已有文件元数据异常，已保留原件`);
    }
    return { raw, meta, body, revision, hash: meta["content_sha256"], markdown: originalMarkdown(body, meta) };
  }

  async recordDelivery(
    edition: { id: EditionId; revision: number; hash: string },
    mode: "summary" | "full",
    publishedAt: string
  ): Promise<void> {
    const report = await this.readReport(edition.id);
    if (!report || report.revision !== edition.revision || report.hash !== edition.hash) return;
    // 仅改归档器生成的三个属性，逐字保留正文、YAML 注释和个人批注。
    const header = report.raw.slice(0, report.raw.length - report.body.length)
      .replace(/^delivery_status: [^\r\n]*/m, "delivery_status: delivered")
      .replace(/^delivery_mode: [^\r\n]*/m, "delivery_mode: " + mode)
      .replace(/^published_at: [^\r\n]*/m, "published_at: " + publishedAt);
    const content = header + report.body;
    if (report.raw === content) return;
    const file = resolveSafeVaultPath(this.vaultRoot, reportPath(edition.id));
    if (await fs.readFile(file, "utf8") !== report.raw) {
      throw new Error(`${edition.id} 回填期间原件已变动，请重试`);
    }
    await atomicWriteFile(file, content);
  }

  /**
   * 初始化专用 Obsidian 仓库目录骨架，并从 preset 目录复制默认关注/偏好与模板（绝不覆盖已有手改文件）。
   */
  async initializeVault(presetDir?: string): Promise<{ createdDirs: number; copiedFiles: string[] }> {
    let createdDirs = 0;
    for (const dir of VAULT_DIRECTORIES) {
      const full = resolveSafeVaultPath(this.vaultRoot, dir);
      if (!(await fileExists(full))) {
        await fs.mkdir(full, { recursive: true });
        createdDirs += 1;
      }
    }

    const copiedFiles: string[] = [];
    if (presetDir) {
      const copyIfMissing = async (src: string, destRel: string) => {
        if (!(await fileExists(src))) return;
        const dest = resolveSafeVaultPath(this.vaultRoot, destRel);
        if (await fileExists(dest)) return;
        const content = await fs.readFile(src, "utf8");
        await atomicWriteFile(dest, content);
        copiedFiles.push(destRel);
      };

      await copyIfMissing(path.join(presetDir, "关注主题.md"), "00-首页/关注主题.md");
      await copyIfMissing(path.join(presetDir, "阅读偏好.md"), "00-首页/阅读偏好.md");

      const tplDir = path.join(presetDir, "templates");
      try {
        const templates = await fs.readdir(tplDir);
        for (const tpl of templates) {
          if (tpl.endsWith(".md")) {
            await copyIfMissing(path.join(tplDir, tpl), `99-模板/${tpl}`);
          }
        }
      } catch {
        // Optional templates folder
      }
    }

    // Ensure basic home navigation files exist without overwriting existing content
    const homeFiles: Array<{ rel: string; fm: Record<string, unknown>; body: string }> = [
      {
        rel: "00-首页/资讯中心.md",
        fm: { kind: "index", updated_at: new Date().toISOString() },
        body: "# 全球资讯中心\n\n## 浏览\n\n[[关注主题]] · [[阅读偏好]] · [[事件总览]] · [[信源目录]]\n"
      },
      {
        rel: "00-首页/事件总览.md",
        fm: { kind: "event_index", updated_at: new Date().toISOString() },
        body: "# 事件总览\n\n## 跟进中\n\n暂无正在跟进的事件。\n\n[[资讯中心|回到首页]]\n"
      },
      {
        rel: "00-首页/信源目录.md",
        fm: { kind: "sources", updated_at: new Date().toISOString() },
        body: "# 信源目录\n\n尚未同步信源状态。运行 `newsroom sync` 更新。\n"
      }
    ];

    for (const hf of homeFiles) {
      const dest = resolveSafeVaultPath(this.vaultRoot, hf.rel);
      if (!(await fileExists(dest))) {
        await atomicWriteFile(dest, stringifyMarkdownNote(hf.fm, hf.body));
        copiedFiles.push(hf.rel);
      }
    }

    return { createdDirs, copiedFiles };
  }

  /**
   * 按实际收件频道与期次原子归档原始简报，修订版独立命名不覆盖旧版，同分钟不同简报自动消歧防覆盖。
   */
  async archiveBrief(brief: BriefDocument, timeZone = "Asia/Shanghai"): Promise<{ relativePath: string }> {
    const { dateIso, hhmm } = zonedDateAndHhmm(brief.publishedAt ?? brief.receivedAt, timeZone);
    const [year = "2026", month = "01"] = dateIso.split("-");
    const safeSource = sanitizeFilenameSegment(brief.source, 32);
    const safeChannel = sanitizeFilenameSegment(brief.channel, 32);
    const revSuffix = brief.revision > 1 ? ` (修订${brief.revision})` : "";

    const candidates: string[] = [`${dateIso} ${hhmm} ${safeSource} ${safeChannel}${revSuffix}.md`];
    const trimmedTitle = brief.title.trim();
    if (trimmedTitle && trimmedTitle.length <= 32) {
      const safeTitle = sanitizeFilenameSegment(trimmedTitle, 32);
      if (safeTitle !== safeChannel) {
        candidates.push(`${dateIso} ${hhmm} ${safeSource} ${safeTitle}${revSuffix}.md`);
      }
    }
    const issueTag = sanitizeFilenameSegment(
      brief.issueId.replace(/^[a-z0-9-]+-/i, "").slice(0, 12) || sha256Hex(brief.issueId).slice(0, 8),
      16
    );
    candidates.push(`${dateIso} ${hhmm} ${safeSource} ${safeChannel} (${issueTag})${revSuffix}.md`);
    candidates.push(
      `${dateIso} ${hhmm} ${safeSource} ${safeChannel} (${sha256Hex(brief.issueId).slice(0, 12)})${revSuffix}.md`
    );

    let relativePath = `02-原始简报/${year}/${month}/${candidates[0]}`;
    let fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);
    for (const fileName of candidates) {
      const rel = `02-原始简报/${year}/${month}/${fileName}`;
      const full = resolveSafeVaultPath(this.vaultRoot, rel);
      const status = await this.briefFileStatus(full, brief);
      if (status !== "other") {
        relativePath = rel;
        fullPath = full;
        break;
      }
    }

    const content = stringifyMarkdownNote(
      {
        kind: "brief",
        date: dateIso,
        source: brief.source,
        channel: brief.channel,
        issue_id: brief.issueId,
        title: brief.title,
        published_at: brief.publishedAt ?? null,
        received_at: brief.receivedAt,
        revision: brief.revision,
        content_hash: brief.contentHash,
        tags: brief.tags.length > 0 ? brief.tags : ["资料/原始简报"]
      },
      brief.rawMarkdown
    );

    await atomicWriteFile(fullPath, content);
    return { relativePath };
  }

  /**
   * 按期次合并所有榜单为单篇合集笔记（早间榜单 / 晚间榜单），每榜一节；晚间自动计算同口径早晚差值。
   */
  async archiveRankingEdition(
    editionId: EditionId,
    snapshots: RankingBoardSnapshot[],
    previousSnapshots: RankingBoardSnapshot[] = []
  ): Promise<{ relativePath: string }> {
    const parsed = parseEditionId(editionId);
    const periodLabel = parsed.edition === "morning" ? "早间榜单" : "晚间榜单";
    const relativePath = `03-热门榜单/${parsed.year}/${parsed.month}/${parsed.date} ${periodLabel}.md`;
    const fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);

    const prevByBoard = new Map(previousSnapshots.map((s) => [s.boardId, s]));
    const successCount = snapshots.filter((s) => s.status === "ok").length;
    const failedCount = snapshots.length - successCount;
    const coverage =
      snapshots.length === 0
        ? "暂无启用榜单"
        : failedCount === 0
          ? "全部已启用榜单采集成功"
          : "部分缺失";

    const lines: string[] = [`# ${parsed.date} ${periodLabel}`, ""];
    if (parsed.edition === "evening") {
      lines.push(`对照 [[${parsed.date} 早间榜单|当日早间快照]]`, "");
    }
    if (snapshots.length > 0) {
      lines.push(snapshots.map((s) => `[[#${s.boardName}]]`).join(" · "), "");
    }

    for (const snap of snapshots) {
      lines.push(`## ${snap.boardName}`, "");
      const cacheLabel =
        snap.isCached === true ? "缓存命中" : snap.isCached === false ? "实时响应" : "缓存状态未知";
      const limitLabel = snap.upstreamLimit ? `上游上限 ${snap.upstreamLimit}` : "上游总数未知";
      lines.push(
        `${snap.boardKind} · ${snap.boardId} · ${snap.adapter} · ${snap.capturedAt} 采集`,
        `实收 ${snap.items.length} 条 · ${limitLabel} · ${cacheLabel} · 上游时间 ${snap.upstreamUpdatedAt ?? "未知"}`,
        ""
      );

      if (snap.status !== "ok") {
        lines.push(`采集失败：${snap.errorReason ?? "未知错误"}。上次成功：${snap.lastSuccessAt ?? "未知"}。`, "");
        continue;
      }

      const ranked = isRankedBoard(snap.boardKind);
      const prevSnap = ranked && parsed.edition === "evening" ? prevByBoard.get(snap.boardId) : undefined;
      const comparison = prevSnap ? compareRankingSnapshots(prevSnap, snap) : null;
      const diffById = new Map((comparison?.diffs ?? []).map((d) => [d.itemId, d]));

      if (comparison?.comparable) {
        lines.push("| 名次 | 条目 | 指标 | 早间名次 | 变化 |", "| ---: | --- | ---: | ---: | --- |");
        for (const item of snap.items) {
          const diff = diffById.get(item.itemId);
          const prevRankStr = diff?.previousRank !== null && diff?.previousRank !== undefined ? String(diff.previousRank) : "—";
          const changeStr =
            diff?.changeKind === "new"
              ? "早间榜内未见"
              : diff?.changeKind === "moved_up"
                ? `↑${diff.rankDelta}`
                : diff?.changeKind === "moved_down"
                  ? `↓${Math.abs(diff.rankDelta ?? 0)}`
                  : "持平";
          const safeTitle = item.title.replace(/\|/g, "\\|");
          lines.push(
            `| ${item.rank} | [${safeTitle}](${item.url}) | ${item.metricValue ?? "—"} | ${prevRankStr} | ${changeStr} |`
          );
        }
      } else {
        if (ranked) {
          lines.push("| 名次 | 条目 | 指标 |", "| ---: | --- | ---: |");
        } else {
          lines.push("| 顺序 | 条目 |", "| ---: | --- |");
        }
        for (const item of snap.items) {
          const safeTitle = item.title.replace(/\|/g, "\\|");
          const row = `| ${item.rank} | [${safeTitle}](${item.url}) |`;
          lines.push(ranked ? `${row} ${item.metricValue ?? "—"} |` : row);
        }
        if (comparison && !comparison.comparable) {
          lines.push("", `同口径对比不可用：${comparison.reason}`);
        }
      }
      lines.push("");
    }

    const content = stringifyMarkdownNote(
      {
        kind: "ranking",
        date: parsed.date,
        edition: parsed.edition,
        edition_id: editionId,
        snapshot_id: `ranking-${editionId.toLowerCase()}`,
        captured_at: snapshots[0]?.capturedAt ?? new Date().toISOString(),
        board_count: snapshots.length,
        success_count: successCount,
        failed_count: failedCount,
        coverage,
        tags: ["资料/热门榜单", parsed.edition === "morning" ? "时段/早间" : "时段/晚间"]
      },
      lines.join("\n")
    );

    await atomicWriteFile(fullPath, content);
    return { relativePath };
  }

  /**
   * 校验完整定稿并写入 `01-每日资讯/YYYY/MM/YYYY-MM-DD 日报|晚报.md`，同时更新首页导航。
   */
  async archiveEditionDraft(
    draft: EditionDraftPayload,
    options: {
      cutoffAt?: string;
      deliveryMode?: "full" | "summary" | "preview";
      deliveryStatus?: "pending" | "delivered" | "partial" | "failed" | "unknown";
      publishedAt?: string | null;
    } = {}
  ): Promise<{ relativePath: string; contentSha256: string; changed: boolean; stale?: boolean }> {
    const parsed = parseEditionId(draft.editionId);
    const computedHash = sha256Hex(draft.markdown);
    if (draft.contentSha256 !== computedHash) {
      throw new Error("Draft SHA-256 verification failed during archive");
    }

    if (!draft.completeMarker || !draft.markdown.trim() || !Number.isSafeInteger(draft.revision) || draft.revision < 1) {
      throw new Error("Invalid or incomplete draft");
    }
    const relativePath = reportPath(draft.editionId);
    const fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);
    const existing = await this.readReport(draft.editionId);
    if (existing && draft.revision <= existing.revision) {
      if (draft.revision === existing.revision && existing.hash !== computedHash) {
        throw new Error(`${draft.editionId} 同一修订号内容冲突，已保留原件`);
      }
      return { relativePath, contentSha256: existing.hash, changed: false, stale: draft.revision < existing.revision };
    }
    if (existing && !existing.markdown) {
      throw new Error(`${draft.editionId} 正文已被编辑，请合并修订后再同步，已保留原件`);
    }
    // 新版用明确的正文长度分开后续批注。旧版仅在能完整验证原稿时允许升级。
    const tail = existing ? existing.body.replace(/^\r?\n/, "").slice(existing.markdown!.length) : "";
    const header = stringifyMarkdownNote(
      {
        ...existing?.meta,
        kind: "report",
        date: parsed.date,
        edition: parsed.edition,
        edition_id: draft.editionId,
        cutoff_at: options.cutoffAt ?? draft.finalizedAt,
        finalized_at: draft.finalizedAt,
        published_at: options.publishedAt ?? null,
        delivery_mode: options.deliveryMode ?? "full",
        delivery_status: options.deliveryStatus ?? "pending",
        preference_revision: draft.preferenceRevision,
        revision: draft.revision,
        content_sha256: computedHash,
        draft_length: draft.markdown.length,
        tags: draft.tags?.length
          ? normalizeReportTags(
              [
                ...(Array.isArray(existing?.meta["tags"]) ? existing.meta["tags"].map(String) : []),
                ...draft.tags
              ],
              parsed.edition
            )
          : (existing?.meta["tags"] ?? [parsed.edition === "morning" ? "资料/日报" : "资料/晚报"])
      },
      ""
    ).trimEnd();
    const content = `${header}\n\n${draft.markdown}${tail || (draft.markdown.endsWith("\n") ? "" : "\n")}`;
    if (existing && await fs.readFile(fullPath, "utf8") !== existing.raw) {
      throw new Error(`${draft.editionId} 更新期间原件已变动，请重试`);
    }
    await atomicWriteFile(fullPath, content);
    await this.updateHomeIndex(parsed.date);
    return { relativePath, contentSha256: computedHash, changed: true };
  }

  /**
   * 自动沉淀每期精选开源项目到 `06-知识收藏/开源项目发现清单.md`，按仓库 URL 去重，最新置顶，保留 `## 我的备注`。
   */
  async appendOpenSourcePicks(
    editionId: EditionId,
    picks: OpenSourcePick[]
  ): Promise<{ relativePath: string; addedCount: number }> {
    const relativePath = "06-知识收藏/开源项目发现清单.md";
    if (picks.length === 0) {
      return { relativePath, addedCount: 0 };
    }
    const parsedEd = parseEditionId(editionId);
    const periodLabel = parsedEd.edition === "morning" ? "日报" : "晚报";
    const sourceLink = `[[${parsedEd.date} ${periodLabel}]]`;
    const fullPath = resolveSafeVaultPath(this.vaultRoot, relativePath);

    let existingRows: string[] = [];
    let userNotes = "（留给你标记已试用、待评估或已落地的开源项目）";
    const seenUrls = new Set<string>();

    try {
      const raw = await fs.readFile(fullPath, "utf8");
      const note = parseMarkdownNote(raw);
      const notesMatch = note.body.match(/##\s+我的备注\s*\r?\n([\s\S]*)$/);
      if (notesMatch?.[1]) {
        const cleanedNotes = notesMatch[1]
          .replace(/(?:\r?\n)*\[\[资讯中心\|回到首页\]\]\s*/g, "")
          .trim();
        if (cleanedNotes) {
          userNotes = cleanedNotes;
        }
      }
      const tableLines = note.body
        .split(/\r?\n/)
        .filter((line) => line.trim().startsWith("|") && !line.includes("| --- |") && !line.includes("| 日期 |"));
      for (const row of tableLines) {
        const urlMatch = row.match(/\]\((https?:\/\/[^)]+)\)/);
        if (urlMatch?.[1]) {
          seenUrls.add(urlMatch[1].trim().replace(/\/+$/, "").toLowerCase());
        }
        existingRows.push(row);
      }
    } catch {
      // First creation
    }

    const esc = (s: string) => s.replace(/\|/g, "\\|").replace(/\r?\n/g, " ").trim();
    const newRows: string[] = [];
    for (const pick of picks) {
      const normalizedUrl = pick.repoUrl.trim().replace(/\/+$/, "");
      const key = normalizedUrl.toLowerCase();
      if (!key || seenUrls.has(key)) continue;
      seenUrls.add(key);
      const meta = [pick.language, pick.stars].filter(Boolean).join(" · ") || "—";
      const categoryPrefix = pick.category ? `[${esc(pick.category)}] ` : "";
      newRows.push(
        `| ${parsedEd.date} | [${esc(pick.name)}](${normalizedUrl}) | ${esc(meta)} | ${categoryPrefix}${esc(pick.summary)} | ${sourceLink} |`
      );
    }

    if (newRows.length === 0 && (await fileExists(fullPath))) {
      return { relativePath, addedCount: 0 };
    }

    const body = [
      "# 开源项目发现清单",
      "",
      "按期次自动汇总每期精选开源项目（按仓库地址自动去重，最新置顶）。",
      "",
      "| 日期 | 项目 | 语言 / Stars | 定位与亮点 | 来源 |",
      "| --- | --- | --- | --- | --- |",
      ...newRows,
      ...existingRows,
      "",
      "## 我的备注",
      "",
      userNotes,
      "",
      "[[资讯中心|回到首页]]",
      ""
    ].join("\n");

    await atomicWriteFile(
      fullPath,
      stringifyMarkdownNote(
        {
          kind: "collection",
          updated_at: new Date().toISOString(),
          tags: ["资料/知识收藏", "主题/开源"]
        },
        body
      )
    );
    return { relativePath, addedCount: newRows.length };
  }

  async updateHomeIndex(dateYmd: string): Promise<void> {
    const homePath = resolveSafeVaultPath(this.vaultRoot, "00-首页/资讯中心.md");

    // 1. 扫描最近 7 天早晚报与榜单归档
    const reportDir = resolveSafeVaultPath(this.vaultRoot, "01-每日资讯");
    const rankingDir = resolveSafeVaultPath(this.vaultRoot, "03-热门榜单");
    const [reportFiles, rankingFiles] = await Promise.all([
      listVaultMarkdownFiles(reportDir),
      listVaultMarkdownFiles(rankingDir)
    ]);

    const dateMap = new Map<
      string,
      { am?: boolean; pm?: boolean; amRank?: boolean; pmRank?: boolean }
    >();
    const ensureDate = (d: string) => {
      let slot = dateMap.get(d);
      if (!slot) {
        slot = {};
        dateMap.set(d, slot);
      }
      return slot;
    };
    ensureDate(dateYmd);

    for (const rel of reportFiles) {
      const m = path.basename(rel).match(/^(\d{4}-\d{2}-\d{2}) (日报|晚报)\.md$/);
      if (!m) continue;
      const slot = ensureDate(m[1]!);
      if (m[2] === "日报") slot.am = true;
      if (m[2] === "晚报") slot.pm = true;
    }
    for (const rel of rankingFiles) {
      const m = path.basename(rel).match(/^(\d{4}-\d{2}-\d{2}) (早间榜单|晚间榜单)\.md$/);
      if (!m) continue;
      const slot = ensureDate(m[1]!);
      if (m[2] === "早间榜单") slot.amRank = true;
      if (m[2] === "晚间榜单") slot.pmRank = true;
    }

    const recentDates = [...dateMap.keys()].sort().reverse().slice(0, 7);
    const recentRows = recentDates.map((d) => {
      const s = dateMap.get(d)!;
      const amCell = s.am || d === dateYmd ? `[[${d} 日报|早报]]` : "—";
      const pmCell = s.pm || d === dateYmd ? `[[${d} 晚报|晚报]]` : "—";
      const amRankCell = s.amRank ? `[[${d} 早间榜单|早榜]]` : "—";
      const pmRankCell = s.pmRank ? `[[${d} 晚间榜单|晚榜]]` : "—";
      return `| ${d} | ${amCell} | ${pmCell} | ${amRankCell} · ${pmRankCell} |`;
    });

    // 2. 扫描当日活跃事件 Top 5（优先展示「跟进中」「待核实」，其次「已确认」）
    const eventsDir = resolveSafeVaultPath(this.vaultRoot, "04-事件追踪");
    const eventFiles = await listVaultMarkdownFiles(eventsDir);
    const statePriority: Record<string, number> = { 跟进中: 0, 待核实: 1, 已确认: 2 };
    const activeEvents: Array<{ priority: number; lastUpdate: string; line: string }> = [];
    for (const rel of eventFiles) {
      try {
        const raw = await fs.readFile(resolveSafeVaultPath(eventsDir, rel), "utf8");
        const parsed = parseMarkdownNote(raw);
        if (parsed.frontmatter["kind"] !== "event") continue;
        const state = String(parsed.frontmatter["state"] ?? "");
        const priority = statePriority[state];
        if (priority === undefined) continue;
        const lastUpdate = String(parsed.frontmatter["last_update"] ?? parsed.frontmatter["first_seen"] ?? "");
        const noteName = path.basename(rel, ".md");
        activeEvents.push({
          priority,
          lastUpdate,
          line: `- [[${noteName}]] · ${state}${lastUpdate ? `（${lastUpdate}）` : ""}`
        });
      } catch {
        // Ignore unreadable event files
      }
    }
    const topEvents = activeEvents
      .sort(
        (a, b) =>
          a.priority - b.priority ||
          b.lastUpdate.localeCompare(a.lastUpdate) ||
          b.line.localeCompare(a.line)
      )
      .slice(0, 5)
      .map((e) => e.line);

    // 3. 扫描当日原始简报快捷入口
    const [year = "2026", month = "01"] = dateYmd.split("-");
    const briefMonthDir = resolveSafeVaultPath(this.vaultRoot, `02-原始简报/${year}/${month}`);
    const briefFiles = (await listVaultMarkdownFiles(briefMonthDir))
      .filter((f) => path.basename(f).startsWith(`${dateYmd} `))
      .sort()
      .reverse();
    const seenBriefLabels = new Set<string>();
    const briefLinks: string[] = [];
    for (const rel of briefFiles) {
      const base = path.basename(rel, ".md");
      const m = base.match(/^\d{4}-\d{2}-\d{2} \d{4} (.+)$/);
      const label = m?.[1]?.replace(/^iDaily\s+/, "") ?? base;
      if (seenBriefLabels.has(label)) continue;
      seenBriefLabels.add(label);
      briefLinks.push(`[[02-原始简报/${year}/${month}/${base}|${label}]]`);
    }

    const lines = [
      "# 全球资讯中心",
      "",
      `## 今日直达（${dateYmd}）`,
      "",
      `[[${dateYmd} 日报|09:00 日报]] · [[${dateYmd} 晚报|21:00 晚报]]`,
      `[[${dateYmd} 早间榜单|早间榜单]] · [[${dateYmd} 晚间榜单|晚间榜单]]`,
      "",
      "## 最近 7 天归档",
      "",
      "| 日期 | 早报 | 晚报 | 榜单快照 |",
      "| --- | --- | --- | --- |",
      ...recentRows,
      ""
    ];

    if (topEvents.length > 0) {
      lines.push("## 活跃事件（最近更新）", "", ...topEvents, "", "[[事件总览|查看全部事件 →]]", "");
    }

    if (briefLinks.length > 0) {
      lines.push(`## 今日原始简报（${dateYmd}）`, "", briefLinks.join(" · "), "");
    }

    lines.push(
      "## 浏览",
      "",
      "[[关注主题]] · [[阅读偏好]] · [[事件总览]] · [[开源项目发现清单]] · [[信源目录]]",
      ""
    );

    await atomicWriteFile(
      homePath,
      stringifyMarkdownNote({ kind: "index", updated_at: new Date().toISOString() }, lines.join("\n"))
    );
  }

  async updateSourcesIndex(sources: SourceDescriptor[]): Promise<void> {
    const targetPath = resolveSafeVaultPath(this.vaultRoot, "00-首页/信源目录.md");
    const lines = [
      "# 信源目录",
      "",
      "| 来源 | 适配器 | 类型 | 状态 | 最近成功 |",
      "| --- | --- | --- | --- | --- |"
    ];
    for (const src of sources) {
      const status = !src.enabled ? "已停用" : src.lastError ? `异常：${src.lastError}` : "正常";
      lines.push(
        `| ${src.name.replace(/\|/g, "\\|")} | ${src.adapter} | ${src.kind} | ${status.replace(/\|/g, "\\|")} | ${src.lastSuccessAt ?? "未知"} |`
      );
    }
    lines.push("", "[[资讯中心|回到首页]]", "");
    await atomicWriteFile(
      targetPath,
      stringifyMarkdownNote({ kind: "sources", updated_at: new Date().toISOString() }, lines.join("\n"))
    );
  }
}
