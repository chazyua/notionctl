/**
 * Property value DSL parser.
 *
 * Turns --prop "Key=value" flags into the shapes Notion's API expects
 * for page property updates. Schema-driven: before parsing, the caller
 * fetches the DB schema and passes a name → type map. We never guess
 * property types.
 *
 * Supports all 14 writable property types. The 7 read-only types
 * (formula, rollup, created_*, last_edited_*, unique_id) are silently
 * filtered out by the caller — this file does not handle them.
 *
 * For anything the DSL can't express, there's --prop-json that passes
 * the raw Notion shape through untouched. This file is not responsible
 * for that escape hatch.
 */

import { NotionCliError, ErrorCode } from "../errors.js";
import { splitLongText } from "../markdown/index.js";

export type PropertyType =
  | "title"
  | "rich_text"
  | "number"
  | "select"
  | "status"
  | "multi_select"
  | "date"
  | "checkbox"
  | "url"
  | "email"
  | "phone_number"
  | "people"
  | "files"
  | "relation"
  // read-only types
  | "formula"
  | "rollup"
  | "created_time"
  | "created_by"
  | "last_edited_time"
  | "last_edited_by"
  | "unique_id";

export interface PropertySchema {
  type: PropertyType;
  name?: string;
  id?: string;
}

/**
 * The key to write a property under. Notion looks keys up by id before name,
 * and every title column has the id `title` — so a text column that is *named*
 * "title" has to go by its id, or the write renames the row instead.
 */
export function writeKey(name: string, prop: { type?: string; id?: string } | undefined): string {
  return name === "title" && prop?.type !== "title" && prop?.id ? prop.id : name;
}

export interface FlagPair {
  key: string;
  value: string;
}

export function parsePropertyFlag(flag: string): FlagPair {
  const eqIdx = findUnquotedEquals(flag);
  if (eqIdx === -1) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      `Invalid --prop flag (missing '='): ${flag}`,
    );
  }
  return {
    key: stripQuotes(flag.slice(0, eqIdx).trim()),
    value: flag.slice(eqIdx + 1).trim(),
  };
}

/**
 * Index of the '=' that separates key from value.
 *
 * Only a quote at position 0 opens a quoted key — that is the whole point of
 * the quoting, which exists so a key containing '=' can be written as
 * `"a=b"=value`. Treating a quote anywhere as an opener meant an apostrophe in
 * an ordinary column name swallowed the separator: `--prop "Owner's Notes=x"`
 * was rejected as "missing '='" and there was no way to set the property at all.
 */
function findUnquotedEquals(s: string): number {
  const quoteChar = s[0] === '"' || s[0] === "'" ? s[0] : "";
  let inQuote = quoteChar !== "";
  for (let i = inQuote ? 1 : 0; i < s.length; i++) {
    const c = s[i]!;
    if (inQuote) {
      if (c === "\\") { i++; continue; }
      if (c === quoteChar) inQuote = false;
      continue;
    }
    if (c === "=") return i;
  }
  return -1;
}

export function parseProperty(
  schema: Record<string, PropertySchema>,
  key: string,
  rawValue: string,
): Record<string, unknown> {
  const propSchema = schema[key];
  if (!propSchema) {
    const suggestions = suggestKey(key, Object.keys(schema));
    throw new NotionCliError(
      ErrorCode.INVALID_PROPERTY,
      `Property '${key}' not found on database`,
      suggestions.length > 0 ? { suggestions } : {},
    );
  }

  const value = stripQuotes(rawValue);
  // List types keep the raw value: splitList understands quoting, and stripping
  // an outer pair first turned `"Bug, Regression"` into two options.

  switch (propSchema.type) {
    case "title":
      return { title: textRuns(value) };
    case "rich_text":
      return { rich_text: textRuns(value) };
    case "number": {
      // Empty value clears the property, same contract as select/status/date.
      // Number("") is 0, so without this an attempt to clear a number silently
      // overwrote the real value with 0 — and there was no way to clear one at
      // all through --prop.
      if (value.length === 0) return { number: null };
      const n = Number(value);
      if (!Number.isFinite(n)) {
        throw new NotionCliError(ErrorCode.INVALID_PROPERTY, `Property '${key}' must be a number, got: ${value}`);
      }
      return { number: n };
    }
    case "select":
      // Empty value clears the property. Sending `{name: ""}` makes Notion's
      // API reject the request with "Invalid property value" instead of
      // clearing the select the way users expect.
      if (value.length === 0) return { select: null };
      return { select: { name: value } };
    case "status":
      if (value.length === 0) return { status: null };
      return { status: { name: value } };
    case "multi_select": {
      const items = parseList(rawValue);
      return { multi_select: items.map((name) => ({ name })) };
    }
    case "date": {
      if (value.length === 0) return { date: null };
      const parts = value.split("..");
      if (parts.length > 2) {
        throw new NotionCliError(
          ErrorCode.INVALID_PROPERTY,
          `Property '${key}' date range must have at most one '..' separator, got: ${value}`,
        );
      }
      if (parts.length === 2) {
        const [start, end] = parts;
        if (!start || !end) {
          throw new NotionCliError(
            ErrorCode.INVALID_PROPERTY,
            `Property '${key}' date range needs both start and end dates, got: ${value}`,
          );
        }
        return { date: { start, end } };
      }
      return { date: { start: value, end: null } };
    }
    case "checkbox":
      return { checkbox: parseCheckboxValue(key, value) };
    // Notion refuses "" for these three; null is what clears them.
    case "url":
      return { url: value || null };
    case "email":
      return { email: value || null };
    case "phone_number":
      return { phone_number: value || null };
    case "people": {
      // Brackets are optional, as for multi_select — an unbracketed
      // `user:a,user:b` used to be swallowed into one malformed id.
      const items = parseList(rawValue);
      return { people: items.map((item) => resolvePersonRef(item, key)) };
    }
    case "files": {
      // Empty clears, the same contract every other list-valued property has.
      // Without this there was no way to detach a file through --prop at all:
      // the prefix check below rejected the empty value as malformed.
      if (value.length === 0) return { files: [] };
      // A comma is legal inside a URL, so only one that starts another item splits.
      return { files: value.split(/,\s*(?=(?:url|file):)/).map((item) => parseFileRef(item, key)) };
    }
    case "relation": {
      const items = parseList(rawValue);
      return { relation: items.map((item) => resolveRelationRef(item, key)) };
    }
    default:
      throw new NotionCliError(
        ErrorCode.INVALID_PROPERTY,
        `Property type '${propSchema.type}' is read-only; cannot set`,
      );
  }
}

function textRuns(value: string): unknown[] {
  return splitLongText(value).map((content) => ({ type: "text", text: { content, link: null } }));
}

function parseFileRef(item: string, propKey: string): unknown {
  const prefix = /^(url|file):/.exec(item);
  if (!prefix) {
    throw new NotionCliError(
      ErrorCode.INVALID_PROPERTY,
      `Property '${propKey}' (files) requires url: or file: prefix, got: ${item}`,
    );
  }
  if (prefix[1] === "file") {
    throw new NotionCliError(
      ErrorCode.INVALID_PROPERTY,
      "Local file upload (file: prefix) is deferred to V2. Use url: for now.",
    );
  }
  const url = stripQuotes(item.slice(4).trim());
  return { name: url.split("/").pop() || "file", external: { url } };
}

function resolvePersonRef(ref: string, propKey: string): { id: string } {
  const canon = /^user:(.+)$/.exec(ref);
  if (canon) return { id: canon[1]! };
  throw new NotionCliError(
    ErrorCode.INVALID_PROPERTY,
    `People property '${propKey}' needs 'user:<id>', got: ${ref}`,
    {
      suggestions: [
        "Write one person as user:<id>, several as user:<id>,user:<id> — 'notionctl user list' shows the ids.",
        `Looking someone up by name is not supported. Pass an empty value (--prop '${propKey}=') to clear the property.`,
      ],
    },
  );
}

function resolveRelationRef(ref: string, propKey: string): { id: string } {
  const canon = /^page:(.+)$/.exec(ref);
  if (canon) return { id: canon[1]! };
  throw new NotionCliError(
    ErrorCode.INVALID_PROPERTY,
    `Relation property '${propKey}' needs 'page:<id>', got: ${ref}`,
    {
      suggestions: [
        "Write one relation as page:<id>, several as page:<id>,page:<id> — use the page's id, not its URL.",
        `Looking a page up by title is not supported. Pass an empty value (--prop '${propKey}=') to clear the property.`,
      ],
    },
  );
}

function parseList(raw: string): string[] {
  const inner = raw.trim();
  return splitList(inner.startsWith("[") && inner.endsWith("]") ? inner.slice(1, -1) : inner);
}

/** An item quoted from its first character to the comma after it. */
const QUOTED_ITEM_RE = /\s*(["'])((?:\\.|(?!\1)[^\\])*)\1\s*(?:,|$)/y;

/**
 * Split a comma-separated list whose items may be quoted, as in
 * `"Bug, Regression", Docs`. A quote anywhere else is text: treating every
 * apostrophe as an opening quote turned `Bob's, Ann's` into one item, `Bobs, Anns`.
 */
export function splitList(raw: string): string[] {
  const items: string[] = [];
  let i = 0;
  while (i < raw.length) {
    QUOTED_ITEM_RE.lastIndex = i;
    const quoted = QUOTED_ITEM_RE.exec(raw);
    const comma = raw.indexOf(",", i);
    const end = comma === -1 ? raw.length : comma;
    const item = unescapeQuotes(quoted ? quoted[2]! : raw.slice(i, end)).trim();
    if (item.length > 0) items.push(item);
    i = quoted ? QUOTED_ITEM_RE.lastIndex : end + 1;
  }
  return items;
}

const TRUTHY_CHECKBOX = new Set(["true", "1", "yes", "y", "on"]);
const FALSY_CHECKBOX = new Set(["false", "0", "no", "n", "off"]);

function parseCheckboxValue(key: string, raw: string): boolean {
  const v = raw.trim().toLowerCase();
  if (TRUTHY_CHECKBOX.has(v)) return true;
  if (FALSY_CHECKBOX.has(v)) return false;
  throw new NotionCliError(
    ErrorCode.INVALID_PROPERTY,
    `Property '${key}' (checkbox) must be true/false, yes/no, 1/0, or on/off — got: ${raw}`,
  );
}

/**
 * Remove surrounding quotes, but only when the trailing quote is the one that
 * closes the leading one. `"a","b"` starts and ends with a quote without being
 * a single quoted value; stripping the outer pair there turned two items into
 * one — the exact misparse the list handling exists to prevent.
 */
export function stripQuotes(s: string): string {
  const q = s[0];
  if ((q !== '"' && q !== "'") || s.length < 2 || s[s.length - 1] !== q) return unescapeQuotes(s);
  for (let i = 1; i < s.length - 1; i++) {
    if (s[i] === "\\") { i++; continue; }
    if (s[i] === q) return unescapeQuotes(s);   // closes before the end: not one quoted value
  }
  return unescapeQuotes(s.slice(1, -1));
}

/**
 * The escape hatch for a value that is genuinely quoted. Stripping the outer
 * pair means a rich_text value of `"hello"` — quotes included — round-tripped
 * out of `page get` and back in as `hello`, with no way to say otherwise.
 * `--prop 'Notes=\"hello\"'` now writes the quotes.
 *
 * Only the quote characters. `\\` was in this set too, and because the
 * unquoted path unescapes as well, every ordinary value lost half its
 * backslashes: `--prop 'Notes=C:\\server\\share'` wrote `C:\server\share` and
 * a stored regex `\\d+` became `\d+`, halving again on each get-and-write
 * cycle. A backslash is not a quoting character here and needs no escape.
 */
function unescapeQuotes(s: string): string {
  return s.replace(/\\(["'])/g, "$1");
}

function suggestKey(input: string, candidates: string[]): string[] {
  const matches = candidates
    .map((c) => ({ c, dist: levenshtein(input.toLowerCase(), c.toLowerCase()) }))
    .filter((m) => m.dist <= Math.max(2, Math.floor(input.length / 3)))
    .sort((a, b) => a.dist - b.dist)
    .map((m) => `Did you mean '${m.c}'?`);
  return matches.slice(0, 3);
}

function levenshtein(a: string, b: string): number {
  if (a.length === 0) return b.length;
  if (b.length === 0) return a.length;
  const dp: number[][] = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = 0; i <= a.length; i++) dp[i]![0] = i;
  for (let j = 0; j <= b.length; j++) dp[0]![j] = j;
  for (let i = 1; i <= a.length; i++) {
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      dp[i]![j] = Math.min(dp[i - 1]![j]! + 1, dp[i]![j - 1]! + 1, dp[i - 1]![j - 1]! + cost);
    }
  }
  return dp[a.length]![b.length]!;
}
