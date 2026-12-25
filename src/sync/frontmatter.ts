/**
 * YAML front-matter extraction and reinsertion.
 *
 * Front-matter is delimited by `---\n` at the start of the file (after
 * any leading whitespace) and a closing `---\n` line. Content between
 * is parsed by our minimal YAML reader.
 */

import { parseYaml, stringifyYaml, type YamlObject } from "../utils/yaml.js";
import { NotionCliError, ErrorCode, scrub } from "../errors.js";

export interface ExtractedFrontmatter {
  data: YamlObject;
  body: string;
  /**
   * Why the front-matter could not be parsed, when the file clearly meant to
   * have some — both delimiters present, contents unparseable. Absent for a
   * file that simply has no front-matter, which is a legitimate first sync.
   */
  malformed?: string;
  /** The front-matter lines exactly as written, without the delimiters. */
  raw?: string;
}

export function extractFrontmatter(input: string): ExtractedFrontmatter {
  // A UTF-8 BOM — what PowerShell and several Windows editors write by default —
  // sits in front of the opening delimiter and would make perfectly valid
  // front-matter read as none at all. For `page sync` that means ignoring
  // notion_id and creating a duplicate page, so strip it before matching.
  const text = input.replace(/^\uFEFF/, "");
  const trimmedLeading = text.replace(/^[\n\r]+/, "");
  if (!trimmedLeading.startsWith("---\n") && !trimmedLeading.startsWith("---\r\n")) {
    return { data: {}, body: text };
  }

  const lines = trimmedLeading.split("\n");
  const closeIdx = findClosingDelimiter(lines);
  if (closeIdx === -1) return { data: {}, body: text };

  const yamlContent = lines.slice(1, closeIdx).join("\n");
  let data: YamlObject;
  try {
    data = parseYaml(yamlContent);
  } catch (err) {
    return { data: {}, body: text, malformed: (err as Error).message };
  }

  const body = lines.slice(closeIdx + 1).join("\n").replace(/^[\n\r]+/, "");
  return { data, body, raw: yamlContent };
}

function findClosingDelimiter(lines: string[]): number {
  for (let i = 1; i < lines.length; i++) {
    if (lines[i] === "---" || lines[i] === "---\r") return i;
  }
  return -1;
}

/**
 * Set the sync keys, leaving every other front-matter line as the user wrote
 * it. Re-serialising parsed values loses comments, `1.10` and `01234`.
 */
export function updateSyncKeys(
  raw: string | undefined,
  keys: { notion_id: string; notion_hash?: string; notion_synced_at?: string },
  body: string,
): string {
  const eol = /\r(?:\n|$)/.test(raw || body) ? "\r\n" : "\n";
  const pending = new Map(Object.entries(keys).filter(([, v]) => v !== undefined) as Array<[string, string]>);
  const lines: string[] = [];
  for (const line of raw ? raw.replace(/\r$/, "").split(/\r?\n/) : []) {
    const key = /^\s*"?(notion_id|notion_hash|notion_synced_at)"?\s*:/.exec(line)?.[1];
    if (key === undefined) { lines.push(line); continue; }
    const value = pending.get(key);
    if (value !== undefined) lines.push(stringifyYaml({ [key]: value }));
    pending.delete(key);
  }
  for (const [key, value] of pending) lines.push(stringifyYaml({ [key]: value }));
  return ["---", ...lines, "---", "", ""].join(eol) + body;
}

/**
 * The error raised by the commands that refuse a front-matter block which opens
 * and closes but will not parse — the ones that replace existing content.
 * `firstSuggestion` names what is at stake, which differs between them.
 */
export function malformedFrontmatterError(
  source: string,
  reason: string,
  firstSuggestion: string,
): NotionCliError {
  return new NotionCliError(
    ErrorCode.USAGE,
    `Front-matter in ${source} is not valid YAML: ${reason}`,
    {
      suggestions: [
        firstSuggestion,
        "notionctl reads a flat subset of YAML: no block sequences (- item), nested maps, or multi-line strings (| and >). A list must be written inline as [a, b] — this is the usual cause when importing files from Jekyll or Hugo.",
        "If the file was meant to open with a horizontal rule, write it as *** instead — a leading --- is read as a front-matter delimiter, and a blank line above it does not change that.",
      ],
    },
  );
}

/**
 * Body of a file, with any front-matter removed.
 *
 * A block that opens and closes with `---` but will not parse is genuinely
 * ambiguous: front-matter with one mistyped line, or a horizontal rule above
 * ordinary prose. The second is not hypothetical — it is the shape `block get`
 * emits for a page starting with a divider, and any document whose first
 * heading is underlined with `---`.
 *
 * Which way to resolve that depends on what the caller does with the result.
 * A command that *adds* content writes the file as it stands and says so: the
 * worst case is YAML visible on the page, which the user can see and delete.
 * A command that *replaces* content refuses, because there the worst case is
 * the page's existing blocks deleted and overwritten with that YAML — a loss
 * that lives on the remote side and cannot be undone from the file.
 */
export function frontmatterBody(input: string, source: string, replacesContent = false): string {
  const { body, malformed } = extractFrontmatter(input);
  if (malformed) {
    if (replacesContent) {
      throw malformedFrontmatterError(
        source,
        malformed,
        "If this is front-matter, fix the offending line. This command replaces the page's existing blocks, so writing the file as it stands would delete them and put the YAML on the page instead.",
      );
    }
    // Remote text can reach this message; scrub it and keep it to one line.
    const reason = scrub(malformed).replace(/\s+/g, " ").slice(0, 200);
    process.stderr.write(
      `notionctl: front-matter in ${source} is not valid YAML (${reason}) — using the file as written, so those lines become page content.\n`
      + "  If it was meant to be front-matter, fix that line. If it was meant to be a horizontal rule, write it as *** instead.\n",
    );
  }
  return body;
}
