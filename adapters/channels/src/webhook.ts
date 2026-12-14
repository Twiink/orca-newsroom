import type {
  DeliveryChannel,
  DeliveryMode,
  DeliveryReceipt,
  DeliverySegment,
  EditionId
} from "@orca-newsroom/contracts";

export interface GenericWebhookChannelOptions {
  url: string;
  bearerToken?: string;
  maxMessageCodeUnits?: number;
  fetchImpl?: typeof fetch;
}

/**
 * 通用 HTTPS Webhook 分段投递通道适配器，可用于 Discord / 企业微信网关 / 自建接收端。
 */
export class GenericWebhookChannel implements DeliveryChannel {
  readonly id = "webhook";
  readonly supportsProactiveSegmentation = true;
  readonly maxMessageCodeUnits: number;
  private readonly url: string;
  private readonly bearerToken?: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GenericWebhookChannelOptions) {
    this.url = options.url;
    this.bearerToken = options.bearerToken;
    this.maxMessageCodeUnits = options.maxMessageCodeUnits ?? 4000;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  async healthCheck(): Promise<{ ok: boolean; details: string }> {
    try {
      const parsed = new URL(this.url);
      const ok = !parsed.username && !parsed.password && (parsed.protocol === "https:" ||
        (parsed.protocol === "http:" && ["127.0.0.1", "localhost"].includes(parsed.hostname)));
      return { ok, details: ok ? `Webhook target configured (${parsed.origin})` : "Webhook must use HTTPS" };
    } catch {
      return { ok: false, details: "Invalid webhook URL" };
    }
  }

  async deliver(params: {
    editionId?: EditionId;
    mode: DeliveryMode;
    segments: DeliverySegment[];
  }): Promise<DeliveryReceipt> {
    const messageIds: string[] = [];
    for (const seg of params.segments) {
      const headers: Record<string, string> = {
        "content-type": "application/json",
        "x-newsroom-segment": `${seg.index}/${seg.total}`
      };
      if (params.editionId) {
        headers["x-newsroom-edition"] = params.editionId;
      }
      if (this.bearerToken) {
        headers["authorization"] = `Bearer ${this.bearerToken}`;
      }

      const res = await this.fetchImpl(this.url, {
        method: "POST",
        redirect: "error",
        headers,
        body: JSON.stringify({
          editionId: params.editionId ?? null,
          mode: params.mode,
          segment: seg
        })
      });
      const body = (await res.text()).trim();
      const reply = res.ok && body.startsWith("{") ? JSON.parse(body) : undefined;
      if (!res.ok || reply?.ok === false || reply?.success === false) {
        return {
          channel: this.id,
          editionId: params.editionId,
          mode: params.mode,
          status: messageIds.length > 0 ? "partial" : "failed",
          messageIds,
          error: `Webhook rejected segment ${seg.index}/${seg.total} (HTTP ${res.status})`
        };
      }
      messageIds.push(`webhook-seg-${seg.index}`);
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
