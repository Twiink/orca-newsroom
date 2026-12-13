#!/usr/bin/env node
import { runDoctor } from "./doctor.js";

const HELP_TEXT = `newsroom - Orca Newsroom (知讯) CLI

Usage:
  newsroom <command> [options]

Commands:
  doctor            检查本机运行环境、配置、Orca CLI 与 Vault 同步状态
  init              初始化本机配置、专用 Obsidian 仓库骨架与单活租约 (Stage 1)
  sync              同步 Server 原件、重建本地 FTS 缓存并执行 Git 同步 (Stage 1)
  bootstrap-orca    声明式绑定 Orca Bot MCP 工具与早晚报/快讯定时任务 (Stage 1)
  check-breaking    供 Orca --precheck 使用的快讯候选检查，无候选返回非 0 (Stage 3)
  approve <id>      非 Orca 通道下手动批准待审提案 (Stage 2)
  version           显示版本信息
  help              显示帮助
`;

async function main(argv: string[]): Promise<number> {
  const [cmd = "help"] = argv;

  if (cmd === "help" || cmd === "--help" || cmd === "-h") {
    process.stdout.write(HELP_TEXT);
    return 0;
  }

  if (cmd === "version" || cmd === "--version" || cmd === "-v") {
    process.stdout.write("orca-newsroom 0.1.0\n");
    return 0;
  }

  if (cmd === "doctor") {
    const checks = await runDoctor();
    for (const item of checks) {
      const icon = item.ok ? "OK" : "WARN";
      process.stdout.write(`[${icon}] ${item.name}: ${item.details}\n`);
    }
    return 0;
  }

  if (cmd === "check-breaking") {
    // Stage 3 接入 Server 账本前默认返回非 0，避免 --precheck 误唤醒模型
    return 1;
  }

  process.stderr.write(`Command "${cmd}" is scaffolded and scheduled for Stage 1-2 implementation.\n`);
  return 0;
}

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err) => {
    console.error("newsroom CLI error:", err);
    process.exitCode = 1;
  });
