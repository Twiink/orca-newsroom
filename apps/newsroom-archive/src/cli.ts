#!/usr/bin/env node
import path from "node:path";
import { NewsroomServerClient } from "@orca-newsroom/client-sdk";
import type { EditionId } from "@orca-newsroom/contracts";
import { Handoff, StagingQueue, VaultFtsIndex } from "@orca-newsroom/core";
import {
  clearCommandFailures,
  readAlertState,
  readRecentErrors,
  recordCommandFailure,
  sanitizeAlertText
} from "./alerts.js";
import { listBackfill, processPending, withArchiveLock } from "./process.js";
import { configuredChannel } from "./channels.js";
import { buildOrcaBootstrapPlan, runOrcaBootstrap, shellQuote } from "./bootstrap.js";
import { loadNewsroomConfig, resolveDefaultConfigPath } from "./config.js";
import { runDoctor } from "./doctor.js";
import { ProposalExecutor } from "./proposals.js";
import { initWorkspace, syncWorkspace, verifyPrimary } from "./sync.js";

const HELP_TEXT = `newsroom - Orca Newsroom (知讯) CLI

Usage:
  newsroom <command> [options]

Commands:
  doctor                          检查本机运行环境、配置、Server、Orca CLI 与 Vault 同步状态
  status                          查看近期期次状态、在途投递、暂存队列、告警状态与近期故障日志
  init [--vault <dir>] [--claim] [--restore]  初始化本机，可从 S3 恢复并接管租约
  sync [--edition <id>] [--local] [--verify]
                                  同步原件、归档定稿与事件、重建 FTS 并按配置执行 Git 或 S3 同步
  bootstrap-orca [--apply] [--mcp-command <cmd>] [--newsroom-cli <cmd>]
                                  预览（默认 dry-run）或执行 Orca Bot 工具绑定与早晚报/快讯日程创建
                                  两个命令参数用于让 Orca 启动的进程经包装脚本加载凭据环境变量
  proposals                       列出本地受保护队列中的待审个人指令提案
  verify-proposals                通过 Orca 原始用户消息独立核验并执行合法提案（自动拦截注入指令）
  approve <proposal_id>           人工批准并落盘指定提案（适用于非 Orca 通道或兜底确认）
  reject <proposal_id>            驳回指定待审提案
  backfill [--apply]              查看积压或启动补编与补报，核实送达后记账
  process                         处理定稿、快讯和回执
    --retry-unknown <key>         确认该段未送达后重试，或请求重新输出指定 Orca 消息
    --confirm-sent <key>          已人工核实未知段送达，继续处理余下分段
  check-primary                   核对当前主机租约
  check-breaking [--process]      Orca 预检，可先处理归档、快讯与补报，需模型参与才返回 0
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
    return checks.every((c) => c.ok) ? 0 : 1;
  }

  if (cmd === "status") {
    const config = await loadNewsroomConfig(configPath);
    const handoff = new Handoff(config.client.dataDir);
    const staging = new StagingQueue(config.client.dataDir);
    const outKeys = await handoff.keys("out-");
    const nowMs = Date.now();
    const outbox = await Promise.all(
      outKeys.map(async (key) => {
        const item = await handoff.read<{
          reference?: string;
          channel?: string;
          mode?: string;
          createdAt?: string;
          deliveredAt?: string;
          inFlight?: boolean;
          editions?: Array<{ id: EditionId }>;
        }>(key);
        const stat = await handoff.stat(key);
        const createdMs = item?.createdAt ? Date.parse(item.createdAt) : (stat?.mtimeMs ?? nowMs);
        const ageMinutes = Number.isFinite(createdMs) ? Math.max(0, Math.floor((nowMs - createdMs) / 60_000)) : 0;
        return {
          key,
          reference: item?.reference ?? key,
          channel: item?.channel ?? "unknown",
          mode: item?.mode ?? "unknown",
          inFlight: Boolean(item?.inFlight),
          deliveredAt: item?.deliveredAt ?? null,
          createdAt: item?.createdAt ?? new Date(createdMs).toISOString(),
          ageMinutes
        };
      })
    );
    const stagedDrafts = (await staging.listStagedDrafts()).map((s) => ({
      stagedId: s.stagedId,
      editionId: s.draft.editionId,
      revision: s.draft.revision,
      stagedAt: s.stagedAt
    }));
    const alertState = await readAlertState(config.client.dataDir);
    const recentErrors = await readRecentErrors(config.client.dataDir, 10);
    let recentEditions: unknown[] = [];
    let pendingBreakingCount: number | null = null;
    let serverError: string | null = null;
    try {
      const client = new NewsroomServerClient({
        baseUrl: config.server.baseUrl,
        token: process.env[config.server.readTokenEnv]
      });
      const [{ editions }, breaking] = await Promise.all([
        client.listEditions(6),
        client.listPendingBreakingCandidates(20)
      ]);
      recentEditions = editions.map((e) => ({
        editionId: e.editionId,
        archiveStatus: e.archiveStatus,
        deliveryStatus: e.deliveryStatus,
        deliveryMode: e.deliveryMode,
        draftRevision: e.draftRevision,
        finalizedAt: e.finalizedAt,
        publishedAt: e.publishedAt,
        missingSourceCount: e.manifest.missingSources.length
      }));
      pendingBreakingCount = breaking.count;
    } catch (err) {
      serverError = sanitizeAlertText(err instanceof Error ? err.message : String(err));
    }
    process.stdout.write(
      JSON.stringify(
        {
          checkedAt: new Date(nowMs).toISOString(),
          serverError,
          recentEditions,
          pendingBreakingCount,
          outbox,
          stagedDrafts,
          alertState,
          recentErrors
        },
        null,
        2
      ) + "\n"
    );
    return serverError || outbox.some((o) => o.ageMinutes >= 10) || Object.keys(alertState.sent).length > 0 ? 2 : 0;
  }

  if (cmd === "init") {
    const res = await initWorkspace({
      configPath,
      exampleConfigPath: path.resolve(repoRoot, "config/newsroom.example.toml"),
      presetDir: path.resolve(repoRoot, "presets/zh-dev"),
      vaultPath: getFlagValue(rest, "--vault"),
      serverUrl: getFlagValue(rest, "--server"),
      claimLease: rest.includes("--claim"),
      restore: rest.includes("--restore")
    });
    process.stdout.write(JSON.stringify(res, null, 2) + "\n");
    return 0;
  }

  if (cmd === "sync") {
    const config = await loadNewsroomConfig(configPath);
    const editionId = getFlagValue(rest, "--edition") as EditionId | undefined;
    const summary = await withArchiveLock(config.client.dataDir, () => syncWorkspace({
      config,
      editionId,
      skipRemote: rest.includes("--local"),
      skipGitSync: rest.includes("--no-git")
    }));
    let verifiedProposals: unknown[] | undefined;
    if (rest.includes("--verify")) {
      const staging = new StagingQueue(config.client.dataDir);
      const executor = new ProposalExecutor(config.vault.path, staging);
      const channel = configuredChannel(config);
      verifiedProposals = await executor.verifyAndExecutePending(channel);
    }
    if (verifiedProposals) {
      await clearCommandFailures(config.client.dataDir, "verify-proposals");
    }
    await clearCommandFailures(config.client.dataDir, "sync");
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
    const customMcpCommand = getFlagValue(rest, "--mcp-command");
    const customCliCommand = getFlagValue(rest, "--newsroom-cli");
    const plan = buildOrcaBootstrapPlan(config, {
      mcpCommand: customMcpCommand ?? `${shellQuote(process.execPath)} ${shellQuote(mcpEntry)}`,
      newsroomCliCommand: customCliCommand ?? `${shellQuote(process.execPath)} ${shellQuote(cliEntry)}`,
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
    const results = await withArchiveLock(config.client.dataDir, async () => {
      const staging = new StagingQueue(config.client.dataDir);
      const executor = new ProposalExecutor(config.vault.path, staging);
      const channel = configuredChannel(config);
      const list = await executor.verifyAndExecutePending(channel);
      if (list.some((r) => r.executed)) {
        const fts = new VaultFtsIndex(path.join(config.client.dataDir, "fts-cache.sqlite"));
        try {
          await fts.rebuildFromVault(config.vault.path);
        } finally {
          fts.close();
        }
      }
      return list;
    });
    await clearCommandFailures(config.client.dataDir, "verify-proposals");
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

  if (cmd === "backfill" || cmd === "process" || (cmd === "check-breaking" && rest.includes("--process"))) {
    const retryUnknown = getFlagValue(rest, "--retry-unknown");
    const confirmSent = getFlagValue(rest, "--confirm-sent");
    const manual = rest.filter((arg) => ["--retry-unknown", "--confirm-sent"].includes(arg));
    if (manual.length && (cmd !== "process" || manual.length !== 1 ||
        !/^out-(?:breaking-)?[a-f0-9]{64}$/.test(retryUnknown ?? confirmSent ?? ""))) {
      throw new Error("请指定一项 process 返回的投递 key");
    }
    const config = await loadNewsroomConfig(configPath);
    if (cmd === "backfill" && !rest.includes("--apply")) {
      const client = new NewsroomServerClient({
        baseUrl: config.server.baseUrl, token: process.env[config.server.readTokenEnv]
      });
      process.stdout.write(JSON.stringify({ apply: false, plan: await listBackfill(client) }, null, 2) + "\n");
      return 0;
    }
    const result = await processPending({
      config, backfill: cmd === "backfill", precheck: cmd === "check-breaking", skipGitSync: rest.includes("--no-git"),
      retryUnknown, confirmSent
    });
    if (cmd === "check-breaking") {
      // 只向预检查输出计数，正文由只读 MCP 工具返回。
      if (result.blocked.length) process.stderr.write("暂存稿待核对 " + result.blocked.join(", ") + "\n");
      process.stdout.write(JSON.stringify({ count: result.count }) + "\n");
      return result.count ? 0 : 1;
    }
    process.stdout.write(JSON.stringify(result, null, 2) + "\n");
    return result.blocked.length || result.missing.length || result.deliveries.some((d) => d.status !== "delivered") ? 2 : 0;
  }

  if (cmd === "check-primary") {
    const config = await loadNewsroomConfig(configPath);
    const client = new NewsroomServerClient({
      baseUrl: config.server.baseUrl, token: process.env[config.server.syncTokenEnv]
    });
    await verifyPrimary(config, client);
    await clearCommandFailures(config.client.dataDir, "check-primary");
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

const ALERTABLE_COMMANDS = new Set(["check-primary", "check-breaking", "sync", "verify-proposals", "process"]);

main(process.argv.slice(2))
  .then((code) => {
    process.exitCode = code;
  })
  .catch(async (err) => {
    const argv = process.argv.slice(2);
    const cmd = argv[0] ?? "help";
    const rest = argv.slice(1);
    const message = sanitizeAlertText(err instanceof Error ? err.message.split("\n")[0]! : "执行失败");
    console.error("newsroom CLI error:", message);
    if (ALERTABLE_COMMANDS.has(cmd)) {
      try {
        const configPath = resolveDefaultConfigPath(getFlagValue(rest, "--config"));
        const config = await loadNewsroomConfig(configPath);
        await recordCommandFailure(config.client.dataDir, cmd, err);
      } catch {
        // Ignore secondary alert failure if config is unreadable
      }
    }
    process.exitCode = 1;
  });
