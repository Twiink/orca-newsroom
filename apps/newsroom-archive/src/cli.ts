#!/usr/bin/env node
import path from "node:path";
import { OrcaChatChannel } from "@orca-newsroom/adapter-channels";
import { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import type { EditionId } from "@orca-newsroom/contracts";
import { StagingQueue } from "@orca-newsroom/core";
import { planOfflineBackfill } from "./backfill.js";
import { buildOrcaBootstrapPlan, runOrcaBootstrap } from "./bootstrap.js";
import { loadNewsroomConfig, resolveDefaultConfigPath } from "./config.js";
import { runDoctor } from "./doctor.js";
import { ProposalExecutor } from "./proposals.js";
import { initWorkspace, syncWorkspace } from "./sync.js";

const HELP_TEXT = `newsroom - Orca Newsroom (知讯) CLI

Usage:
  newsroom <command> [options]

Commands:
  doctor                          检查本机运行环境、配置、Server、Orca CLI 与 Vault 同步状态
  init [--vault <dir>] [--claim]  初始化配置、专用 Obsidian 仓库骨架、本地 FTS 索引与单活租约
  sync [--edition <id>] [--local] [--verify]
                                  同步 Server 原件、归档 Staging 定稿与事件、重建 FTS 并执行 Git 同步
  bootstrap-orca [--apply]        预览（默认 dry-run）或执行 Orca Bot 工具绑定与早晚报/快讯日程创建
  proposals                       列出本地受保护队列中的待审个人指令提案
  verify-proposals                通过 Orca 原始用户消息独立核验并执行合法提案（自动拦截注入指令）
  approve <proposal_id>           人工批准并落盘指定提案（适用于非 Orca 通道或兜底确认）
  reject <proposal_id>            驳回指定待审提案
  backfill [--apply]              查看离线积压期次的 B 方案补报计划，加 --apply 同步归档并回写账本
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
    let verifiedProposals: unknown[] | undefined;
    if (rest.includes("--verify")) {
      const staging = new StagingQueue(config.client.dataDir);
      const executor = new ProposalExecutor(config.vault.path, staging);
      const channel = new OrcaChatChannel({
        botName: config.channel.orca?.botName ?? config.general.projectName
      });
      verifiedProposals = await executor.verifyAndExecutePending(channel);
    }
    process.stdout.write(
      JSON.stringify(
        verifiedProposals ? { ...summary, verifiedProposals } : summary,
        null,
        2
      ) + "\n"
    );
    return 0;
  }

  if (cmd === "bootstrap-orca") {
    const config = await loadNewsroomConfig(configPath);
    const mcpEntry = path.resolve(repoRoot, "apps/newsroom-mcp/dist/index.js");
    const cliEntry = path.resolve(repoRoot, "apps/newsroom-archive/dist/cli.js");
    const plan = buildOrcaBootstrapPlan(config, {
      mcpCommand: `node ${mcpEntry}`,
      newsroomCliCommand: `node ${cliEntry}`,
      configPath
    });
    const apply = rest.includes("--apply");
    const results = await runOrcaBootstrap(plan, { apply });
    process.stdout.write(JSON.stringify({ apply, steps: results }, null, 2) + "\n");
    return results.every((r) => r.ok) ? 0 : 1;
  }

  if (cmd === "proposals") {
    const config = await loadNewsroomConfig(configPath);
    const staging = new StagingQueue(config.client.dataDir);
    const list = await staging.listProposals();
    process.stdout.write(JSON.stringify({ count: list.length, proposals: list }, null, 2) + "\n");
    return 0;
  }

  if (cmd === "verify-proposals") {
    const config = await loadNewsroomConfig(configPath);
    const staging = new StagingQueue(config.client.dataDir);
    const executor = new ProposalExecutor(config.vault.path, staging);
    const channel = new OrcaChatChannel({
      botName: config.channel.orca?.botName ?? config.general.projectName
    });
    const results = await executor.verifyAndExecutePending(channel);
    process.stdout.write(JSON.stringify({ count: results.length, results }, null, 2) + "\n");
    return 0;
  }

  if (cmd === "approve" || cmd === "reject") {
    const proposalId = rest[0];
    if (!proposalId || proposalId.startsWith("--")) {
      process.stderr.write(`Usage: newsroom ${cmd} <proposal_id>\n`);
      return 1;
    }
    const config = await loadNewsroomConfig(configPath);
    const staging = new StagingQueue(config.client.dataDir);
    const executor = new ProposalExecutor(config.vault.path, staging);
    const out =
      cmd === "approve"
        ? await executor.approveManually(proposalId)
        : await executor.rejectManually(proposalId);
    process.stdout.write(JSON.stringify(out, null, 2) + "\n");
    return 0;
  }

  if (cmd === "backfill") {
    const config = await loadNewsroomConfig(configPath);
    const apply = rest.includes("--apply");
    const token = apply
      ? process.env[config.server.syncTokenEnv]
      : process.env[config.server.readTokenEnv];
    const client = new NewsroomServerClient({
      baseUrl: config.server.baseUrl,
      token
    });
    const { editions } = await client.listEditions(50);
    const plan = planOfflineBackfill(editions);
    if (!apply || plan.strategy === "none") {
      process.stdout.write(JSON.stringify({ apply, plan }, null, 2) + "\n");
      return 0;
    }

    for (const item of plan.orderedEditions) {
      await syncWorkspace({
        config,
        client,
        editionId: item.editionId,
        skipGitSync: rest.includes("--no-git")
      });
      await client.updateEditionState(item.editionId, {
        deliveryMode: plan.chatDeliveryMode === "summary" ? "summary" : "full",
        deliveryStatus: "delivered",
        publishedAt: new Date().toISOString()
      });
    }
    process.stdout.write(JSON.stringify({ apply: true, appliedCount: plan.orderedEditions.length, plan }, null, 2) + "\n");
    return 0;
  }

  if (cmd === "check-breaking") {
    // 供 Orca --precheck 使用：仅在 Server 返回 >=1 条待核实高优先级候选时退出 0 唤醒 Bot；
    // 无候选、未配置或 Server 不可达时静默退出 1（Orca 记为 skipped_precheck，零模型消耗）。
    try {
      const config = await loadNewsroomConfig(configPath);
      const client = new NewsroomServerClient({
        baseUrl: config.server.baseUrl,
        token: process.env[config.server.readTokenEnv]
      });
      const res = await client.listPendingBreakingCandidates(5);
      if (res.count > 0) {
        process.stdout.write(JSON.stringify(res) + "\n");
        return 0;
      }
      return 1;
    } catch {
      return 1;
    }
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
