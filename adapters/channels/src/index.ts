import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DeliveryChannel, ProposedActionKind } from "@orca-newsroom/contracts";

export * from "./telegram.js";
export * from "./feishu.js";
export * from "./webhook.js";

const execFileAsync = promisify(execFile);

export type ExecFileLike = (
  file: string,
  args: string[],
  options?: { timeout?: number; maxBuffer?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface OrcaChatChannelOptions {
  botName: string;
  runsIn?: "chat" | "new";
  orcaCommand?: string;
  execFileImpl?: ExecFileLike;
}

const ACTION_INTENT_PATTERNS: Record<ProposedActionKind, RegExp> = {
  collect: /(收藏|加入收藏|存到收藏|保存.*卡片|bookmark|collect)/i,
  save_research: /(保存.*专题|存成专题|专题研究|保存.*研究|save\s+research)/i,
  track_event: /(跟进|持续关注|追踪|建立时间线|track\s+event)/i,
  update_preference: /^(?:请)?(?:以后|今后|从现在起)(?:重点关注|关注|多看|少看|优先(?:报道|关注)?|减少|增加)|^(?:请)?(?:修改|调整)(?:阅读偏好|关注主题)[：:]/i
};

interface BotChatsJson {
  ok?: boolean;
  result?: {
    chats?: Array<{ id: string; home?: boolean; closed?: boolean }>;
  };
}

interface AgentReadJson {
  ok?: boolean;
  result?: {
    entries?: Array<{ kind?: string; role?: string; text?: string }>;
    state?: string;
  };
}

interface BotListJson {
  ok?: boolean;
  result?: {
    bots?: Array<{ id: string; name: string }>;
  };
}

interface AutomationsListJson {
  ok?: boolean;
  result?: {
    automations?: Array<{
      id: string;
      name?: string;
      bot?: { botId?: string; runsIn?: string; resultsTo?: string };
    }>;
  };
}

interface AutomationRunsJson {
  ok?: boolean;
  result?: {
    runs?: Array<{
      id?: string;
      status?: string;
      outputSnapshot?: {
        content?: string;
        truncated?: boolean;
      } | null;
    }>;
  };
}

function normalizeForMatch(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, "");
}

function normalizeLineEndings(text: string): string {
  return text.replace(/\r\n/g, "\n").trim();
}

/**
 * 容忍模型复述长文时偶发的标点全半角/顿号逗号分号/空白微调，同时严格保留实体与数字。
 */
function normalizeAssistantPunctuation(text: string): string {
  return normalizeLineEndings(text)
    .normalize("NFC")
    .replace(/[，,；;、]/g, ",")
    .replace(/[：:]/g, ":")
    .replace(/[（(]/g, "(")
    .replace(/[）)]/g, ")")
    .replace(/[“”「」『』"]/g, '"')
    .replace(/[‘’']/g, "'")
    .replace(/[—–]+/g, "-")
    .replace(/[ \t]+/g, " ")
    .replace(/\n{2,}/g, "\n")
    .trim();
}

function bigramDiceSimilarity(a: string, b: string): number {
  const s1 = a.replace(/\s+/g, "");
  const s2 = b.replace(/\s+/g, "");
  if (!s1 || !s2) return 0;
  if (s1 === s2) return 1;
  if (s1.length < 2 || s2.length < 2) return 0;
  const counts = new Map<string, number>();
  for (let i = 0; i < s1.length - 1; i++) {
    const bg = s1.slice(i, i + 2);
    counts.set(bg, (counts.get(bg) ?? 0) + 1);
  }
  let intersection = 0;
  for (let i = 0; i < s2.length - 1; i++) {
    const bg = s2.slice(i, i + 2);
    const left = counts.get(bg) ?? 0;
    if (left > 0) {
      intersection += 1;
      counts.set(bg, left - 1);
    }
  }
  return (2 * intersection) / (s1.length - 1 + (s2.length - 1));
}

export function isMatchingAssistantReply(actualRaw: string, expectedRaw: string): boolean {
  const actual = normalizeLineEndings(actualRaw);
  const expected = normalizeLineEndings(expectedRaw);
  if (!actual || !expected) return false;
  if (actual === expected) return true;

  // 若预期文本带有机器尾注 `知讯 · <ref>`，实际回复必须完整保留该尾注以防截断或错配期次。
  const footerMatch = expected.match(/(?:^|\n)(知讯\s*·\s*[^\n]+)$/);
  if (footerMatch?.[1]) {
    const footer = footerMatch[1].trim();
    if (!actual.includes(footer)) return false;
  }

  // 若预期摘要带有 `obsidian://open?...` 尾链，实际回复必须完整包含该链接（同时证明期次匹配且未截断）。
  const obsidianMatch = expected.match(/obsidian:\/\/open\?[^\s)]+/);
  if (obsidianMatch?.[0] && !actual.includes(obsidianMatch[0])) {
    return false;
  }

  const normActual = normalizeAssistantPunctuation(actual);
  const normExpected = normalizeAssistantPunctuation(expected);
  if (normActual === normExpected) return true;

  // 短消息不走模糊相似度匹配，防止把极短文本误认成完整送达。
  if (normExpected.length < 120) return false;

  const minLen = Math.min(normActual.length, normExpected.length);
  const maxLen = Math.max(normActual.length, normExpected.length);
  if (maxLen === 0 || minLen / maxLen < 0.88) return false;

  const firstExpectedLine = normExpected.split("\n")[0]?.trim() ?? "";
  if (firstExpectedLine.startsWith("# ") && !normActual.includes(firstExpectedLine)) {
    return false;
  }

  return bigramDiceSimilarity(normActual, normExpected) >= 0.9;
}

/**
 * Orca Home Chat 通道适配器（默认交互通道实现）。
 * - 支持 `runs_in = "new"`（独立会话出刊并通过 `--results-to chat` 回传 Home Chat，防日常聊天打断）
 *   与 `runs_in = "chat"`（直出 Home Chat）两种模式；
 * - 助手回执核验先核对 Home Chat 助手消息，未命中时再核对该 Bot 下 `resultsTo = "chat"` 的已完成自动化输出快照；
 * - 本人指令核验严格限定仅从 Home Chat 读取真实 `role: "user"` 原始消息，阻断文章正文或工具输出伪造指令。
 */
export class OrcaChatChannel implements DeliveryChannel {
  readonly id = "orca-chat";
  readonly supportsProactiveSegmentation = false;
  private readonly botName: string;
  private readonly runsIn: "chat" | "new";
  private readonly orcaCommand: string;
  private readonly execFileImpl: ExecFileLike;

  constructor(options: OrcaChatChannelOptions) {
    this.botName = options.botName;
    this.runsIn = options.runsIn ?? "chat";
    this.orcaCommand = options.orcaCommand ?? process.env["ORCA_CLI_COMMAND"] ?? "orca";
    this.execFileImpl = options.execFileImpl ?? execFileAsync;
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const { stdout } = await this.execFileImpl(this.orcaCommand, ["--version"], { timeout: 5000 });
      return {
        ok: true,
        details: `Orca CLI reachable (${stdout.trim()}), target bot=${this.botName} (runs_in=${this.runsIn})`
      };
    } catch (error) {
      return {
        ok: false,
        details: `Orca CLI unreachable: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  private async listBotAutomations(resultsToFilter?: string): Promise<Array<{ id: string }>> {
    try {
      const [botsOut, autosOut] = await Promise.all([
        this.execFileImpl(this.orcaCommand, ["bot", "list", "--json"], { timeout: 10000, maxBuffer: 4 * 1024 * 1024 }),
        this.execFileImpl(this.orcaCommand, ["automations", "list", "--json"], {
          timeout: 10000,
          maxBuffer: 8 * 1024 * 1024
        })
      ]);
      const botsJson = JSON.parse(botsOut.stdout) as BotListJson;
      const targetBot = (botsJson.result?.bots ?? []).find((b) => b.name === this.botName);
      if (!targetBot?.id) return [];

      const autosJson = JSON.parse(autosOut.stdout) as AutomationsListJson;
      return (autosJson.result?.automations ?? [])
        .filter(
          (a) =>
            a.bot?.botId === targetBot.id &&
            (!resultsToFilter || a.bot?.resultsTo === resultsToFilter)
        )
        .map((a) => ({ id: a.id }));
    } catch {
      return [];
    }
  }

  private async hasMatchingAutomationOutput(expected: string): Promise<boolean> {
    const automations = await this.listBotAutomations("chat");
    for (const auto of automations) {
      try {
        const runsOut = await this.execFileImpl(
          this.orcaCommand,
          ["automations", "runs", "--id", auto.id, "--json"],
          { timeout: 10000, maxBuffer: 8 * 1024 * 1024 }
        );
        const runsJson = JSON.parse(runsOut.stdout) as AutomationRunsJson;
        const completed = (runsJson.result?.runs ?? [])
          .filter((r) => r.status === "completed" && r.outputSnapshot && !r.outputSnapshot.truncated)
          .slice(0, 5);
        for (const run of completed) {
          const content = run.outputSnapshot?.content;
          if (typeof content === "string" && isMatchingAssistantReply(content, expected)) {
            return true;
          }
        }
      } catch {
        // Ignore single automation lookup error and continue checking remaining ones
      }
    }
    return false;
  }

  private async hasRunningBotAutomation(): Promise<boolean> {
    const automations = await this.listBotAutomations();
    for (const auto of automations) {
      try {
        const runsOut = await this.execFileImpl(
          this.orcaCommand,
          ["automations", "runs", "--id", auto.id, "--json"],
          { timeout: 10000, maxBuffer: 8 * 1024 * 1024 }
        );
        const runsJson = JSON.parse(runsOut.stdout) as AutomationRunsJson;
        const latest = (runsJson.result?.runs ?? []).slice(0, 5);
        if (latest.some((r) => r.status === "running" || r.status === "queued" || r.status === "starting")) {
          return true;
        }
      } catch {
        // Best-effort check
      }
    }
    return false;
  }

  private async readHomeChatResult(maxMessages: number) {
    const chatsOut = await this.execFileImpl(
      this.orcaCommand,
      ["bot", "chats", "--bot", this.botName, "--json"],
      { timeout: 10000, maxBuffer: 8 * 1024 * 1024 }
    );
    const chatsJson = JSON.parse(chatsOut.stdout) as BotChatsJson;
    const chats = chatsJson.result?.chats ?? [];
    const homeChat = chats.find((c) => c.home && !c.closed);
    if (!homeChat) {
      throw new Error("No open Home Chat for this bot");
    }
    const limit = Math.min(Math.max(maxMessages, 1), 100);
    const readOut = await this.execFileImpl(
      this.orcaCommand,
      ["agent", "read", `orca_session_id:${homeChat.id}`, "--limit", String(limit), "--json"],
      { timeout: 10000, maxBuffer: 8 * 1024 * 1024 }
    );
    const readJson = JSON.parse(readOut.stdout) as AgentReadJson;
    if (!readJson.result?.entries) throw new Error("Missing Orca conversation");
    return readJson.result;
  }

  private async readHomeChat(maxMessages: number) {
    const res = await this.readHomeChatResult(Math.max(maxMessages, 3));
    return res.entries ?? [];
  }

  async getChatState(): Promise<"working" | "done" | "unknown"> {
    try {
      const res = await this.readHomeChatResult(1);
      if (res.state === "working") return "working";
      if (await this.hasRunningBotAutomation()) return "working";
      if (res.state === "done") return "done";
      return "unknown";
    } catch {
      if (await this.hasRunningBotAutomation()) return "working";
      return "unknown";
    }
  }

  async hasAssistantMessage(markdown: string): Promise<boolean> {
    const expected = normalizeLineEndings(markdown);
    if (!expected) return false;
    const entries = await this.readHomeChat(100);
    const matchedInHome = entries.some(
      (entry) =>
        entry.kind === "message" &&
        entry.role === "assistant" &&
        typeof entry.text === "string" &&
        isMatchingAssistantReply(entry.text, expected)
    );
    if (matchedInHome) return true;
    return await this.hasMatchingAutomationOutput(expected);
  }

  async verifyLatestUserMessage(params: {
    expectedAction?: ProposedActionKind;
    expectedTarget: string;
    maxMessages?: number;
  }): Promise<{ verified: boolean; userMessageText?: string; reason?: string }> {
    try {
      const entries = await this.readHomeChat(params.maxMessages ?? 12);
      // 仅提取真实用户消息，忽略所有 assistant 回复与 tool 输出
      const userMessages = entries
        .filter((e) => e.kind === "message" && e.role === "user" && typeof e.text === "string")
        .map((e) => e.text!.trim())
        .filter(Boolean);

      if (userMessages.length === 0) {
        return { verified: false, reason: "No recent human user message found in Home Chat" };
      }

      const latestUserMessage = userMessages[userMessages.length - 1]!;

      if (params.expectedAction) {
        const pattern = ACTION_INTENT_PATTERNS[params.expectedAction];
        if (!pattern.test(latestUserMessage)) {
          return {
            verified: false,
            userMessageText: latestUserMessage,
            reason: `Latest user message does not contain explicit intent for action "${params.expectedAction}"`
          };
        }
      }

      const targetNorm = normalizeForMatch(params.expectedTarget);
      const msgNorm = normalizeForMatch(latestUserMessage);
      let targetMatched = targetNorm.length > 0 && msgNorm.includes(targetNorm);
      if (params.expectedAction === "update_preference") {
        // 只接受整句明确指令或其完整宾语，复合、转述、询问和否定留给人工确认。
        const command = msgNorm.replace(/[。！!]$/, "");
        const prefix = command.match(ACTION_INTENT_PATTERNS.update_preference)?.[0] ?? "";
        const subject = command.slice(prefix.length);
        const target = targetNorm.replace(/[。！!]$/, "");
        targetMatched = Boolean(prefix && subject) && !/[？?，,；;。！!“”「」`]/u.test(command) &&
          !/[\r\n]/.test(latestUserMessage) && !/(?:不要|取消|是否|能否|吗$|别再)/u.test(subject) &&
          (target === subject || target === command);
      }

      if (!targetMatched) {
        return {
          verified: false,
          userMessageText: latestUserMessage,
          reason: `Latest user message does not reference target "${params.expectedTarget}"`
        };
      }

      return {
        verified: true,
        userMessageText: latestUserMessage
      };
    } catch (error) {
      return {
        verified: false,
        reason: `Orca verification error: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }
}
