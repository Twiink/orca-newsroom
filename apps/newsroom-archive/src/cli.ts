#!/usr/bin/env node
import path from "node:path";
import type { EditionId } from "@orca-newsroom/contracts";
import { buildOrcaBootstrapPlan, runOrcaBootstrap } from "./bootstrap.js";
import { loadNewsroomConfig, resolveDefaultConfigPath } from "./config.js";
import { runDoctor } from "./doctor.js";
import { initWorkspace, syncWorkspace } from "./sync.js";

const HELP_TEXT = `newsroom - Orca Newsroom (知讯) CLI

Usage:
  newsroom <command> [options]

Commands:
  doctor                          检查本机运行环境、配置、Server、Orca CLI 与 Vault 同步状态
  init [--vault <dir>] [--claim]  初始化配置、专用 Obsidian 仓库骨架、本地 FTS 索引与单活租约
  sync [--edition <id>] [--local] 同步 Server 原件、归档 Staging 定稿、重建 FTS 并执行 Git 同步
  bootstrap-orca [--apply]        预览（默认 dry-run）或执行 Orca Bot 工具绑定与早晚报/快讯日程创建
  check-breaking                  供 Orca --precheck 使用的快讯候选检查，无候选返回非 0
  version                         显示版本信息
  help                            显示帮助
`;

function getFlagValue(argv: string[], flag: string): string | undefined {
  const idx = argv.indexOf(flag);
  if (idx !== -1 && idx + 1 < argv.length) {
    return argv[idx + 1];
  }
  return undefined;
}

async function main(argv: string[]): Promise<number> {
  const [cmd = "help", ...rest] = argv;
  const repoRoot = process.env["INIT_CWD"] || process.cwd();
  const configPath = resolveDefaultConfigPath(getFlagValue(rest, "--config"));

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    process.stdout.write("orca-newsroom 0.1.0\n");
    return 0;
  }

  if (cmd === "doctor") {
    const checks = await runDoctor({ configPath });
    for (const item of checks) {
      const icon = item.ok ? "OK" : "WARN";
      process.stdout.write(`[${icon}] ${item.name}: ${item.details}\n`);
    }
    return 0;
  }

  if (cmd === "init") {
    const res = await initWorkspace({
      configPath,
      exampleConfigPath: path.resolve(repoRoot, "config/newsroom.example.toml"),
      presetDir: path.resolve(repoRoot, "presets/zh-dev"),
      vaultPath: getFlagValue(rest, "--vault"),
      serverUrl: getFlagValue(rest, "--server"),
      claimLease: rest.includes("--claim")
    });
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }

  if (cmd === "sync") {
    const config = await loadNewsroomConfig(configPath);
    const editionId = getFlagValue(rest, "--edition") as EditionId | undefined;
    const summary = await syncWorkspace({
      config,
      editionId,
      skipRemote: rest.includes("--local"),
      skipGitSync: rest.includes("--no-git")
    });
    process.stdout.write(JSON.stringify(summary, null, 2) + "\n");
    return 0;
  }

  if (cmd === "bootstrap-orca") {
    const config = await loadNewsroomConfig(configPath);
    const mcpEntry = path.resolve(repoRoot, "apps/newsroom-mcp/dist/index.js");
    const plan = buildOrcaBootstrapPlan(config, {
      mcpCommand: `node ${mcpEntry}`
    });
    const apply = rest.includes("--apply");
    const results = await runOrcaBootstrap(plan, { apply });
    process.stdout.write(JSON.stringify({ apply, steps: results }, null, 2) + "\n");
    return results.every((r) => r.ok) ? 0 : 1;
  }

  if (cmd === "check-breaking") {
    // Stage 3 接入 Server 高优先级候选白名单接口前默认返回非 0，防止 --precheck 误唤醒模型
    return 1;
  }

  process.stderr.write(`Unknown command: ${cmd}\n`);
  return 1;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error("newsroom CLI error:", err);
    process.exitCode = 1;
  });
