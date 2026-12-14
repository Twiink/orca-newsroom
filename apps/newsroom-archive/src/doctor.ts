import { configuredChannel } from "./channels.js";
import { createS3VaultSync, GitVaultSyncAdapter } from "@orca-newsroom/adapter-vault-sync";
import { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import { loadNewsroomConfig, resolveDefaultConfigPath } from "./config.js";

export { expandHomeDir } from "./config.js";

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  details: string;
}

export async function runDoctor(options: { configPath?: string } = {}): Promise<DoctorCheckItem[]> {
  const checks: DoctorCheckItem[] = [];
  const majorNode = Number(process.versions.node.split(".")[0]);
  checks.push({
    name: "node",
    ok: majorNode >= 22,
    details: `Node.js ${process.version} (requires >=22)`
  });

  const platform = process.platform;
  checks.push({
    name: "platform",
    ok: platform === "linux" || platform === "darwin",
    details: `OS=${platform} (supported platforms: Linux & macOS)`
  });

  const configPath = resolveDefaultConfigPath(options.configPath);

  try {
    const config = await loadNewsroomConfig(configPath);
    checks.push({
      name: "config",
      ok: true,
      details: `Loaded ${configPath} (timezone=${config.general.timezone}, vault=${config.vault.path})`
    });

    try {
      const adapter = config.vault.sync.adapter === "s3" ? createS3VaultSync() : new GitVaultSyncAdapter();
      const result = await adapter.healthCheck(config.vault.path);
      checks.push({ name: "vault-" + adapter.id, ok: result.ok, details: result.ok ? "已连接" : "请检查仓库配置与访问权限" });
    } catch {
      checks.push({ name: "vault-" + config.vault.sync.adapter, ok: false, details: "请检查仓库配置与访问权限" });
    }
    try {
      const result = await configuredChannel(config).healthCheck();
      checks.push({ name: config.channel.adapter, ok: result.ok, details: result.ok ? result.details : "检查通道配置" });
    } catch {
      checks.push({ name: config.channel.adapter, ok: false, details: "请检查通道环境变量" });
    }

    try {
      const client = new NewsroomServerClient({
        baseUrl: config.server.baseUrl,
        token: process.env[config.server.readTokenEnv]
      });
      const srv = await client.healthCheck();
      const { lease } = await client.getPrimaryLease();
      checks.push({
        name: "primary", ok: !lease || lease.clientId === config.client.clientId,
        details: !lease ? "尚未声明主力机" : lease.clientId === config.client.clientId ? "本机" : "其他主机"
      });
      checks.push({
        name: "server",
        ok: srv.ok,
        details: `${srv.service} ${srv.version} 可读取`
      });
    } catch {
      checks.push({
        name: "server",
        ok: false,
        details: "请检查服务端地址与只读权限"
      });
    }
  } catch {
    checks.push({
      name: "config",
      ok: false,
      details: `Config not found at ${configPath} (copy config/newsroom.example.toml or run newsroom init)`
    });
  }

  return checks;
}
