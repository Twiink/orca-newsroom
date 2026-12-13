import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { afterEach, describe, expect, it } from "vitest";
import { stringifyMarkdownNote } from "@orca-newsroom/core";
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

describe("newsroom-mcp full 14-tool contract & security boundaries", () => {
  it("registers all 14 tools, reads dedicated vault safely, blocks traversal, and stages without writing vault", async () => {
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

    const server = createNewsroomMcpServer({ vaultRoot, dataDir });
    const client = new Client({ name: "test-client", version: "0.1.0" });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name).sort();
      expect(READONLY_TOOL_NAMES).toHaveLength(12);
      expect(CONTROLLED_HANDOFF_TOOL_NAMES).toHaveLength(2);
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
    } finally {
      await client.close();
      await server.close();
    }
  });
});
