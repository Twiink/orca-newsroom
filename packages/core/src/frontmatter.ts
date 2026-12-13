import YAML from "yaml";
import type { NoteKind } from "@orca-newsroom/contracts";

export interface ParsedMarkdownNote<TFrontmatter extends Record<string, unknown> = Record<string, unknown>> {
  frontmatter: TFrontmatter;
  body: string;
  hasFrontmatter: boolean;
}

const FRONTMATTER_REGEX = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export function parseMarkdownNote<TFrontmatter extends Record<string, unknown> = Record<string, unknown>>(
  raw: string
): ParsedMarkdownNote<TFrontmatter> {
  const match = raw.match(FRONTMATTER_REGEX);
  if (!match) {
    return {
      frontmatter: {} as TFrontmatter,
      body: raw,
      hasFrontmatter: false
    };
  }

  const yamlText = match[1] ?? "";
  const parsed = YAML.parse(yamlText);
  const frontmatter = (parsed && typeof parsed === "object" ? parsed : {}) as TFrontmatter;
  const body = raw.slice(match[0].length);

  return {
    frontmatter,
    body,
    hasFrontmatter: true
  };
}

export function stringifyMarkdownNote(
  frontmatter: Record<string, unknown>,
  body: string
): string {
  const yamlBlock = YAML.stringify(frontmatter, {
    lineWidth: 0
  }).trimEnd();
  const normalizedBody = body.replace(/^\r?\n+/, "");
  return `---\n${yamlBlock}\n---\n\n${normalizedBody}${normalizedBody.endsWith("\n") ? "" : "\n"}`;
}

export function detectNoteKind(frontmatter: Record<string, unknown>): NoteKind | null {
  const kind = frontmatter["kind"];
  if (typeof kind !== "string") {
    return null;
  }
  const allowed: readonly NoteKind[] = [
    "index",
    "topics",
    "preferences",
    "event_index",
    "sources",
    "report",
    "brief",
    "ranking",
    "event",
    "research",
    "collection"
  ];
  return (allowed as readonly string[]).includes(kind) ? (kind as NoteKind) : null;
}
