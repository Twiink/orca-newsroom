import {
  AihotSourceAdapter,
  DailyHotSourceAdapter,
  FollowBuildersSourceAdapter,
  HackerNewsSourceAdapter,
  MinifluxSourceAdapter,
  NewsNowSourceAdapter,
  SourceRegistry
} from "@orca-newsroom/adapter-sources";
import { buildServer } from "./app.js";
import { InMemoryLedgerStore, PostgresLedgerStore, type LedgerStore } from "./store/index.js";

export { buildServer } from "./app.js";
export * from "./auth.js";
export * from "./store/index.js";

function buildRegistryFromEnv(): SourceRegistry {
  const registry = new SourceRegistry();

  if (process.env["MINIFLUX_URL"] && process.env["MINIFLUX_API_KEY"]) {
    registry.register(
      new MinifluxSourceAdapter({
        baseUrl: process.env["MINIFLUX_URL"],
        apiKey: process.env["MINIFLUX_API_KEY"]
      })
    );
  }

  if (process.env["NEWSROOM_HN_ENABLED"] !== "false") {
    registry.register(new HackerNewsSourceAdapter());
  }

  if (process.env["NEWSNOW_URL"]) {
    registry.register(
      new NewsNowSourceAdapter({
        baseUrl: process.env["NEWSNOW_URL"],
        boards: [
          {
            boardId: "github-trending-today",
            boardName: "GitHub Trending",
            platform: "github",
            boardKind: "trending",
            period: "daily"
          }
        ]
      })
    );
  }

  if (process.env["DAILYHOT_URL"]) {
    registry.register(
      new DailyHotSourceAdapter({
        baseUrl: process.env["DAILYHOT_URL"],
        boards: [
          {
            boardId: "juejin",
            boardName: "稀土掘金",
            platform: "juejin",
            boardKind: "hot",
            period: "realtime"
          },
          {
            boardId: "v2ex",
            boardName: "V2EX",
            platform: "v2ex",
            boardKind: "hot",
            period: "realtime"
          }
        ]
      })
    );
  }

  if (process.env["NEWSROOM_FOLLOW_BUILDERS_ENABLED"] !== "false") {
    registry.register(new FollowBuildersSourceAdapter());
  }

  if (process.env["NEWSROOM_AIHOT_ENABLED"] !== "false") {
    registry.register(new AihotSourceAdapter());
  }

  return registry;
}

async function main(): Promise<void> {
  const host = process.env["NEWSROOM_SERVER_HOST"] ?? "127.0.0.1";
  const port = Number(process.env["NEWSROOM_SERVER_PORT"] ?? "8787");
  const databaseUrl = process.env["NEWSROOM_DATABASE_URL"];

  let store: LedgerStore;
  if (databaseUrl) {
    const pgStore = new PostgresLedgerStore(databaseUrl);
    await pgStore.runMigrations();
    store = pgStore;
  } else {
    store = new InMemoryLedgerStore();
  }

  const app = buildServer({
    logger: true,
    sourceRegistry: buildRegistryFromEnv(),
    store,
    auth: {
      readToken: process.env["NEWSROOM_READ_TOKEN"],
      syncToken: process.env["NEWSROOM_SYNC_TOKEN"],
      webhookToken: process.env["NEWSROOM_WEBHOOK_TOKEN"]
    },
    idailyWebhookEnabled: process.env["NEWSROOM_IDAILY_WEBHOOK_ENABLED"] === "true"
  });

  const shutdown = async () => {
    await app.close();
    await store.close();
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await app.listen({ host, port });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err) => {
    console.error("Failed to start newsroom-server:", err);
    process.exit(1);
  });
}
