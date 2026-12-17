import fs from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { NoteKind } from "@orca-newsroom/contracts";
import { detectNoteKind, parseMarkdownNote } from "./frontmatter.js";
import { normalizeNfc, resolveSafeVaultPath } from "./paths.js";

export interface IndexedNoteHit {
  relativePath: string;
  kind: NoteKind | null;
  title: string;
  editionId: string | null;
  eventId: string | null;
  itemKey: string | null;
  tags: string[];
  snippet: string;
  updatedAt: string;
}

export interface SearchArchiveOptions {
  query?: string;
  kind?: NoteKind;
  pathPrefix?: string;
  editionId?: string;
  eventId?: string;
  limit?: number;
}

function extractTitle(body: string, relativePath: string): string {
  const match = body.match(/^#\s+(.+)$/m);
  if (match?.[1]) {
    return match[1].trim();
  }
  return path.basename(relativePath, ".md");
}

function extractTags(frontmatter: Record<string, unknown>, body: string): string[] {
  const set = new Set<string>();
  const fmTags = frontmatter["tags"];
  if (Array.isArray(fmTags)) {
    for (const t of fmTags) {
      if (typeof t === "string" && t.trim()) {
        set.add(t.replace(/^#/, "").trim());
      }
    }
  }
  const inlineMatches = body.match(/#[\p{L}\p{N}_/-]+/gu) ?? [];
  for (const m of inlineMatches) {
    set.add(m.slice(1));
  }
  return [...set];
}

function makeSnippet(body: string, query?: string): string {
  const plain = body.replace(/\r?\n+/g, " ").replace(/\s+/g, " ").trim();
  if (!query?.trim()) {
    return plain.slice(0, 220);
  }
  const idx = plain.toLowerCase().indexOf(query.trim().toLowerCase());
  if (idx === -1) {
    return plain.slice(0, 220);
  }
  const start = Math.max(0, idx - 60);
  const end = Math.min(plain.length, idx + query.length + 140);
  return `${start > 0 ? "…" : ""}${plain.slice(start, end)}${end < plain.length ? "…" : ""}`;
}

async function walkMarkdownFiles(rootDir: string, currentDir = rootDir): Promise<string[]> {
  const entries = await fs.readdir(currentDir, { withFileTypes: true });
  const results: string[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") || entry.name === "node_modules") {
      continue;
    }
    const fullPath = path.join(currentDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await walkMarkdownFiles(rootDir, fullPath)));
    } else if (entry.isFile() && entry.name.endsWith(".md")) {
      const rel = normalizeNfc(path.relative(rootDir, fullPath).split(path.sep).join("/"));
      results.push(rel);
    }
  }

  return results;
}

/**
 * 纯可重建的本地 Obsidian 检索缓存（基于 Node 内置 node:sqlite + FTS5）。
 * 存放在仓库外应用数据目录；换机或丢失后调用 rebuildFromVault() 即可完整重建。
 */
export class VaultFtsIndex {
  private readonly db: DatabaseSync;

  constructor(sqlitePath: string) {
    this.db = new DatabaseSync(sqlitePath);
    this.configurePragmas();
    this.initSchema();
  }

  private configurePragmas(): void {
    try {
      this.db.exec("PRAGMA busy_timeout = 5000;");
    } catch {
      // Ignore if unsupported
    }
    try {
      this.db.exec("PRAGMA journal_mode = WAL;");
    } catch {
      // Ignore for :memory: or read-only environments
    }
  }

  private initSchema(): void {
    const existing = this.db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('notes', 'notes_fts')"
      )
      .all() as Array<{ name?: string }>;
    if (existing.length >= 2) {
      return;
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS notes (
        relative_path TEXT PRIMARY KEY,
        kind TEXT,
        title TEXT NOT NULL,
        edition_id TEXT,
        event_id TEXT,
        item_key TEXT,
        tags_json TEXT NOT NULL,
        body TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
        relative_path UNINDEXED,
        title,
        tags,
        body,
        tokenize = 'unicode61'
      );
    `);
  }

  close(): void {
    this.db.close();
  }

  async rebuildFromVault(vaultRoot: string): Promise<{ indexedCount: number }> {
    const resolvedRoot = path.resolve(normalizeNfc(vaultRoot));
    const files = await walkMarkdownFiles(resolvedRoot);

    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.exec("DELETE FROM notes; DELETE FROM notes_fts;");
      const insertNote = this.db.prepare(`
        INSERT INTO notes (
          relative_path, kind, title, edition_id, event_id, item_key, tags_json, body, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertFts = this.db.prepare(`
        INSERT INTO notes_fts (relative_path, title, tags, body) VALUES (?, ?, ?, ?)
      `);

      for (const rel of files) {
        const full = resolveSafeVaultPath(resolvedRoot, rel);
        const [raw, stat] = await Promise.all([fs.readFile(full, "utf8"), fs.stat(full)]);
        const parsed = parseMarkdownNote(raw);
        const kind = detectNoteKind(parsed.frontmatter);
        const title = extractTitle(parsed.body, rel);
        const editionId =
          typeof parsed.frontmatter["edition_id"] === "string"
            ? parsed.frontmatter["edition_id"]
            : null;
        const eventId =
          typeof parsed.frontmatter["event_id"] === "string" ? parsed.frontmatter["event_id"] : null;
        const itemKey =
          typeof parsed.frontmatter["item_key"] === "string" ? parsed.frontmatter["item_key"] : null;
        const tags = extractTags(parsed.frontmatter, parsed.body);
        const updatedAt = stat.mtime.toISOString();

        insertNote.run(
          rel,
          kind,
          title,
          editionId,
          eventId,
          itemKey,
          JSON.stringify(tags),
          parsed.body,
          updatedAt
        );
        insertFts.run(rel, title, tags.join(" "), parsed.body);
      }
      this.db.exec("COMMIT");
    } catch (err) {
      this.db.exec("ROLLBACK");
      throw err;
    }

    return { indexedCount: files.length };
  }

  search(options: SearchArchiveOptions = {}): IndexedNoteHit[] {
    const limit = Math.min(Math.max(options.limit ?? 20, 1), 100);
    const conditions: string[] = [];
    const params: Array<string | number> = [];

    if (options.kind) {
      conditions.push("n.kind = ?");
      params.push(options.kind);
    }
    if (options.pathPrefix) {
      conditions.push("n.relative_path LIKE ?");
      params.push(`${normalizeNfc(options.pathPrefix)}%`);
    }
    if (options.editionId) {
      conditions.push("n.edition_id = ?");
      params.push(options.editionId);
    }
    if (options.eventId) {
      conditions.push("n.event_id = ?");
      params.push(options.eventId);
    }

    const queryText = options.query?.trim();
    let rows: Array<Record<string, unknown>> = [];

    // 优先使用 FTS5 词元匹配（针对英文/技术标识符极快），若为空或含中文短词则自动回退精确子串匹配确保中文召回
    if (queryText) {
      const ftsTokens = queryText
        .split(/\s+/)
        .filter(Boolean)
        .map((tok) => `"${tok.replace(/"/g, '""')}"`)
        .join(" AND ");
      const ftsWhere = [...conditions, "notes_fts MATCH ?"].join(" AND ");
      try {
        rows = this.db
          .prepare(
            `SELECT n.relative_path, n.kind, n.title, n.edition_id, n.event_id, n.item_key, n.tags_json, n.body, n.updated_at
             FROM notes n
             JOIN notes_fts ON n.relative_path = notes_fts.relative_path
             WHERE ${ftsWhere}
             ORDER BY bm25(notes_fts)
             LIMIT ?`
          )
          .all(...params, ftsTokens, limit) as Array<Record<string, unknown>>;
      } catch {
        rows = [];
      }

      if (rows.length === 0) {
        const likePattern = `%${queryText}%`;
        const likeWhere = [
          ...conditions,
          "(n.title LIKE ? OR n.body LIKE ? OR n.tags_json LIKE ? OR n.relative_path LIKE ?)"
        ].join(" AND ");
        rows = this.db
          .prepare(
            `SELECT n.relative_path, n.kind, n.title, n.edition_id, n.event_id, n.item_key, n.tags_json, n.body, n.updated_at
             FROM notes n
             WHERE ${likeWhere}
             ORDER BY n.updated_at DESC
             LIMIT ?`
          )
          .all(...params, likePattern, likePattern, likePattern, likePattern, limit) as Array<
          Record<string, unknown>
        >;
      }
    } else {
      const whereClause = conditions.length > 0 ? `WHERE ${conditions.join(" AND ")}` : "";
      rows = this.db
        .prepare(
          `SELECT n.relative_path, n.kind, n.title, n.edition_id, n.event_id, n.item_key, n.tags_json, n.body, n.updated_at
           FROM notes n
           ${whereClause}
           ORDER BY n.updated_at DESC
           LIMIT ?`
        )
        .all(...params, limit) as Array<Record<string, unknown>>;
    }

    return rows.map((row) => ({
      relativePath: String(row["relative_path"]),
      kind: (row["kind"] as NoteKind | null) ?? null,
      title: String(row["title"]),
      editionId: (row["edition_id"] as string | null) ?? null,
      eventId: (row["event_id"] as string | null) ?? null,
      itemKey: (row["item_key"] as string | null) ?? null,
      tags: JSON.parse(String(row["tags_json"] ?? "[]")) as string[],
      snippet: makeSnippet(String(row["body"] ?? ""), queryText),
      updatedAt: String(row["updated_at"])
    }));
  }
}
