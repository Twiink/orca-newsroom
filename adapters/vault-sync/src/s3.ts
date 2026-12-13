import fs from "node:fs/promises";
import path from "node:path";
import type { VaultSyncAdapter, VaultSyncResult } from "@orca-newsroom/contracts";
import { normalizeNfc, resolveSafeVaultPath, sha256Hex } from "@orca-newsroom/core";

export interface ObjectManifestEntry {
  key: string;
  sha256: string;
  updatedAt: string;
}

/**
 * 轻量对象存储传输层接口（可适配 AWS S3 / Cloudflare R2 / 阿里云 OSS / MinIO）。
 */
export interface S3ObjectTransport {
  listObjects(prefix: string): Promise<ObjectManifestEntry[]>;
  getObject(key: string): Promise<string | null>;
  putObject(key: string, content: string, sha256: string): Promise<void>;
}

export interface S3VaultSyncOptions {
  bucket: string;
  prefix?: string;
  transport: S3ObjectTransport;
}

async function collectMarkdownFiles(rootDir: string, current = rootDir): Promise<string[]> {
  let entries;
  try {
    entries = await fs.readdir(current, { withFileTypes: true });
  } catch {
    return [];
  }
  const out: string[] = [];
  for (const e of entries) {
    if (e.name.startsWith(".")) continue;
    const full = path.join(current, e.name);
    if (e.isDirectory()) {
      out.push(...(await collectMarkdownFiles(rootDir, full)));
    } else if (e.isFile() && e.name.endsWith(".md")) {
      out.push(normalizeNfc(path.relative(rootDir, full).split(path.sep).join("/")));
    }
  }
  return out;
}

/**
 * S3 / R2 / OSS 兼容对象存储仓库同步适配器：
 * - 强制所有对象键采用 NFC 规范化路径；
 * - 按 SHA-256 校验值仅增量上传或拉取有变化的文件，零冗余流量。
 */
export class S3VaultSyncAdapter implements VaultSyncAdapter {
  readonly id = "s3";
  private readonly bucket: string;
  private readonly prefix: string;
  private readonly transport: S3ObjectTransport;

  constructor(options: S3VaultSyncOptions) {
    this.bucket = options.bucket;
    this.prefix = (options.prefix ?? "newsroom-vault/").replace(/^\/+/, "");
    this.transport = options.transport;
  }

  private toObjectKey(relativePath: string): string {
    return `${this.prefix}${normalizeNfc(relativePath)}`;
  }

  private fromObjectKey(key: string): string | null {
    if (!key.startsWith(this.prefix)) return null;
    const rel = key.slice(this.prefix.length);
    return rel ? normalizeNfc(rel) : null;
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const objects = await this.transport.listObjects(this.prefix);
      return {
        ok: true,
        details: `Object storage bucket "${this.bucket}" reachable (${objects.length} remote notes)`
      };
    } catch (error) {
      return {
        ok: false,
        details: `Object storage check failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  async pull(vaultRoot: string): Promise<{ updated: boolean; note?: string }> {
    const remoteObjects = await this.transport.listObjects(this.prefix);
    let downloaded = 0;

    for (const remote of remoteObjects) {
      const rel = this.fromObjectKey(remote.key);
      if (!rel || !rel.endsWith(".md")) continue;
      const localPath = resolveSafeVaultPath(vaultRoot, rel);

      let localHash: string | null = null;
      try {
        localHash = sha256Hex(await fs.readFile(localPath, "utf8"));
      } catch {
        localHash = null;
      }

      if (localHash === remote.sha256) {
        continue;
      }
      const content = await this.transport.getObject(remote.key);
      if (content !== null) {
        await fs.mkdir(path.dirname(localPath), { recursive: true });
        await fs.writeFile(localPath, content, "utf8");
        downloaded += 1;
      }
    }

    return {
      updated: downloaded > 0,
      note: `Pulled ${downloaded} updated markdown file(s) from ${this.bucket}`
    };
  }

  async sync(params: {
    vaultRoot: string;
    message: string;
    paths?: string[];
  }): Promise<VaultSyncResult> {
    const remoteObjects = await this.transport.listObjects(this.prefix);
    const remoteByKey = new Map(remoteObjects.map((o) => [o.key, o.sha256]));

    const localFiles =
      params.paths && params.paths.length > 0
        ? params.paths.map((p) => normalizeNfc(p))
        : await collectMarkdownFiles(params.vaultRoot);

    const uploaded: string[] = [];
    for (const rel of localFiles) {
      const fullPath = resolveSafeVaultPath(params.vaultRoot, rel);
      const content = await fs.readFile(fullPath, "utf8");
      const hash = sha256Hex(content);
      const key = this.toObjectKey(rel);

      if (remoteByKey.get(key) === hash) {
        continue;
      }
      await this.transport.putObject(key, content, hash);
      uploaded.push(rel);
    }

    return {
      adapter: this.id,
      changedFiles: uploaded,
      committed: uploaded.length > 0,
      pushed: uploaded.length > 0,
      revision: sha256Hex(`${Date.now()}:${uploaded.join(",")}`).slice(0, 10),
      note: params.message
    };
  }
}
