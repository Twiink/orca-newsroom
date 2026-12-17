import {
  FeishuWebhookChannel, GenericWebhookChannel, OrcaChatChannel, TelegramBotChannel
} from "@orca-newsroom/adapter-channels";
import type { DeliveryChannel, NewsroomConfig } from "@orca-newsroom/contracts";

function required(key: string): string {
  const value = process.env[key];
  if (!value?.trim()) throw new Error(`Missing ${key}`);
  return value;
}

export function configuredChannel(config: NewsroomConfig): DeliveryChannel {
  switch (config.channel.adapter) {
    case "telegram":
      return new TelegramBotChannel({
        botToken: required("NEWSROOM_TELEGRAM_BOT_TOKEN"),
        chatId: required("NEWSROOM_TELEGRAM_CHAT_ID")
      });
    case "feishu":
      return new FeishuWebhookChannel({ webhookUrl: required("NEWSROOM_FEISHU_WEBHOOK_URL") });
    case "webhook":
      return new GenericWebhookChannel({
        url: required("NEWSROOM_DELIVERY_WEBHOOK_URL"),
        bearerToken: process.env["NEWSROOM_DELIVERY_WEBHOOK_TOKEN"]
      });
    case "orca-chat":
      return new OrcaChatChannel({
        botName: config.channel.orca?.botName ?? config.general.projectName,
        runsIn: config.channel.orca?.runsIn
      });
  }
}
