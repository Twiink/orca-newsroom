#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createNewsroomMcpServer } from "./server.js";

export * from "./server.js";

async function main(): Promise<void> {
  const server = createNewsroomMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("Failed to start newsroom-mcp:", err);
    process.exit(1);
  });
}
