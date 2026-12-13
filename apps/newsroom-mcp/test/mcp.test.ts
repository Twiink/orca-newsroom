import { describe, expect, it } from "vitest";
import {
  ALL_MCP_TOOL_NAMES,
  CONTROLLED_HANDOFF_TOOL_NAMES,
  createNewsroomMcpServer,
  READONLY_TOOL_NAMES
} from "../src/server.js";

describe("newsroom-mcp", () => {
  it("defines 12 readonly tools and 2 controlled handoff tools", () => {
    expect(READONLY_TOOL_NAMES).toHaveLength(12);
    expect(CONTROLLED_HANDOFF_TOOL_NAMES).toHaveLength(2);
    expect(ALL_MCP_TOOL_NAMES).toHaveLength(14);
    expect(createNewsroomMcpServer()).toBeDefined();
  });
});
