import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { parse as parseToml } from "smol-toml";
import { OrcaChatChannel } from "@orca-newsroom/adapter-channels";
import { GitVaultSyncAdapter } from "@orca-newsroom/adapter-vault-sync";

export interface DoctorCheckItem {
  name: string;
  ok: boolean;
  details: string;
}

export function expandHomeDir(inputPath: string): string {
  if (inputPath === "~") {
    return os.homedir();
  }
  if (inputPath.startsWith("~/")) {
    return path.join(os.homedir(), inputPath.slice(2));
  }
  return inputPath;
}

export async function loadTomlConfig(configPath: string): Promise<Record<string, unknown>> {
  const raw = await fs.readFile(configPath, "utf8");
  return parseToml(raw) as Record<string, unknown>;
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

  const orcaChannel = new OrcaChatChannel({ botName: "知讯" });
  const orcaHealth = await orcaChannel.healthCheck();
  checks.push({
    name: "orca-cli",
    ok: orcaHealth.ok,
    details: orcaHealth.details
  });

  const baseDir = process.env["INIT_CWD"] || process.cwd();
  const configPath =
    options.configPath ??
    process.env["NEWSROOM_CONFIG"] ??
    path.resolve(baseDir, "config/newsroom.toml");
  try {
    const parsed = await loadTomlConfig(configPath);
    checks.push({
      name: "config",
      ok: true,
      details: `Loaded ${configPath}`
    });
    const vaultSection = parsed["vault"] as Record<string, unknown> | undefined;
    const vaultPathRaw = typeof vaultSection?.["path"] === "string" ? vaultSection["path"] : "";
    if (vaultPathRaw) {
      const resolvedVault = expandHomeDir(vaultPathRaw);
      const gitAdapter = new GitVaultSyncAdapter();
      const gitHealth = await gitAdapter.healthCheck(resolvedVault);
      checks.push({
        name: "vault-git",
        ok: gitHealth.ok,
        details: gitHealth.details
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
