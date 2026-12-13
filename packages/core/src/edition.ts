import { createHash } from "node:crypto";
import type { EditionId, EditionPeriod } from "@orca-newsroom/contracts";

const EDITION_ID_PATTERN = /^(\d{4})-(\d{2})-(\d{2})-(AM|PM)$/;

export function formatEditionId(dateYmd: string, period: EditionPeriod): EditionId {
  const candidate = `${dateYmd}-${period}`;
  if (!EDITION_ID_PATTERN.test(candidate)) {
    throw new Error(`Invalid edition components: date=${dateYmd}, period=${period}`);
  }
  return candidate as EditionId;
}

export function parseEditionId(editionId: string): {
  editionId: EditionId;
  date: string;
  year: string;
  month: string;
  day: string;
  period: EditionPeriod;
  edition: "morning" | "evening";
} {
  const match = editionId.match(EDITION_ID_PATTERN);
  if (!match) {
    throw new Error(`Invalid edition_id format (expected YYYY-MM-DD-AM|PM): ${editionId}`);
  }
  const [, year, month, day, periodRaw] = match;
  const period = periodRaw as EditionPeriod;
  return {
    editionId: editionId as EditionId,
    date: `${year}-${month}-${day}`,
    year: year!,
    month: month!,
    day: day!,
    period,
    edition: period === "AM" ? "morning" : "evening"
  };
}

export function sha256Hex(content: string): string {
  return createHash("sha256").update(content, "utf8").digest("hex");
}

/**
 * 将 Date 转为指定 IANA 时区的 YYYY-MM-DD（用于确定当期归属日期）。
 */
export function formatDateInTimeZone(date: Date, timeZone = "Asia/Shanghai"): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  });
  return formatter.format(date);
}
