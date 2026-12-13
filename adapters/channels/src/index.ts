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
  options?: { timeout?: number }
) => Promise<{ stdout: string; stderr: string }>;

export interface OrcaChatChannelOptions {
  botName: string;
  orcaCommand?: string;
  execFileImpl?: ExecFileLike;
}

const ACTION_INTENT_PATTERNS: Record<ProposedActionKind, RegExp> = {
  collect: /(收藏|加入收藏|存到收藏|保存.*卡片|bookmark|collect)/i,
  save_research: /(保存.*专题|存成专题|专题研究|保存.*研究|save\s+research)/i,
  track_event: /(跟进|持续关注|追踪|建立时间线|track\s+event)/i,
  update_preference: /(以后.*(关注|多看|少看|放最后|优先)|修改.*(偏好|关注)|调整.*(偏好|关注)|撤销.*偏好|preference)/i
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
  };
}

function normalizeForMatch(text: string): string {
  return text.normalize("NFC").toLowerCase().replace(/\s+/g, "");
}

/**
 * Orca Home Chat 通道适配器（首期默认实现）。
 * 基于 Orca 1.4.309 实测边界：
 * - 自动化使用 `--runs-in chat` 直出 Home Chat，不通过外部进程静默注入消息；
 * - 本人指令核验经 `orca bot chats` + `orca agent read` 只读核对最近真实 `role: "user"` 原始消息，
 *   彻底阻断文章正文、工具输出或模型幻觉伪造的个人写入指令。
 */
export class OrcaChatChannel implements DeliveryChannel {
  readonly id = "orca-chat";
  readonly supportsProactiveSegmentation = false;
  private readonly botName: string;
  private readonly orcaCommand: string;
  private readonly execFileImpl: ExecFileLike;

  constructor(options: OrcaChatChannelOptions) {
    this.botName = options.botName;
    this.orcaCommand = options.orcaCommand ?? process.env["ORCA_CLI_COMMAND"] ?? "orca";
    this.execFileImpl = options.execFileImpl ?? execFileAsync;
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const { stdout } = await this.execFileImpl(this.orcaCommand, ["--version"], { timeout: 5000 });
      return {
        ok: true,
        details: `Orca CLI reachable (${stdout.trim()}), target bot=${this.botName}`
      };
    } catch (error) {
      return {
        ok: false,
        details: `Orca CLI unreachable: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  async verifyLatestUserMessage(params: {
    expectedAction?: ProposedActionKind;
    expectedTarget: string;
    maxMessages?: number;
  }): Promise<{ verified: boolean; userMessageText?: string; reason?: string }> {
    try {
      const chatsOut = await this.execFileImpl(
        this.orcaCommand,
        ["bot", "chats", "--bot", this.botName, "--json"],
        { timeout: 10000 }
      );
      const chatsJson = JSON.parse(chatsOut.stdout) as BotChatsJson;
      const chats = chatsJson.result?.chats ?? [];
      const homeChat = chats.find((c) => c.home && !c.closed) ?? chats.find((c) => !c.closed);
      if (!homeChat) {
        return { verified: false, reason: `No open Home Chat found for bot "${this.botName}"` };
      }

      const limit = Math.min(Math.max(params.maxMessages ?? 12, 3), 50);
      const readOut = await this.execFileImpl(
        this.orcaCommand,
        ["agent", "read", `orca_session_id:${homeChat.id}`, "--limit", String(limit), "--json"],
        { timeout: 10000 }
      );
      const readJson = JSON.parse(readOut.stdout) as AgentReadJson;
      const entries = readJson.result?.entries ?? [];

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
      // 支持明确点名目标对象，或偏好变更场景下的泛化规则语句
      const targetMatched =
        targetNorm.length > 0 &&
        (msgNorm.includes(targetNorm) ||
          (params.expectedAction === "update_preference" &&
            ACTION_INTENT_PATTERNS.update_preference.test(latestUserMessage)));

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
