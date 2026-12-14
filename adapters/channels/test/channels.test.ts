import { describe, expect, it } from "vitest";
import {
  FeishuWebhookChannel,
  GenericWebhookChannel,
  TelegramBotChannel
} from "../src/index.js";

const SAMPLE_SEGMENTS = [
  { index: 1, total: 2, title: "早报（1/2）", markdown: "第一段内容" },
  { index: 2, total: 2, title: "早报（2/2）", markdown: "第二段内容" }
];

describe("Multi-channel proactive DeliveryChannel adapters", () => {
  it("delivers segments via TelegramBotChannel and reports partial failure accurately", async () => {
    let calls = 0;
    const tg = new TelegramBotChannel({
      botToken: "test-token",
      chatId: "12345",
      fetchImpl: async () => {
        calls += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 100 + calls } }), {
          status: 200
        });
      }
    });

    const receipt = await tg.deliver({
      editionId: "2026-12-13-AM",
      mode: "full",
      segments: SAMPLE_SEGMENTS
    });
    expect(receipt.status).toBe("delivered");
    expect(receipt.messageIds).toEqual(["101", "102"]);

    // Partial failure on 2nd segment
    let failCalls = 0;
    const tgPartial = new TelegramBotChannel({
      botToken: "test-token",
      chatId: "12345",
      fetchImpl: async () => {
        failCalls += 1;
        if (failCalls === 1) {
          return new Response(JSON.stringify({ ok: true, result: { message_id: 201 } }), { status: 200 });
        }
        return new Response("rate limited", { status: 429 });
      }
    });
    const partial = await tgPartial.deliver({
      editionId: "2026-12-13-AM",
      mode: "full",
      segments: SAMPLE_SEGMENTS
    });
    expect(partial.status).toBe("partial");
    expect(partial.messageIds).toEqual(["201"]);
  });

  it("delivers interactive cards via FeishuWebhookChannel", async () => {
    const feishu = new FeishuWebhookChannel({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/demo",
      fetchImpl: async () => new Response(JSON.stringify({ code: 0, msg: "success" }), { status: 200 })
    });
    expect((await feishu.healthCheck()).ok).toBe(true);
    const receipt = await feishu.deliver({
      editionId: "2026-12-13-PM",
      mode: "full",
      segments: SAMPLE_SEGMENTS
    });
    expect(receipt.status).toBe("delivered");
    expect(receipt.messageIds).toHaveLength(2);
  });

  it("does not acknowledge an explicit webhook rejection with HTTP 200", async () => {
    const webhook = new GenericWebhookChannel({
      url: "https://hooks.example.org/newsroom",
      fetchImpl: async () => Response.json({ ok: false })
    });
    expect((await webhook.deliver({ mode: "full", segments: SAMPLE_SEGMENTS })).status).toBe("failed");
  });

  it("sends edition & segment headers via GenericWebhookChannel", async () => {
    const seenHeaders: Array<Record<string, string>> = [];
    const webhook = new GenericWebhookChannel({
      url: "https://hooks.example.org/newsroom",
      bearerToken: "hook-token",
      fetchImpl: async (_url, init) => {
        seenHeaders.push(init?.headers as Record<string, string>);
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      }
    });

    const receipt = await webhook.deliver({
      editionId: "2026-12-13-AM",
      mode: "summary",
      segments: SAMPLE_SEGMENTS
    });
    expect(receipt.status).toBe("delivered");
    expect(seenHeaders[0]?.["x-newsroom-edition"]).toBe("2026-12-13-AM");
    expect(seenHeaders[1]?.["x-newsroom-segment"]).toBe("2/2");
  });
});
