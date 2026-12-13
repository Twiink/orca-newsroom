import path from "node:path";

const ILLEGAL_FILENAME_CHARS = /[<>:"/\\|?*\u0000-\u001F]/g;
const WINDOWS_RESERVED_BASENAMES = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

/**
 * 统一规范为 Unicode NFC，避免 macOS (NFD) 与 Linux (NFC) 经 Git 同步中文文件名时产生重复或假冲突。
 */
export function normalizeNfc(input: string): string {
  return input.normalize("NFC");
}

/**
 * 清洗单段文件名（不含目录分隔符），兼容 Linux/macOS 并提前规避 Windows 保留字符。
 */
export function sanitizeFilenameSegment(raw: string, maxLength = 120): string {
  const nfc = normalizeNfc(raw).trim();
  let cleaned = nfc
    .replace(ILLEGAL_FILENAME_CHARS, " ")
    .replace(/\s+/g, " ")
    .replace(/[. ]+$/g, "")
    .trim();

  if (!cleaned || cleaned === "." || cleaned === "..") {
    cleaned = "untitled";
  }

  if (WINDOWS_RESERVED_BASENAMES.test(cleaned)) {
    cleaned = `${cleaned}_`;
  }

  if (cleaned.length > maxLength) {
    cleaned = cleaned.slice(0, maxLength).replace(/[. ]+$/g, "").trim();
  }

  return cleaned || "untitled";
}

/**
 * 将相对路径严格解析到专用 Obsidian 仓库根目录内，拒绝路径穿越。
 */
export function resolveSafeVaultPath(vaultRoot: string, ...relativeSegments: string[]): string {
  const rootResolved = path.resolve(normalizeNfc(vaultRoot));
  const normalizedSegments = relativeSegments.map((seg) => normalizeNfc(seg));
  const target = path.resolve(rootResolved, ...normalizedSegments);

  const rel = path.relative(rootResolved, target);
  if (rel.startsWith("..") || path.isAbsolute(rel)) {
    throw new Error(`Refused path outside dedicated vault root: ${relativeSegments.join("/")}`);
  }

  return target;
}
