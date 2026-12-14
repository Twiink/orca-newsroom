import type { DeliverySegment } from "@orca-newsroom/contracts";

export interface SegmentMarkdownOptions {
  titlePrefix: string;
  maxCodeUnits?: number;
}

/** 优先整段、整行发送。超长行按 Unicode 字符拆分，保留完整的行内链接。 */
export function segmentMarkdownForChannel(
  markdown: string,
  options: SegmentMarkdownOptions
): DeliverySegment[] {
  const maxUnits = options.maxCodeUnits ?? 3500;
  const text = markdown.trim();
  if (!text) return [];
  if (text.length <= maxUnits) return [{ title: options.titlePrefix, index: 1, total: 1, markdown: text }];

  // 即使每个字符独占一段，序号位数也不会超过正文长度的位数。
  const digits = String(text.length).length;
  const bodyLimit = maxUnits - options.titlePrefix.length - 2 * digits - "**（/）**\n\n".length;
  if (bodyLimit < 2) throw new Error("Channel limit too small for the segment title");
  const rawChunks: string[] = [];
  let chunk = "";
  const flush = () => {
    if (chunk.trim()) rawChunks.push(chunk);
    chunk = "";
  };

  for (const paragraph of text.split(/(?<=\n)\n/)) {
    if (chunk && chunk.length + 1 + paragraph.length > bodyLimit) flush();
    if (chunk) chunk += "\n";
    for (const line of paragraph.split(/(?<=\n)/)) {
      if (chunk.length + line.length > bodyLimit) flush();
      if (line.length <= bodyLimit) {
        chunk += line;
        continue;
      }
      for (const [token] of line.matchAll(/!?\[[^\[\]\n]*\]\([^()\n]*(?:\([^()\n]*\)[^()\n]*)*\)|./gsu)) {
        if (token.length > bodyLimit) throw new Error("Markdown link exceeds channel limit");
        if (chunk.length + token.length > bodyLimit) flush();
        chunk += token;
      }
    }
  }
  flush();

  const total = rawChunks.length;
  return rawChunks.map((body, idx) => {
    const index = idx + 1;
    const title = total > 1 ? `${options.titlePrefix}（${index}/${total}）` : options.titlePrefix;
    return {
      index,
      total,
      title,
      markdown: total > 1 ? `**${title}**\n\n${body}` : body
    };
  });
}
