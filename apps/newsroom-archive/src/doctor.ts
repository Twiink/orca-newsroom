import { OrcaChatChannel } from "@orca-newsroom/adapter-channels";
import { GitVaultSyncAdapter } from "@orca-newsroom/adapter-vault-sync";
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
    details: `OS=${platform} (Stage 1-2 targets Linux & macOS; Windows planned in Stage 3)`
  });

  const configPath = resolveDefaultConfigPath(options.configPath);
  let botName = "知讯";

  try {
    const config = await loadNewsroomConfig(configPath);
    botName = config.channel.orca?.botName ?? config.general.projectName;
    checks.push({
      name: "config",
      ok: true,
      details: `Loaded ${configPath} (timezone=${config.general.timezone}, vault=${config.vault.path})`
    });

    const gitAdapter = new GitVaultSyncAdapter();
    const gitHealth = await gitAdapter.healthCheck(config.vault.path);
    checks.push({
      name: "vault-git",
      ok: gitHealth.ok,
      details: gitHealth.details
    });

    try {
      const client = new NewsroomServerClient({
        baseUrl: config.server.baseUrl,
        token: process.env[config.server.readTokenEnv]
      });
      const srv = await client.healthCheck();
      checks.push({
        name: "server",
        ok: srv.ok,
        details: `${config.server.baseUrl} reachable (${srv.service} ${srv.version})`
      });
    } catch (err) {
      checks.push({
        name: "server",
        ok: false,
        details: `${config.server.baseUrl} unreachable: ${err instanceof Error ? err.message : String(err)}`
      });
    }
  } catch {
    checks.push({
      name: "config",
      ok: false,
      details: `Config not found at ${configPath} (copy config/newsroom.example.toml or run newsroom init)`
    });
  }

  const orcaChannel = new OrcaChatChannel({ botName });
  const orcaHealth = await orcaChannel.healthCheck();
  checks.push({
    name: "orca-cli",
    ok: orcaHealth.ok,
    details: orcaHealth.details
  });

  return checks;
}
