import { describe, expect, it } from "vitest";
import {
  FeishuWebhookChannel,
  GenericWebhookChannel,
  isMatchingAssistantReply,
  OrcaChatChannel,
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

  it("matches Orca assistant replies across minor punctuation drift while rejecting truncation and wrong editions", async () => {
    const expectedSummary = [
      "# 全球开发者早报 · 12 月 17 日",
      "",
      "### 今日重点",
      "- Google 发布 Gemini Live 1 与全双工模型 Duplex 1：前者支持 70 多种语言、2,000 多种声音和多步骤工具调用，后者强化同时看、听、说与自然打断。",
      "- Redis 披露开发测试系统遭入侵，确认 26 个入门级第三方托管数据库的 8.4 MB 备份被取走，公司已撤销 GitHub token 并轮换签名密钥。",
      "",
      "---",
      "",
      "**阅读完整报告**",
      "- Obsidian 打开：[2026-12-17 日报](obsidian://open?vault=NewsroomArchive&file=01-%E6%AF%8F%E6%97%A5%E8%B5%84%E8%AE%AF%2F2026%2F12%2F2026-12-17%20%E6%97%A5%E6%8A%A5)"
    ].join("\n");

    // 仅第 106 处全角逗号被模型改写为全角分号 -> 应正常确认送达
    const punctuationDrift = expectedSummary.replace("多步骤工具调用，后者强化", "多步骤工具调用；后者强化");
    expect(isMatchingAssistantReply(punctuationDrift, expectedSummary)).toBe(true);

    // 截断丢失结尾 Obsidian 链接 -> 必须拒绝
    expect(isMatchingAssistantReply(expectedSummary.slice(0, -80), expectedSummary)).toBe(false);

    // 同日不同期（晚报 vs 早报）-> 必须拒绝
    const wrongEdition = expectedSummary.replace("2026-12-17%20%E6%97%A5%E6%8A%A5", "2026-12-17%20%E6%99%9A%E6%8A%A5");
    expect(isMatchingAssistantReply(wrongEdition, expectedSummary)).toBe(false);

    // 快讯带尾注，丢失尾注 -> 必须拒绝；仅正文微调标点且保留尾注 -> 应命中
    const expectedBreaking =
      "快讯 · 07:15｜CISA 将 22 个已遭利用漏洞列入 KEV\n\nCISA 于 12 月 16 日将 22 个存在在野利用证据的漏洞加入目录，涉及 Next.js、Apache、Grafana、Argo CD、Veeam 与 Fortinet，建议立即盘点并检查入侵痕迹。\n\n知讯 · brk-f5b8ce58e88c9541";
    expect(isMatchingAssistantReply(expectedBreaking.replace("，建议", "；建议"), expectedBreaking)).toBe(true);
    expect(isMatchingAssistantReply(expectedBreaking.replace("\n\n知讯 · brk-f5b8ce58e88c9541", ""), expectedBreaking)).toBe(false);

    // getChatState 与 role=user 拒绝测试
    const orca = new OrcaChatChannel({
      botName: "知讯",
      execFileImpl: async (_cmd, args) => ({
        stdout: JSON.stringify({
          result:
            args[0] === "bot"
              ? { chats: [{ id: "home-1", home: true }] }
              : {
                  state: "working",
                  entries: [{ kind: "message", role: "user", text: expectedSummary }]
                }
        }),
        stderr: ""
      })
    });
    expect(await orca.getChatState()).toBe("working");
    expect(await orca.hasAssistantMessage(expectedSummary)).toBe(false);
  });

  it("verifies completed --runs-in new --results-to chat automation snapshots and detects running background runs", async () => {
    const summary = [
      "# 全球开发者早报 · 12 月 18 日",
      "",
      "### 今日重点",
      "- 示例头条：这是独立会话运行完成后回传至 Home Chat 的完整摘要正文，长度超过阈值并包含完整 Obsidian 链接与关键信息，验证不会因为 Home Chat 滑窗滚动而漏认回执。",
      "",
      "---",
      "",
      "**阅读完整报告**",
      "- Obsidian 打开：[2026-12-18 日报](obsidian://open?vault=NewsroomArchive&file=01-%E6%AF%8F%E6%97%A5%E8%B5%84%E8%AE%AF%2F2026%2F12%2F2026-12-18%20%E6%97%A5%E6%8A%A5)"
    ].join("\n");

    let runStatus = "running";
    let truncated = false;
    let resultsTo = "chat";

    const orca = new OrcaChatChannel({
      botName: "知讯",
      runsIn: "new",
      execFileImpl: async (_cmd, args) => {
        if (args[0] === "bot" && args[1] === "chats") {
          return { stdout: JSON.stringify({ result: { chats: [{ id: "home-1", home: true, closed: false }] } }), stderr: "" };
        }
        if (args[0] === "agent" && args[1] === "read") {
          return { stdout: JSON.stringify({ result: { state: "done", entries: [] } }), stderr: "" };
        }
        if (args[0] === "bot" && args[1] === "list") {
          return { stdout: JSON.stringify({ result: { bots: [{ id: "bot-zhixun", name: "知讯" }] } }), stderr: "" };
        }
        if (args[0] === "automations" && args[1] === "list") {
          return {
            stdout: JSON.stringify({
              result: {
                automations: [
                  { id: "auto-am", name: "知讯 · 早报", bot: { botId: "bot-zhixun", runsIn: "new", resultsTo } }
                ]
              }
            }),
            stderr: ""
          };
        }
        if (args[0] === "automations" && args[1] === "runs") {
          return {
            stdout: JSON.stringify({
              result: {
                runs: [
                  {
                    id: "run-1",
                    status: runStatus,
                    outputSnapshot:
                      runStatus === "completed"
                        ? { content: summary.replace("，验证", "；验证"), truncated }
                        : null
                  }
                ]
              }
            }),
            stderr: ""
          };
        }
        return { stdout: JSON.stringify({ result: {} }), stderr: "" };
      }
    });

    // Home Chat 是 done，但后台独立会话仍在 running -> getChatState 应返回 working，防看门狗误报
    expect(await orca.getChatState()).toBe("working");
    expect(await orca.hasAssistantMessage(summary)).toBe(false);

    // 独立会话完成且未截断 -> 即便 Home Chat entries 为空也能通过 automation outputSnapshot 确认送达
    runStatus = "completed";
    expect(await orca.getChatState()).toBe("done");
    expect(await orca.hasAssistantMessage(summary)).toBe(true);

    // 被截断的快照必须拒绝
    truncated = true;
    expect(await orca.hasAssistantMessage(summary)).toBe(false);

    // 非 resultsTo="chat" 的自动化不能算作 Home Chat 送达
    truncated = false;
    resultsTo = "none";
    expect(await orca.hasAssistantMessage(summary)).toBe(false);
  });
});
