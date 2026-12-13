import Fastify, { type FastifyInstance } from "fastify";
import { SourceRegistry } from "@orca-newsroom/adapter-sources";

export interface BuildServerOptions {
  logger?: boolean;
  sourceRegistry?: SourceRegistry;
}

export function buildServer(options: BuildServerOptions = {}): FastifyInstance {
  const app = Fastify({
    logger: options.logger ?? false
  });
  const registry = options.sourceRegistry ?? new SourceRegistry();

  app.get("/healthz", async () => ({
    ok: true,
    service: "newsroom-server",
    version: "0.1.0"
  }));

  app.get("/api/v1/sources", async () => {
    const sources = await registry.describeAll();
    return {
      sources,
      count: sources.length
    };
  });

  return app;
}
