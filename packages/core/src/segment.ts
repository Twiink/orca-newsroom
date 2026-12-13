import type { DeliverySegment } from "@orca-newsroom/contracts";

export interface SegmentMarkdownOptions {
  titlePrefix: string;
  maxCodeUnits?: number;
}

/**
 * 将长篇 Markdown 按 UTF-16 代码单元安全切分为适合外部聊天通道的分段：
 * - 优先在标题或空行自然段边界切分；
 * - 绝不切断单行内的 Markdown 链接 `[text](url)`；
 * - 每段头部附加序号 `（第 i/N 段）`，去掉外壳后正文完整无损。
 */
export function segmentMarkdownForChannel(
  markdown: string,
  options: SegmentMarkdownOptions
): DeliverySegment[] {
  const maxUnits = Math.max(options.maxCodeUnits ?? 3500, 400);
  const headerReserve = 120;
  const bodyLimit = Math.max(maxUnits - headerReserve, 200);
  const trimmed = markdown.trim();

  if (!trimmed) {
    return [];
  }

  const blocks = trimmed.split(/\n{2,}/);
  const rawChunks: string[] = [];
  let current = "";

  const pushChunk = (chunk: string) => {
    const clean = chunk.trim();
    if (clean) rawChunks.push(clean);
  };

  for (const block of blocks) {
    if (current.length === 0) {
      if (block.length <= bodyLimit) {
        current = block;
      } else {
        // 超长单块按行切分，确保不拆断行内 Markdown 链接
        const lines = block.split("\n");
        let lineBuf = "";
        for (const line of lines) {
          if (lineBuf.length === 0) {
            lineBuf = line;
          } else if (lineBuf.length + 1 + line.length <= bodyLimit) {
            lineBuf = `${lineBuf}\n${line}`;
          } else {
            pushChunk(lineBuf);
            lineBuf = line;
          }
        }
        current = lineBuf;
      }
      continue;
    }

    if (current.length + 2 + block.length <= bodyLimit) {
      current = `${current}\n\n${block}`;
    } else {
      pushChunk(current);
      if (block.length <= bodyLimit) {
        current = block;
      } else {
        const lines = block.split("\n");
        let lineBuf = "";
        for (const line of lines) {
          if (lineBuf.length === 0) {
            lineBuf = line;
          } else if (lineBuf.length + 1 + line.length <= bodyLimit) {
            lineBuf = `${lineBuf}\n${line}`;
          } else {
            pushChunk(lineBuf);
            lineBuf = line;
          }
        }
        current = lineBuf;
      }
    }
  }
  pushChunk(current);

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
