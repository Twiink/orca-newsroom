interface IdailyBrief {
  title: string;
  content: string;
  channel: string;
  issueId?: string;
  publishedAt?: string;
}

const ENVELOPE_KEYS = ["data", "payload", "result", "message", "brief", "digest", "report", "body", "markdown", "text", "content"];
const CONTENT_KEYS = ["content", "markdown", "rawMarkdown", "raw_markdown", "text", "body", "html", "description", "message",
  "msg", "summary", "brief", "digest"];
const PROBE_PATTERN = /^(?:ping|test|webhook[\s._-]*test|(?:webhook\s*)?测试(?:消息)?)[.!。！]?$/iu;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function textField(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!text || /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/u.test(text)) return undefined;
  return text;
}

function firstText(records: Record<string, unknown>[], keys: string[]): string | undefined {
  for (const key of keys) {
    for (const record of records) {
      const value = textField(record[key]);
      if (value) return value;
    }
  }
  return undefined;
}

function recordsInEnvelope(root: Record<string, unknown>): Record<string, unknown>[] {
  const records = [root];
  let level = [root];
  for (let depth = 0; depth < 3 && level.length && records.length < 25; depth++) {
    level = level.flatMap(record => ENVELOPE_KEYS.map(key => asRecord(record[key])))
      .filter((record): record is Record<string, unknown> => !!record)
      .slice(0, 25 - records.length);
    records.push(...level);
  }
  return records;
}

function publicationTime(value: string | undefined): string | undefined {
  if (!value) return undefined;
  if (/^\d{10}(?:\d{3})?$/u.test(value)) {
    return new Date(Number(value) * (value.length === 10 ? 1000 : 1)).toISOString();
  }
  if (!/^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2})/u.test(value)) return undefined;
  const iso = value.replace(" ", "T");
  const date = new Date(/(?:Z|[+-]\d{2}:?\d{2})$/iu.test(iso) ? iso : iso + "+08:00");
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
}

function inferChannel(title: string, defaultChannel: string): string {
  const trimmed = title.replace(/\s*\r?\n\s*/g, " ").trim();
  if (!trimmed || trimmed.length > 24 || /(?:简报|早报|晚报|日报)$|\d{4}[-年/]/.test(trimmed)) {
    return defaultChannel;
  }
  return trimmed;
}

export function parseIdailyWebhook(
  body: unknown,
  defaultChannel: string
): { kind: "brief"; brief: IdailyBrief } | { kind: "probe" | "invalid" } {
  let payload = body;
  if (typeof body === "string") {
    const text = textField(body);
    if (!text) return { kind: "invalid" };
    if (text.startsWith("{") || /^\[\s*["{[]/u.test(text)) {
      try {
        payload = JSON.parse(text);
      } catch {
        return { kind: "invalid" };
      }
    }
  }

  const root = asRecord(payload);
  const records = root ? recordsInEnvelope(root) : [];
  const content = root
    ? firstText(records, CONTENT_KEYS) ?? firstText(records, ["data", "payload"])
    : textField(payload);
  const event = firstText(records, ["event", "type", "action"]);
  if (root?.["test"] === true || (event && PROBE_PATTERN.test(event))) return { kind: "probe" };
  if (!content) return { kind: "invalid" };
  if (PROBE_PATTERN.test(content)) return { kind: "probe" };

  const suppliedTitle = firstText(records, ["title", "subject", "name"]);
  const markdownTitle = /^#{1,3}\s+([^\n]{1,240})/u.exec(content)?.[1]?.trim();
  const title = suppliedTitle ?? markdownTitle ?? "iDaily 每日简报";
  const channel = firstText(records, ["channel", "category", "topic"]) ?? inferChannel(title, defaultChannel);
  const issueId = firstText(records, ["issueId", "issue_id", "digestId", "digest_id", "briefId", "brief_id", "id"]);
  const publishedAt = publicationTime(firstText(records, ["publishedAt", "published_at", "publishTime", "publish_time", "timestamp"]));
  return {
    kind: "brief",
    brief: {
      title: title.replace(/\s*\r?\n\s*/g, " ").slice(0, 240),
      content,
      channel: channel.slice(0, 64),
      ...(issueId && { issueId: issueId.slice(0, 255) }),
      ...(publishedAt && { publishedAt })
    }
  };
}
