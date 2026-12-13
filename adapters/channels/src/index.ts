import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { DeliveryChannel } from "@orca-newsroom/contracts";

const execFileAsync = promisify(execFile);

export interface OrcaChatChannelOptions {
  botName: string;
  orcaCommand?: string;
}

/**
 * Orca Home Chat 通道适配器（首期默认实现）。
 * 基于 Orca 1.4.309 实测边界：
 * - 自动化使用 `--runs-in chat` 直出 Home Chat，不通过外部进程静默注入消息；
 * - 本人指令核验经 `orca bot chats` + `orca agent read` 只读核对最近 `role: "user"` 原始消息。
 */
export class OrcaChatChannel implements DeliveryChannel {
  readonly id = "orca-chat";
  readonly supportsProactiveSegmentation = false;
  private readonly botName: string;
  private readonly orcaCommand: string;

  constructor(options: OrcaChatChannelOptions) {
    this.botName = options.botName;
    this.orcaCommand = options.orcaCommand ?? process.env["ORCA_CLI_COMMAND"] ?? "orca";
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const { stdout } = await execFileAsync(this.orcaCommand, ["--version"], { timeout: 5000 });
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
}
