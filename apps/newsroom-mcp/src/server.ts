import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";

export const READONLY_TOOL_NAMES = [
  "list_sources",
  "get_edition",
  "get_watchlist",
  "search_articles",
  "get_article",
  "get_ranking",
  "compare_rankings",
  "get_briefs",
  "search_archive",
  "get_report",
  "get_event_timeline",
  "get_evidence"
] as const;

export const CONTROLLED_HANDOFF_TOOL_NAMES = [
  "stage_edition_draft",
  "propose_action"
] as const;

export const ALL_MCP_TOOL_NAMES = [
  ...READONLY_TOOL_NAMES,
  ...CONTROLLED_HANDOFF_TOOL_NAMES
] as const;

export function createNewsroomMcpServer(): McpServer {
  const server = new McpServer({
    name: "newsroom-mcp",
    version: "0.1.0"
  });

  server.registerTool(
    "list_sources",
    {
      description: "只读：列出已启用的订阅、分类、作者、简报频道、榜种及最近采集状态。",
      inputSchema: {
        kind: z.enum(["all", "rss", "brief", "ranking", "builder_feed", "official_api"]).optional()
      }
    },
    async ({ kind }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "not_configured",
            tool: "list_sources",
            filter: kind ?? "all",
            message: "请先运行 newsroom init 配置 newsroom-server 连接。"
          })
        }
      ]
    })
  );

  server.registerTool(
    "get_edition",
    {
      description: "只读：按期次（YYYY-MM-DD-AM|PM）读取出刊清单、覆盖范围、缺失项与分页信息。",
      inputSchema: {
        edition_id: z.string().regex(/^\d{4}-\d{2}-\d{2}-(AM|PM)$/),
        topic: z.string().optional(),
        cursor: z.string().optional()
      }
    },
    async ({ edition_id }) => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            status: "not_configured",
            tool: "get_edition",
            edition_id
          })
        }
      ]
    })
  );

  return server;
}
