import type {
  DeliveryChannel,
  DeliveryMode,
  DeliveryReceipt,
  DeliverySegment,
  EditionId
} from "@orca-newsroom/contracts";

export interface TelegramBotChannelOptions {
  botToken: string;
  chatId: string;
  apiBaseUrl?: string;
  fetchImpl?: typeof fetch;
}

/**
 * Telegram Bot 主动分段投递通道适配器（每条上限 4096 字符）。
 */
export class TelegramBotChannel implements DeliveryChannel {
  readonly id = "telegram";
  readonly supportsProactiveSegmentation = true;
  readonly maxMessageCodeUnits = 4096;
  private readonly botToken: string;
  private readonly chatId: string;
  private readonly apiBaseUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: TelegramBotChannelOptions) {
    this.botToken = options.botToken;
    this.chatId = options.chatId;
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://api.telegram.org").replace(/\/+$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const res = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.botToken}/getMe`);
      if (!res.ok) {
        return { ok: false, details: `Telegram getMe HTTP ${res.status}` };
      }
      const data = (await res.json()) as { ok?: boolean; result?: { username?: string } };
      return {
        ok: Boolean(data.ok),
        details: data.ok ? `Telegram bot @${data.result?.username ?? "unknown"} ready` : "Telegram auth failed"
      };
    } catch (error) {
      return {
        ok: false,
        details: `Telegram check failed: ${error instanceof Error ? error.message : String(error)}`
      };
    }
  }

  async deliver(params: {
    editionId?: EditionId;
    mode: DeliveryMode;
    segments: DeliverySegment[];
  }): Promise<DeliveryReceipt> {
    const messageIds: string[] = [];
    for (const seg of params.segments) {
      const res = await this.fetchImpl(`${this.apiBaseUrl}/bot${this.botToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: this.chatId,
          text: seg.markdown,
          parse_mode: "Markdown",
          disable_web_page_preview: true
        })
      });
      if (!res.ok) {
        return {
          channel: this.id,
          editionId: params.editionId,
          mode: params.mode,
          status: messageIds.length > 0 ? "partial" : "failed",
          messageIds,
          error: `Telegram sendMessage failed at segment ${seg.index}/${seg.total}: HTTP ${res.status}`
        };
      }
      const json = (await res.json()) as { ok?: boolean; result?: { message_id?: number } };
      if (!json.ok) {
        return {
          channel: this.id,
          editionId: params.editionId,
          mode: params.mode,
          status: messageIds.length > 0 ? "partial" : "failed",
          messageIds,
          error: `Telegram rejected segment ${seg.index}/${seg.total}`
        };
      }
      if (json.result?.message_id !== undefined) {
        messageIds.push(String(json.result.message_id));
      }
    }

    return {
      channel: this.id,
      editionId: params.editionId,
      mode: params.mode,
      status: "delivered",
      deliveredAt: new Date().toISOString(),
      messageIds
    };
  }
}
