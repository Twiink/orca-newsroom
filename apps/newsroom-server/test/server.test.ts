import { describe, expect, it } from "vitest";
import { buildServer } from "../src/app.js";

describe("newsroom-server", () => {
  it("responds to /healthz and /api/v1/sources", async () => {
    const app = buildServer();
    const health = await app.inject({ method: "GET", url: "/healthz" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({
      ok: true,
      service: "newsroom-server",
      version: "0.1.0"
    });

    const sources = await app.inject({ method: "GET", url: "/api/v1/sources" });
    expect(sources.statusCode).toBe(200);
    expect(sources.json()).toEqual({ sources: [], count: 0 });
    await app.close();
  });
});
