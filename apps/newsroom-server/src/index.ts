import { buildServer } from "./app.js";

export { buildServer } from "./app.js";

async function main(): Promise<void> {
  const host = process.env["NEWSROOM_SERVER_HOST"] ?? "127.0.0.1";
  const port = Number(process.env["NEWSROOM_SERVER_PORT"] ?? "8787");
  const app = buildServer({ logger: true });

  await app.listen({ host, port });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("Failed to start newsroom-server:", err);
    process.exit(1);
  });
}
