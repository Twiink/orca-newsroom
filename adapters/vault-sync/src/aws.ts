import {
  GetObjectCommand, HeadObjectCommand, paginateListObjectsV2, PutObjectCommand, S3Client
} from "@aws-sdk/client-s3";
import { S3VaultSyncAdapter, type ObjectManifestEntry, type S3ObjectTransport } from "./s3.js";

class AwsTransport implements S3ObjectTransport {
  constructor(private readonly client: S3Client, private readonly bucket: string) {}

  async listObjects(prefix: string): Promise<ObjectManifestEntry[]> {
    const entries: ObjectManifestEntry[] = [];
    for await (const page of paginateListObjectsV2({ client: this.client }, {
      Bucket: this.bucket, Prefix: prefix
    })) {
      const files = (page.Contents ?? []).filter((file) => file.Key?.endsWith(".md"));
      // 限制并发，避免长时间串行读取整座仓库的对象元数据。
      for (let start = 0; start < files.length; start += 8) {
        const batch = files.slice(start, start + 8);
        entries.push(...await Promise.all(batch.map(async (file) => {
          const head = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: file.Key }));
          return {
            key: file.Key!,
            sha256: head.Metadata?.["sha256"] ?? "",
            updatedAt: file.LastModified?.toISOString() ?? ""
          };
        })));
      }
    }
    return entries;
  }

  async getObject(key: string): Promise<string | null> {
    const result = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
    if (!result.Body) throw new Error("Empty S3 response");
    return result.Body.transformToString("utf-8");
  }

  async putObject(key: string, content: string, sha256: string) {
    await this.client.send(new PutObjectCommand({
      Bucket: this.bucket, Key: key, Body: content, Metadata: { sha256 }, ContentType: "text/markdown; charset=utf-8"
    }));
  }
}

export function createS3VaultSync(env = process.env): S3VaultSyncAdapter {
  const bucket = env["NEWSROOM_S3_BUCKET"];
  if (!bucket) throw new Error("Missing NEWSROOM_S3_BUCKET");
  const endpoint = env["NEWSROOM_S3_ENDPOINT"] || undefined;
  if (endpoint) {
    const url = new URL(endpoint);
    if (url.username || url.password || (url.protocol !== "https:" &&
        !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname)))) {
      throw new Error("Invalid S3 endpoint");
    }
  }
  const client = new S3Client({
    region: env["NEWSROOM_S3_REGION"] || env["AWS_REGION"] || "us-east-1",
    endpoint, forcePathStyle: env["NEWSROOM_S3_PATH_STYLE"] === "true",
    requestChecksumCalculation: "WHEN_REQUIRED"
  });
  return new S3VaultSyncAdapter({
    bucket, prefix: env["NEWSROOM_S3_PREFIX"] || undefined, transport: new AwsTransport(client, bucket)
  });
}
