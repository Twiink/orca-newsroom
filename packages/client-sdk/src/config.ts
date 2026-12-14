import fs from "node:fs/promises";
import { readFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { parse as parseToml, stringify as stringifyToml } from "smol-toml";
import type { NewsroomConfig } from "@orca-newsroom/contracts";

export function expandHomeDir(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export function resolveDefaultConfigPath(overridePath?: string): string {
  const baseDir = process.env["INIT_CWD"] || process.cwd();
  if (overridePath) {
    return path.resolve(baseDir, expandHomeDir(overridePath));
  }
  if (process.env["NEWSROOM_CONFIG"]) {
    return path.resolve(baseDir, expandHomeDir(process.env["NEWSROOM_CONFIG"]));
  }
  return path.resolve(baseDir, "config/newsroom.toml");
}

function asObj(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

export async function loadNewsroomConfig(configPath: string): Promise<NewsroomConfig> {
  return parseConfig(await fs.readFile(configPath, "utf8"), configPath);
}

export function loadMcpConfig(overridePath?: string): NewsroomConfig | undefined {
  const configPath = resolveDefaultConfigPath(overridePath);
  try {
    return parseConfig(readFileSync(configPath, "utf8"), configPath);
  } catch (error) {
    if (!overridePath && !process.env["NEWSROOM_CONFIG"] &&
        (error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new Error(`Cannot load newsroom config: ${configPath}`);
  }
}

function parseConfig(raw: string, configPath: string): NewsroomConfig {
  const doc = asObj(parseToml(raw));
  const localPath = (value: string) => path.resolve(path.dirname(configPath), expandHomeDir(value));

  const general = asObj(doc["general"]);
  const schedule = asObj(doc["schedule"]);
  const server = asObj(doc["server"]);
  const client = asObj(doc["client"]);
  const vault = asObj(doc["vault"]);
  const vaultSync = asObj(vault["sync"]);
  const channel = asObj(doc["channel"]);
  const channelOrca = asObj(channel["orca"]);
  const sources = asObj(doc["sources"]);

  return {
    general: {
      projectName: String(general["project_name"] ?? "知讯"),
      timezone: String(general["timezone"] ?? "Asia/Shanghai"),
      preset: String(general["preset"] ?? "zh-dev"),
      locale: String(general["locale"] ?? "zh-CN")
    },
    schedule: {
      morningPrecompile: String(schedule["morning_precompile"] ?? "08:00"),
      morningCutoff: String(schedule["morning_cutoff"] ?? "08:45"),
      morningPublish: String(schedule["morning_publish"] ?? "09:00"),
      eveningPrecompile: String(schedule["evening_precompile"] ?? "20:00"),
      eveningCutoff: String(schedule["evening_cutoff"] ?? "20:45"),
      eveningPublish: String(schedule["evening_publish"] ?? "21:00"),
      breakingCheckCron: String(schedule["breaking_check_cron"] ?? "*/2 * * * *")
    },
    server: {
      baseUrl: String(server["base_url"] ?? "http://127.0.0.1:8787"),
      readTokenEnv: String(server["read_token_env"] ?? "NEWSROOM_READ_TOKEN"),
      syncTokenEnv: String(server["sync_token_env"] ?? "NEWSROOM_SYNC_TOKEN"),
      retentionDays: Number(server["retention_days"] ?? 90)
    },
    client: {
      clientId: String(client["client_id"] ?? ""),
      dataDir: localPath(String(client["data_dir"] ?? "~/.local/share/orca-newsroom"))
    },
    vault: {
      path: localPath(String(vault["path"] ?? "~/Documents/NewsroomVault")),
      unicodeNormalization: "NFC",
      sync: {
        adapter: vaultSync["adapter"] === "s3" ? "s3" : "git",
        autoCommit: vaultSync["auto_commit"] !== false,
        autoPush: vaultSync["auto_push"] !== false,
        remote: String(vaultSync["remote"] ?? "origin"),
        branch: String(vaultSync["branch"] ?? "main")
      }
    },
    channel: {
      adapter:
        channel["adapter"] === "telegram" ||
        channel["adapter"] === "feishu" ||
        channel["adapter"] === "webhook"
          ? channel["adapter"]
          : "orca-chat",
      orca: {
        botName: String(channelOrca["bot_name"] ?? "知讯"),
        agent: String(channelOrca["agent"] ?? "codex"),
        runsIn: channelOrca["runs_in"] === "new" ? "new" : "chat"
      }
    },
    sources: {
      minifluxEnabled: sources["miniflux_enabled"] !== false,
      hackerNewsApiEnabled: sources["hacker_news_api_enabled"] !== false,
      newsnowEnabled: sources["newsnow_enabled"] !== false,
      dailyhotEnabled: sources["dailyhot_enabled"] !== false,
      followBuildersEnabled: sources["follow_builders_enabled"] !== false,
      aihotEnabled: sources["aihot_enabled"] !== false,
      idailyWebhookEnabled: sources["idaily_webhook_enabled"] === true
    }
  };
}

export async function saveNewsroomConfig(configPath: string, config: NewsroomConfig): Promise<void> {
  await fs.mkdir(path.dirname(configPath), { recursive: true });
  const serialized = stringifyToml({
    general: {
      project_name: config.general.projectName,
      timezone: config.general.timezone,
      preset: config.general.preset,
      locale: config.general.locale
    },
    schedule: {
      morning_precompile: config.schedule.morningPrecompile,
      morning_cutoff: config.schedule.morningCutoff,
      morning_publish: config.schedule.morningPublish,
      evening_precompile: config.schedule.eveningPrecompile,
      evening_cutoff: config.schedule.eveningCutoff,
      evening_publish: config.schedule.eveningPublish,
      breaking_check_cron: config.schedule.breakingCheckCron
    },
    server: {
      base_url: config.server.baseUrl,
      read_token_env: config.server.readTokenEnv,
      sync_token_env: config.server.syncTokenEnv,
      retention_days: config.server.retentionDays
    },
    client: {
      client_id: config.client.clientId,
      data_dir: config.client.dataDir
    },
    vault: {
      path: config.vault.path,
      unicode_normalization: config.vault.unicodeNormalization,
      sync: {
        adapter: config.vault.sync.adapter,
        auto_commit: config.vault.sync.autoCommit,
        auto_push: config.vault.sync.autoPush,
        remote: config.vault.sync.remote ?? "origin",
        branch: config.vault.sync.branch ?? "main"
      }
    },
    channel: {
      adapter: config.channel.adapter,
      orca: {
        bot_name: config.channel.orca?.botName ?? "知讯",
        agent: config.channel.orca?.agent ?? "codex",
        runs_in: config.channel.orca?.runsIn ?? "chat"
      }
    },
    sources: {
      miniflux_enabled: config.sources.minifluxEnabled,
      hacker_news_api_enabled: config.sources.hackerNewsApiEnabled,
      newsnow_enabled: config.sources.newsnowEnabled,
      dailyhot_enabled: config.sources.dailyhotEnabled,
      follow_builders_enabled: config.sources.followBuildersEnabled,
      aihot_enabled: config.sources.aihotEnabled,
      idaily_webhook_enabled: config.sources.idailyWebhookEnabled
    }
  });
  await fs.writeFile(configPath, `${serialized}\n`, { mode: 0o600 });
}
