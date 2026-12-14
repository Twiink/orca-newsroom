#!/usr/bin/env node
import { fileURLToPath } from "node:url";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createNewsroomMcpServer } from "./server.js";

export * from "./server.js";

async function main(): Promise<void> {
  const index = process.argv.indexOf("--config");
  if (index >= 0 && !process.argv[index + 1]) throw new Error("--config requires a path");
  const server = createNewsroomMcpServer({ configPath: index >= 0 ? process.argv[index + 1] : undefined });
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((err) => {
    console.error("Failed to start newsroom-mcp:", err);
    process.exit(1);
  });
}
