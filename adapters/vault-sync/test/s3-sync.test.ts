import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createS3VaultSync,
  S3VaultSyncAdapter,
  type ObjectManifestEntry,
  type S3ObjectTransport
} from "../src/index.js";

const tempDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(async () => {
  vi.unstubAllEnvs();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

class InMemoryS3Transport implements S3ObjectTransport {
  readonly objects = new Map<string, { content: string; sha256: string; updatedAt: string }>();

  async listObjects(prefix: string): Promise<ObjectManifestEntry[]> {
    return [...this.objects.entries()]
      .filter(([k]) => k.startsWith(prefix))
      .map(([key, v]) => ({ key, sha256: v.sha256, updatedAt: v.updatedAt }));
  }

  async getObject(key: string): Promise<string | null> {
    return this.objects.get(key)?.content ?? null;
  }

  async putObject(key: string, content: string, sha256: string): Promise<void> {
    this.objects.set(key, { content, sha256, updatedAt: new Date().toISOString() });
  }
}

describe("S3VaultSyncAdapter (object storage cold migration)", () => {
  it("uses the configured S3 endpoint for incremental uploads and safe restores", async () => {
    const from = await makeTempDir("newsroom-s3-src-");
    const to = await makeTempDir("newsroom-s3-dest-");
    const name = "日报 01.md";
    await fs.writeFile(path.join(from, name), "定稿正文");
    const files = new Map<string, { body: string; hash: string }>();
    let puts = 0;
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      const key = decodeURIComponent(url.pathname).slice("/test-bucket/".length);
      if (url.searchParams.has("list-type")) {
        const entries = [...files.keys()].map((k) =>
          `<Contents><Key>${k}</Key><Size>12</Size></Contents>`).join("");
        res.setHeader("Content-Type", "application/xml");
        res.end(`<ListBucketResult><IsTruncated>false</IsTruncated>${entries}</ListBucketResult>`);
      } else if (req.method === "PUT") {
        const bytes = [];
        for await (const data of req) bytes.push(data);
        files.set(key, { body: Buffer.concat(bytes).toString(), hash: String(req.headers["x-amz-meta-sha256"]) });
        puts++;
        res.end();
      } else {
        const file = files.get(key);
        if (!file) return res.writeHead(404).end();
        res.setHeader("x-amz-meta-sha256", file.hash);
        res.end(req.method === "HEAD" ? undefined : file.body);
      }
    });
    vi.stubEnv("AWS_ACCESS_KEY_ID", randomUUID());
    vi.stubEnv("AWS_SECRET_ACCESS_KEY", randomUUID());
    vi.stubEnv("AWS_SESSION_TOKEN", undefined);
    vi.stubEnv("AWS_PROFILE", undefined);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const address = server.address();
      if (!address || typeof address === "string") throw new Error("No HTTP listener");
      const adapter = createS3VaultSync({
        NEWSROOM_S3_BUCKET: "test-bucket", NEWSROOM_S3_PREFIX: "docs", NEWSROOM_S3_PATH_STYLE: "true",
        NEWSROOM_S3_ENDPOINT: `http://127.0.0.1:${address.port}`
      });
      await adapter.sync({ vaultRoot: from, message: "first" });
      await adapter.sync({ vaultRoot: from, message: "unchanged" });
      expect(puts).toBe(1);
      expect(files.get("docs/" + name)?.hash).toMatch(/^[a-f0-9]{64}$/);
      expect((await adapter.pull(to)).updated).toBe(true);
      expect(await fs.readFile(path.join(to, name), "utf8")).toBe("定稿正文");
      await fs.writeFile(path.join(to, name), "本机修改");
      await expect(adapter.pull(to)).rejects.toThrow("恢复冲突");
      expect(await fs.readFile(path.join(to, name), "utf8")).toBe("本机修改");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it("uploads changed markdown incrementally, skips unchanged files, and restores on a new device", async () => {
    const machineAVault = await makeTempDir("newsroom-s3-a-");
    const machineBVault = await makeTempDir("newsroom-s3-b-");
    const transport = new InMemoryS3Transport();

    await fs.mkdir(path.join(machineAVault, "01-每日资讯/2026/12"), { recursive: true });
    await fs.writeFile(
      path.join(machineAVault, "01-每日资讯/2026/12/2026-12-13 日报.md"),
      "# 2026-12-13 日报\n\n跨设备对象存储同步验证。\n",
      "utf8"
    );

    const adapter = new S3VaultSyncAdapter({
      bucket: "newsroom-backup-bucket",
      prefix: "vault/",
      transport
    });

    // First sync uploads 1 file
    const first = await adapter.sync({ vaultRoot: machineAVault, message: "initial" });
    expect(first.changedFiles).toEqual(["01-每日资讯/2026/12/2026-12-13 日报.md"]);
    expect(first.pushed).toBe(true);

    // Second sync with no changes skips upload
    const second = await adapter.sync({ vaultRoot: machineAVault, message: "noop" });
    expect(second.changedFiles).toEqual([]);
    expect(second.pushed).toBe(false);

    // New device pulls full vault cleanly
    const pulled = await adapter.pull(machineBVault);
    expect(pulled.updated).toBe(true);
    const restored = await fs.readFile(
      path.join(machineBVault, "01-每日资讯/2026/12/2026-12-13 日报.md"),
      "utf8"
    );
    expect(restored).toContain("跨设备对象存储同步验证");
  });
});
