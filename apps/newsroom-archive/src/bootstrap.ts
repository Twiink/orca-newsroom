import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { NewsroomConfig } from "@orca-newsroom/contracts";

const execFileAsync = promisify(execFile);

export function shellQuote(arg: string): string {
  return /^[a-zA-Z0-9._/:-]+$/.test(arg) ? arg : "'" + arg.replace(/'/g, "'\\''") + "'";
}

export interface OrcaBootstrapCommand {
  label: string;
  executable: string;
  args: string[];
}

/**
 * 生成声明式跨设备 Orca Bot 引导计划：
 * 1. `orca bot tools add` 绑定 newsroom-mcp
 * 2. 早报 / 晚报默认支持 `--runs-in new --results-to chat`（每次全新独立会话，避免日常聊天打断出刊，摘要自动回传 Home Chat）
 *    或 `--runs-in chat`（直出 Home Chat）
 * 3. 快讯预检运行 check-breaking --process，归档、核对回执与健康看门狗后按需唤醒模型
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
  const runsIn = config.channel.orca?.runsIn ?? "new";
  const newsroomBin = options.newsroomCliCommand ?? "newsroom";
  const configFlag = options.configPath ? ` --config ${shellQuote(options.configPath)}` : "";

  return [
    {
      label: "Bind newsroom-mcp to Orca Bot",
      executable: orca,
      args: ["bot", "tools", "add", options.mcpCommand + configFlag, "--name", "newsroom", "--bot", botName, "--json"]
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
        "--results-to",
        "chat",
        "--trigger",
        "daily",
        "--time",
        config.schedule.morningPublish,
        "--precheck",
        `${newsroomBin} check-primary${configFlag}`,
        "--timezone",
        tz,
        "--prompt",
        "按 newsroom Skill 的 morning-report.md 流程读取当期早报清单、原始简报、早间榜单、Follow Builders 与阅读偏好，分板块核实原文后使用 write_edition_section 逐章撰写详尽报告（重大国际政治/大国动向与隔夜重要政务按需增量深解，不压缩技术与开源板块），再调用 finalize_edition_draft 组装定稿并提交 1,500–2,800 字摘要；若工具返回 chatCopy，将其作为独立消息原样输出到 Home Chat，否则由归档程序投递。",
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
        "--results-to",
        "chat",
        "--trigger",
        "daily",
        "--time",
        config.schedule.eveningPublish,
        "--precheck",
        `${newsroomBin} check-primary${configFlag}`,
        "--timezone",
        tz,
        "--prompt",
        "按 newsroom Skill 的 evening-report.md 流程核对早报待确认事项、白天新增原文、国家政治与宏观政策解读、国内论坛讨论、全频道 iDaily 简报、Follow Builders 与早晚榜单变化，使用 write_edition_section 逐章撰写详尽报告（国家政治与宏观政策按需增量深解，不压缩其他板块），再调用 finalize_edition_draft 组装定稿并提交 1,500–2,800 字摘要；若工具返回 chatCopy，将其作为独立消息原样输出到 Home Chat，否则由归档程序投递。",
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
        "--results-to",
        "chat",
        "--trigger",
        config.schedule.breakingCheckCron,
        "--precheck",
        `${newsroomBin} check-breaking --process${configFlag}`,
        "--precheck-timeout",
        "90",
        "--timezone",
        tz,
        "--prompt",
        "调用 get_pending_work。先将返回的 alerts（如有）逐条整理为简洁无 emoji 的异常通知输出到 Home Chat（写明异常对象、原因与建议操作）。再按 newsroom Skill 的 breaking-news.md 逐条核实 candidates，调用 stage_breaking_decision 提交 publish 或 dismiss，逐条原样输出非空 chatCopy。按原截稿时间补编 missing 中的期次并调用 stage_edition_draft，补编时等待归档。将 chat 中每条补报独立原样输出（含末行）。",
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
