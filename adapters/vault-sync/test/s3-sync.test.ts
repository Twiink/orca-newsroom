import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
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
