import type {
  DeliveryChannel,
  DeliveryMode,
  DeliveryReceipt,
  DeliverySegment,
  EditionId
} from "@orca-newsroom/contracts";

export interface FeishuWebhookChannelOptions {
  webhookUrl: string;
  fetchImpl?: typeof fetch;
}

/**
 * 飞书自定义机器人 Webhook 主动分段投递通道适配器。
 */
export class FeishuWebhookChannel implements DeliveryChannel {
  readonly id = "feishu";
  readonly supportsProactiveSegmentation = true;
  readonly maxMessageCodeUnits = 4000;
  private readonly webhookUrl: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: FeishuWebhookChannelOptions) {
    this.webhookUrl = options.webhookUrl;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    const valid = /^https:\/\/open\.(feishu\.cn|larksuite\.com)\//.test(this.webhookUrl);
    return {
      ok: valid,
      details: valid ? "Feishu webhook URL format valid" : "Feishu webhook URL must start with https://open.feishu.cn/ or https://open.larksuite.com/"
    };
  }

  async deliver(params: {
    editionId?: EditionId;
    mode: DeliveryMode;
    segments: DeliverySegment[];
  }): Promise<DeliveryReceipt> {
    const messageIds: string[] = [];
    for (const seg of params.segments) {
      const res = await this.fetchImpl(this.webhookUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          msg_type: "interactive",
          card: {
            header: {
              title: { tag: "plain_text", content: seg.title }
            },
            elements: [
              {
                tag: "markdown",
                content: seg.markdown
              }
            ]
          }
        })
      });
      if (!res.ok) {
        return {
          channel: this.id,
          editionId: params.editionId,
          mode: params.mode,
          status: messageIds.length > 0 ? "partial" : "failed",
          messageIds,
          error: `Feishu webhook failed at segment ${seg.index}/${seg.total}: HTTP ${res.status}`
        };
      }
      const data = (await res.json()) as { code?: number; msg?: string };
      if (data.code && data.code !== 0) {
        return {
          channel: this.id,
          editionId: params.editionId,
          mode: params.mode,
          status: messageIds.length > 0 ? "partial" : "failed",
          messageIds,
          error: `Feishu API error ${data.code}: ${data.msg ?? "unknown"}`
        };
      }
      messageIds.push(`feishu-seg-${seg.index}`);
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
