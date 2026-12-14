import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NewsroomConfig } from "@orca-newsroom/contracts";

const execFileAsync = promisify(execFile);

export interface OrcaBootstrapCommand {
  label: string;
  executable: string;
  args: string[];
}

/**
 * 基于 Orca 1.4.309 实测边界生成声明式跨设备引导计划：
 * 1. `orca bot tools add` 绑定 newsroom-mcp
 * 2. 早报 / 晚报使用 `--runs-in chat` 直出 Home Chat 绕开 8,000 字符便笺截断
 * 3. 重大快讯使用 `--trigger "<cron>" --precheck "newsroom check-breaking"` 实现零闲耗唤醒
 */
export function buildOrcaBootstrapPlan(
  config: NewsroomConfig,
  options: {
    mcpCommand: string;
    orcaCommand?: string;
    newsroomCliCommand?: string;
    configPath?: string;
  }
): OrcaBootstrapCommand[] {
  const orca = options.orcaCommand ?? process.env["ORCA_CLI_COMMAND"] ?? "orca";
  const botName = config.channel.orca?.botName ?? config.general.projectName;
  const tz = config.general.timezone;
  const runsIn = config.channel.orca?.runsIn ?? "chat";
  const newsroomBin = options.newsroomCliCommand ?? "newsroom";
  const quoteShellArg = (arg: string) => (/\s/.test(arg) ? `'${arg.replace(/'/g, `'\\''`)}'` : arg);
  const configFlag = options.configPath ? ` --config ${quoteShellArg(options.configPath)}` : "";

  return [
    {
      label: "Bind newsroom-mcp to Orca Bot",
      executable: orca,
      args: ["bot", "tools", "add", options.mcpCommand, "--name", "newsroom", "--bot", botName, "--json"]
    },
    {
      label: "Create morning edition automation",
      executable: orca,
      args: [
        "automations",
        "create",
        "--bot",
        botName,
        "--name",
        `${config.general.projectName} · 早报`,
        "--runs-in",
        runsIn,
        "--trigger",
        "daily",
        "--time",
        config.schedule.morningPublish,
        "--timezone",
        tz,
        "--prompt",
        "按 newsroom Skill 的 morning-report.md 流程读取当期早报清单、原始简报、早间榜单与阅读偏好，逐条核实原文后先调用 stage_edition_draft 交接完整定稿，再在 Home Chat 按栏目输出今日完整早报。",
        "--json"
      ]
    },
    {
      label: "Create evening edition automation",
      executable: orca,
      args: [
        "automations",
        "create",
        "--bot",
        botName,
        "--name",
        `${config.general.projectName} · 晚报`,
        "--runs-in",
        runsIn,
        "--trigger",
        "daily",
        "--time",
        config.schedule.eveningPublish,
        "--timezone",
        tz,
        "--prompt",
        "按 newsroom Skill 的 evening-report.md 流程核对早报待确认事项、白天新增原文与同口径早晚榜单变化，先调用 stage_edition_draft 交接完整定稿，再在 Home Chat 按栏目输出今日完整晚报。",
        "--json"
      ]
    },
    {
      label: "Create zero-idle breaking news automation",
      executable: orca,
      args: [
        "automations",
        "create",
        "--bot",
        botName,
        "--name",
        `${config.general.projectName} · 重大快讯`,
        "--runs-in",
        runsIn,
        "--trigger",
        config.schedule.breakingCheckCron,
        "--precheck",
        `${newsroomBin} check-breaking${configFlag}`,
        "--precheck-timeout",
        "30",
        "--timezone",
        tz,
        "--prompt",
        "按 newsroom Skill 的 breaking-news.md 流程核实高优先级快讯候选，确认一手证据且无重复提醒后立即推送简明快讯。",
        "--json"
      ]
    }
  ];
}

export async function runOrcaBootstrap(
  plan: OrcaBootstrapCommand[],
  options: { apply?: boolean } = {}
): Promise<Array<{ label: string; command: string; executed: boolean; ok: boolean; output?: string }>> {
  const results: Array<{
    label: string;
    command: string;
    executed: boolean;
    ok: boolean;
    output?: string;
  }> = [];

  for (const step of plan) {
    const commandStr = `${step.executable} ${step.args.map((a) => (a.includes(" ") ? JSON.stringify(a) : a)).join(" ")}`;
    if (!options.apply) {
      results.push({ label: step.label, command: commandStr, executed: false, ok: true });
      continue;
    }
    try {
      const { stdout } = await execFileAsync(step.executable, step.args, { timeout: 30000 });
      results.push({ label: step.label, command: commandStr, executed: true, ok: true, output: stdout.trim() });
    } catch (error) {
      results.push({
        label: step.label,
        command: commandStr,
        executed: true,
        ok: false,
        output: error instanceof Error ? error.message : String(error)
      });
    }
  }

  return results;
}
