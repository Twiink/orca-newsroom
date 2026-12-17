import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { Handoff, StagingQueue, stringifyMarkdownNote } from "@orca-newsroom/core";
import {
  ALL_MCP_TOOL_NAMES,
  CONTROLLED_HANDOFF_TOOL_NAMES,
  createNewsroomMcpServer,
  READONLY_TOOL_NAMES
} from "../src/server.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe("newsroom-mcp tool contract & security boundaries", () => {
  it("lists active feeds and distinguishes frozen headlines, preview evidence and full-text searches", async () => {
    const requests: URL[] = [];
    const serverClient = new NewsroomServerClient({
      baseUrl: "https://example.invalid",
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        requests.push(url);
        if (url.pathname.endsWith("/sources")) return Response.json({ sources: [
          { id: "miniflux:9", enabled: false, kind: "rss" }, { id: "miniflux:208", enabled: true, kind: "rss" }
        ] });
        return Response.json({ total: 11, items: [{ id: "1", sourceId: "miniflux:208", sourceAdapter: "miniflux",
          title: "Go update", freshness: "new", summary: "details", evidence: [{ id: "2" }] }] });
      }
    });
    const server = createNewsroomMcpServer({ serverClient, dataDir: await makeTempDir("newsroom-mcp-edition-") });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(right), client.connect(left)]);
    const call = async (name: string, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      expect(result.isError).toBeFalsy();
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    };
    try {
      expect(await call("list_sources", { kind: "rss" })).toMatchObject({ count: 1, sources: [{ id: "miniflux:208" }] });
      const page = await call("search_articles", { edition_id: "2026-12-14-PM", section: "development",
        query: "Go", source_id: "miniflux:208", limit: 10, offset: 10, headlines_only: true });
      expect(requests[1]?.pathname).toBe("/api/v1/editorial");
      expect(Object.fromEntries(requests[1]!.searchParams)).toEqual({ editionId: "2026-12-14-PM", section: "development",
        q: "Go", sourceId: "miniflux:208", limit: "10", offset: "10" });
      expect(page).toEqual({ total: 11, items: [{ id: "1", sourceAdapter: "miniflux", sourceId: "miniflux:208",
        title: "Go update", freshness: "new", evidenceCount: 1 }] });
      const window = { since: "2026-12-14T08:45:00+08:00", until: "2026-12-14T20:45:00+08:00" };
      expect((await call("search_articles", { editorial: true, ...window })).items[0].evidence).toHaveLength(1);
      expect(requests[2]?.pathname).toBe("/api/v1/editorial");
      expect(Object.fromEntries(requests[2]!.searchParams)).toEqual(window);
      await call("search_articles", { query: "Go" });
      expect(requests[3]?.pathname).toBe("/api/v1/articles");
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("paginates get_briefs and filters by edition_id and headlines_only", async () => {
    const requests: URL[] = [];
    const serverClient = new NewsroomServerClient({
      baseUrl: "https://example.invalid",
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        requests.push(url);
        if (url.pathname.endsWith("/editions/2026-12-14-PM")) {
          return Response.json({
            editionId: "2026-12-14-PM",
            manifest: {
              windowStart: "2026-12-14T00:45:00.000Z",
              windowEnd: "2026-12-14T12:45:00.000Z",
              briefIssueIds: ["idaily-dev"]
            }
          });
        }
        return Response.json({
          briefs: [
            {
              source: "iDaily", channel: "开发", issueId: "idaily-dev", revision: 1, title: "开发",
              publishedAt: null, receivedAt: "2026-12-14T10:09:25.000Z", contentHash: "h1",
              rawMarkdown: "# 开发\n\n- 重点条目", tags: [], syncedAt: null
            },
            {
              source: "iDaily", channel: "娱乐", issueId: "idaily-other", revision: 1, title: "娱乐",
              publishedAt: null, receivedAt: "2026-12-14T10:08:38.000Z", contentHash: "h2",
              rawMarkdown: "# 娱乐\n\n- 忽略", tags: [], syncedAt: null
            }
          ],
          count: 2,
          hasMore: true,
          nextOffset: 50
        });
      }
    });
    const server = createNewsroomMcpServer({ serverClient, dataDir: await makeTempDir("newsroom-mcp-briefs-") });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(right), client.connect(left)]);
    try {
      const res = await client.callTool({
        name: "get_briefs",
        arguments: { edition_id: "2026-12-14-PM", headlines_only: true, limit: 100, offset: 0 }
      });
      expect(res.isError).toBeFalsy();
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text);
      expect(body).toMatchObject({
        count: 1,
        hasMore: true,
        nextOffset: 50,
        briefs: [{ issueId: "idaily-dev", summary: "# 开发 - 重点条目" }]
      });
      expect(body.briefs[0].rawMarkdown).toBeUndefined();
      expect(requests[1]?.pathname).toBe("/api/v1/briefs");
      expect(Object.fromEntries(requests[1]!.searchParams)).toEqual({
        since: "2026-12-14T00:45:00.000Z",
        until: "2026-12-14T12:45:00.000Z",
        limit: "100",
        offset: "0"
      });
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("shares the CLI config, stages verified candidates and suppresses duplicate chat copies", async () => {
    const root = await makeTempDir("newsroom-mcp-config-");
    const configPath = path.join(root, "test.toml");
    await fs.writeFile(configPath, '[vault]\npath="vault"\n[client]\ndata_dir="data"\n[channel]\nadapter="webhook"\n');
    await fs.mkdir(path.join(root, "vault/00-首页"), { recursive: true });
    await fs.writeFile(path.join(root, "vault/00-首页/阅读偏好.md"), "关注开源");
    const handoff = new Handoff(path.join(root, "data"));
    await handoff.write("work", {
      missing: ["2026-12-13-AM"],
      chat: [],
      alerts: [
        {
          id: "missed_edition:2026-12-13-AM",
          kind: "missed_edition",
          severity: "error",
          title: "2026-12-13-AM 早报逾期未完成定稿",
          detail: "已超过预定时间 20 分钟仍未归档",
          suggestion: "请补发",
          detectedAt: "2026-12-13T01:20:00.000Z"
        }
      ]
    });
    const serverClient = new NewsroomServerClient({
      baseUrl: "https://example.invalid",
      fetchImpl: async () => Response.json({ candidates: [{ candidateKey: "news", factHash: "hash" }] })
    });
    const server = createNewsroomMcpServer({ configPath, serverClient });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(right), client.connect(left)]);
    const call = async (name: string, args = {}) => {
      const result = await client.callTool({ name, arguments: args });
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    };
    try {
      expect(JSON.stringify(await call("get_watchlist"))).toContain("关注开源");
      expect(await call("get_pending_work")).toMatchObject({
        missing: ["2026-12-13-AM"],
        alerts: [{ id: "missed_edition:2026-12-13-AM", kind: "missed_edition" }],
        candidates: [{ candidateKey: "news" }]
      });
      const decision = { candidate_key: "news", action: "publish", summary: "已核实" };
      expect((await call("stage_breaking_decision", decision)).error).toBe("missing_evidence");
      expect(await call("stage_breaking_decision", {
        ...decision, event_id: "ev-test", evidence_urls: ["https://example.org"]
      })).toMatchObject({ status: "staged", chatCopy: null });
      expect((await call("get_pending_work")).candidates).toEqual([]);
      expect(await handoff.keys("decision-")).toHaveLength(1);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("registers all tools, reads dedicated vault safely, blocks traversal, and stages without writing vault", async () => {
    const vaultRoot = await makeTempDir("newsroom-mcp-vault-");
    const dataDir = await makeTempDir("newsroom-mcp-data-");

    await fs.mkdir(path.join(vaultRoot, "00-首页"), { recursive: true });
    await fs.mkdir(path.join(vaultRoot, "01-每日资讯/2026/12"), { recursive: true });
    await fs.writeFile(
      path.join(vaultRoot, "00-首页/关注主题.md"),
      stringifyMarkdownNote({ kind: "topics", revision: 1 }, "# 关注主题\n\n- #技术/SpringBoot\n")
    );
    await fs.writeFile(
      path.join(vaultRoot, "00-首页/阅读偏好.md"),
      stringifyMarkdownNote({ kind: "preferences", revision: 1 }, "# 阅读偏好\n\n## 个人补充\n\n关注迁移成本\n")
    );
    await fs.writeFile(
      path.join(vaultRoot, "01-每日资讯/2026/12/2026-12-13 日报.md"),
      stringifyMarkdownNote({ kind: "report", edition_id: "2026-12-13-AM" }, "# 日报\n\nNovaKit 提案详情。\n")
    );

    const serverClient = new NewsroomServerClient({
      baseUrl: "https://example.invalid", fetchImpl: async () => Response.json({ draftRevision: 0 })
    });
    const server = createNewsroomMcpServer({ vaultRoot, dataDir, serverClient });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      expect(READONLY_TOOL_NAMES).toHaveLength(14);
      expect(CONTROLLED_HANDOFF_TOOL_NAMES).toHaveLength(5);
      expect(toolNames).toEqual([...ALL_MCP_TOOL_NAMES].sort());

      // 1. Read watchlist including personal notes
      const watchRes = await client.callTool({ name: "get_watchlist", arguments: {} });
      const watchText = (watchRes.content as Array<{ text: string }>)[0]!.text;
      expect(watchText).toContain("SpringBoot");
      expect(watchText).toContain("关注迁移成本");

      // 2. Search archive & read report
      const searchRes = await client.callTool({
        name: "search_archive",
        arguments: { query: "NovaKit" }
      });
      expect((searchRes.content as Array<{ text: string }>)[0]!.text).toContain("2026-12-13 日报.md");

      const reportRes = await client.callTool({
        name: "get_report",
        arguments: { edition_id: "2026-12-13-AM" }
      });
      expect((reportRes.content as Array<{ text: string }>)[0]!.text).toContain("NovaKit 提案详情");

      // 3. Path traversal outside dedicated vault MUST fail with isError
      const traversalRes = await client.callTool({
        name: "search_archive",
        arguments: { relative_path: "../../etc/passwd" }
      });
      expect(traversalRes.isError).toBe(true);
      expect((traversalRes.content as Array<{ text: string }>)[0]!.text).toContain("vault_boundary_violation");

      // 4. stage_edition_draft stages outside vault and never writes directly to Obsidian
      const stageRes = await client.callTool({
        name: "stage_edition_draft",
        arguments: {
          edition_id: "2026-12-13-PM",
          revision: 1,
          markdown: "# 晚报\n\n完整定稿内容。",
          complete_marker: true
        }
      });
      expect(stageRes.isError).toBeFalsy();
      expect((stageRes.content as Array<{ text: string }>)[0]!.text).toContain('"status": "staged"');
      await expect(
        fs.access(path.join(vaultRoot, "01-每日资讯/2026/12/2026-12-13 晚报.md"))
      ).rejects.toThrow();

      // 5. propose_action submits pending proposal with idempotency
      const prop1 = await client.callTool({
        name: "propose_action",
        arguments: {
          request_id: "user-req-42",
          action: "collect",
          target: "NovaKit",
          reason: "框架选型参考"
        }
      });
      expect((prop1.content as Array<{ text: string }>)[0]!.text).toContain('"status": "pending_verification"');
      expect((prop1.content as Array<{ text: string }>)[0]!.text).toContain('"deduplicated": false');

      const prop2 = await client.callTool({
        name: "propose_action",
        arguments: {
          request_id: "user-req-42",
          action: "collect",
          target: "NovaKit"
        }
      });
      expect((prop2.content as Array<{ text: string }>)[0]!.text).toContain('"deduplicated": true');

      // 6. Incremental section drafting + finalize_edition_draft returns summary chatCopy with Obsidian & local links
      const sec1 = await client.callTool({
        name: "write_edition_section",
        arguments: {
          edition_id: "2026-12-15-AM",
          revision: 1,
          section_key: "dev_ai",
          order: 20,
          title: "开发与 AI",
          markdown:
            "## 开发与 AI\n\n详尽分析内容。[凤凰科技](https://tech.ifeng.com/c/8pBQzYOrcu1) · [原始简报]([[02-原始简报/2026/12/2026-12-15 0802 iDaily 开发|iDaily 开发原始简报]])",
          open_source_picks: [
            {
              name: "t8y2/motty",
              repoUrl: "https://github.com/t8y2/motty",
              language: "Go",
              stars: "4.2k",
              summary: "单窗口整合 SSH、SFTP 与远程桌面"
            }
          ]
        }
      });
      expect(sec1.isError).toBeFalsy();

      const sec2 = await client.callTool({
        name: "write_edition_section",
        arguments: {
          edition_id: "2026-12-15-AM",
          revision: 1,
          section_key: "header",
          order: 10,
          title: "导读",
          markdown: "# 全球开发者早报 · 12 月 15 日\n\n## 今日导读\n\n核心概览。"
        }
      });
      expect(sec2.isError).toBeFalsy();

      const statusRes = await client.callTool({
        name: "get_edition_draft_status",
        arguments: { edition_id: "2026-12-15-AM", revision: 1 }
      });
      const statusBody = JSON.parse((statusRes.content as Array<{ text: string }>)[0]!.text);
      expect(statusBody.exists).toBe(true);
      expect(statusBody.draft.sections.map((s: { sectionKey: string }) => s.sectionKey)).toEqual([
        "header",
        "dev_ai"
      ]);

      // Drifted URL in chat_summary should be rejected before staging
      const badFinal = await client.callTool({
        name: "finalize_edition_draft",
        arguments: {
          edition_id: "2026-12-15-AM",
          revision: 1,
          chat_summary: "# 全球开发者早报 · 12 月 15 日\n\n- [Apple 智能](https://tech.ifeng.com/c/8pBQYzOrcu1)",
          complete_marker: true
        }
      });
      expect(badFinal.isError).toBe(true);
      expect((badFinal.content as Array<{ text: string }>)[0]!.text).toContain("summary_url_drift");

      const finalRes = await client.callTool({
        name: "finalize_edition_draft",
        arguments: {
          edition_id: "2026-12-15-AM",
          revision: 1,
          tags: ["#公司/OpenAI", "技术/Go"],
          chat_summary: "# 全球开发者早报 · 12 月 15 日\n\n### 今日必看\n\n- 核心摘要条目。[凤凰科技](https://tech.ifeng.com/c/8pBQzYOrcu1)",
          complete_marker: true
        }
      });
      expect(finalRes.isError).toBeFalsy();
      const finalBody = JSON.parse((finalRes.content as Array<{ text: string }>)[0]!.text);
      expect(finalBody.status).toBe("staged");
      expect(finalBody.deliveryMode).toBe("summary");
      expect(finalBody.sectionCount).toBe(2);
      expect(finalBody.chatCopy).toContain("核心摘要条目");
      expect(finalBody.chatCopy).toContain("obsidian://open?vault=");
      expect(finalBody.chatCopy).toContain("2026-12-15 日报.md");
      expect(finalBody.chatCopy).not.toContain("2026-12-15-AM r1");
      // Verify nested wikilink was normalized, nav bar prepended, tags & openSourcePicks preserved
      const stagedCheck = await new StagingQueue(dataDir).getLatestStagedDraft("2026-12-15-AM");
      expect(stagedCheck?.draft.markdown).toContain("[[2026-12-14 晚报|← 上一期晚报]]");
      expect(stagedCheck?.draft.markdown).toContain("[[02-原始简报/2026/12/2026-12-15 0802 iDaily 开发|原始简报]]");
      expect(stagedCheck?.draft.markdown).not.toContain("[原始简报]([[");
      expect(stagedCheck?.draft.tags).toEqual(["资料/日报", "公司/OpenAI", "技术/Go"]);
      expect(stagedCheck?.draft.openSourcePicks).toHaveLength(1);
      // Vault still untouched by MCP
      await expect(
        fs.access(path.join(vaultRoot, "01-每日资讯/2026/12/2026-12-15 日报.md"))
      ).rejects.toThrow();
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("triages briefs and enforces anti-repeat, community link, and non-placeholder guards in write_edition_section", async () => {
    const vaultRoot = await makeTempDir("newsroom-mcp-guards-vault-");
    const dataDir = await makeTempDir("newsroom-mcp-guards-data-");

    await fs.mkdir(path.join(vaultRoot, "01-每日资讯/2026/12"), { recursive: true });
    await fs.mkdir(path.join(vaultRoot, "02-原始简报/2026/12"), { recursive: true });
    await fs.mkdir(path.join(vaultRoot, "06-知识收藏"), { recursive: true });

    await fs.writeFile(
      path.join(vaultRoot, "01-每日资讯/2026/12/2026-12-15 晚报.md"),
      stringifyMarkdownNote(
        { kind: "report", edition_id: "2026-12-15-PM" },
        [
          "# 全球开发者晚报 · 12 月 15 日",
          "",
          "## iDaily 今日全频道精选",
          "",
          "### 腾讯",
          "- 微信上线声音清晰度增强功能，面向听障用户提升通话清晰度。"
        ].join("\n")
      )
    );
    await fs.writeFile(
      path.join(vaultRoot, "01-每日资讯/2026/12/2026-12-15 日报.md"),
      stringifyMarkdownNote(
        { kind: "report", edition_id: "2026-12-15-AM" },
        [
          "# 全球开发者早报 · 12 月 15 日",
          "",
          "## 海外开发者社区风向与深度好文",
          "",
          "- [Oxide RFD 0801](https://rfd.shared.oxide.computer/rfd/0801)",
          "- 国务院公布《生产安全事故隐患排查治理条例》。"
        ].join("\n")
      )
    );
    await fs.writeFile(
      path.join(vaultRoot, "06-知识收藏/开源项目发现清单.md"),
      stringifyMarkdownNote(
        { kind: "collection" },
        [
          "# 开源项目发现清单",
          "",
          "| 日期 | 项目 | 语言 / Stars | 定位与亮点 | 来源 |",
          "| --- | --- | --- | --- | --- |",
          "| 2026-12-15 | [t8y2/motty](https://github.com/t8y2/motty) | Go · 4.2k | 原生 SSH/SFTP | [[2026-12-15 日报]] |"
        ].join("\n")
      )
    );
    await fs.writeFile(
      path.join(vaultRoot, "02-原始简报/2026/12/2026-12-16 0803 iDaily 开发.md"),
      stringifyMarkdownNote(
        { kind: "brief", source: "iDaily", channel: "开发", issue_id: "idaily-dev-16" },
        "# 开发\n\n- **AWS 宣布 Aurora PostgreSQL 与 S3 表的集成**：打通事务库与数据湖。"
      )
    );

    const serverClient = new NewsroomServerClient({
      baseUrl: "https://example.invalid",
      fetchImpl: async (input) => {
        const url = new URL(String(input));
        if (url.pathname.endsWith("/editions/2026-12-16-AM")) {
          return Response.json({
            editionId: "2026-12-16-AM",
            manifest: {
              windowStart: "2026-12-15T12:45:00.000Z",
              windowEnd: "2026-12-16T00:45:00.000Z",
              briefIssueIds: ["idaily-dev-16"]
            }
          });
        }
        if (url.pathname.endsWith("/briefs")) {
          return Response.json({
            briefs: [
              {
                source: "iDaily",
                channel: "开发",
                issueId: "idaily-dev-16",
                revision: 1,
                title: "开发",
                publishedAt: null,
                receivedAt: "2026-12-16T00:03:00.000Z",
                contentHash: "h-dev-16",
                rawMarkdown: [
                  "# 开发",
                  "",
                  "- **AWS 宣布 Aurora PostgreSQL 与 S3 表的集成**：打通事务库与数据湖。",
                  "- **国务院公布《生产安全事故隐患排查治理条例》**：2027 年施行。",
                  "- **微信上线声音清晰度增强功能**：面向听障和老年用户改善通话体验。",
                  "- **Google 发布 Lyria 4 音乐生成模型**：支持段落控制。"
                ].join("\n"),
                tags: [],
                syncedAt: null
              }
            ],
            count: 1,
            hasMore: false
          });
        }
        if (url.pathname.endsWith("/editorial")) {
          return Response.json({
            total: 1,
            items: [{ id: "1", sourceId: "miniflux:1", sourceAdapter: "miniflux", title: "Google DeepMind 发布 Lyria 4 音乐生成模型" }]
          });
        }
        return Response.json({ draftRevision: 0 });
      }
    });

    const server = createNewsroomMcpServer({ vaultRoot, dataDir, serverClient });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [left, right] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(right), client.connect(left)]);

    try {
      // 1. get_briefs with triage=true
      const triagedRes = await client.callTool({
        name: "get_briefs",
        arguments: { edition_id: "2026-12-16-AM", limit: 200, triage: true }
      });
      expect(triagedRes.isError).toBeFalsy();
      const triagedBody = JSON.parse((triagedRes.content as Array<{ text: string }>)[0]!.text);
      expect(triagedBody.triage.stats).toMatchObject({
        totalItems: 4,
        keptItems: 1,
        skippedPreviousEdition: 2,
        skippedMainPool: 1
      });
      expect(triagedBody.triage.promotionCandidates[0]).toMatchObject({
        channel: "开发",
        headline: "AWS 宣布 Aurora PostgreSQL 与 S3 表的集成",
        vaultLink: "02-原始简报/2026/12/2026-12-16 0803 iDaily 开发"
      });

      // 2. Reject empty placeholder follow_builders section
      const emptyBuilder = await client.callTool({
        name: "write_edition_section",
        arguments: {
          edition_id: "2026-12-16-AM",
          section_key: "follow_builders",
          order: 30,
          markdown: "## 一线 Builder 动态与播客精选\n\n本期未取得可核验的一线 Builder 新增内容，本节不以旧帖补空。"
        }
      });
      expect(emptyBuilder.isError).toBe(true);
      expect((emptyBuilder.content as Array<{ text: string }>)[0]!.text).toContain("empty_placeholder_section");

      // 3. Reject overseas_community without HN/community thread link
      const noCommunityLink = await client.callTool({
        name: "write_edition_section",
        arguments: {
          edition_id: "2026-12-16-AM",
          section_key: "overseas_community",
          order: 50,
          markdown: "## 海外社区\n\n社区讨论集中在代码评审。\n\n- [Go 博客](https://go.dev/blog/llm-era)"
        }
      });
      expect(noCommunityLink.isError).toBe(true);
      expect((noCommunityLink.content as Array<{ text: string }>)[0]!.text).toContain("missing_community_thread_links");

      // 4. Reject 14-day duplicate deep-read URL (Oxide RFD 0801)
      const dupRead = await client.callTool({
        name: "write_edition_section",
        arguments: {
          edition_id: "2026-12-16-AM",
          section_key: "overseas_community",
          order: 50,
          markdown:
            "## 海外社区\n\n- [HN 讨论](https://news.ycombinator.com/item?id=50906571)\n- [Oxide RFD 0801](https://rfd.shared.oxide.computer/rfd/0801)"
        }
      });
      expect(dupRead.isError).toBe(true);
      expect((dupRead.content as Array<{ text: string }>)[0]!.text).toContain("duplicate_recent_url");

      // 5. Explicit override_repeat_urls allows intentional revisit
      const overrideRead = await client.callTool({
        name: "write_edition_section",
        arguments: {
          edition_id: "2026-12-16-AM",
          section_key: "overseas_community",
          order: 50,
          markdown:
            "## 海外社区\n\n- [HN 讨论](https://news.ycombinator.com/item?id=50906571)\n- [Oxide RFD 0801](https://rfd.shared.oxide.computer/rfd/0801)",
          override_repeat_urls: ["https://rfd.shared.oxide.computer/rfd/0801"]
        }
      });
      expect(overrideRead.isError).toBeFalsy();

      // 6. Reject 30-day duplicate open-source pick (t8y2/motty)
      const dupOs = await client.callTool({
        name: "write_edition_section",
        arguments: {
          edition_id: "2026-12-16-AM",
          section_key: "open_source",
          order: 40,
          markdown: "## 开源精选\n\n- [t8y2/motty](https://github.com/t8y2/motty)",
          open_source_picks: [
            {
              name: "t8y2/motty",
              repoUrl: "https://github.com/t8y2/motty",
              summary: "原生 SSH 工具"
            }
          ]
        }
      });
      expect(dupOs.isError).toBe(true);
      expect((dupOs.content as Array<{ text: string }>)[0]!.text).toContain("duplicate_open_source_pick");
    } finally {
      await client.close();
      await server.close();
    }
  });
});
