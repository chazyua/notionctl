/**
 * Rich-text tokenizer — read path (runs → markdown) and write path
 * (markdown → runs).
 *
 * Notion's rich_text is a flat array of annotated runs. Markdown's
 * annotations nest. The bidirectional conversion has to handle nesting
 * correctly using a stack of open annotations, or you get bugs like
 * "**a**_b_**c**" instead of "**a _b_ c**".
 *
 * This file implements only the rich-text (inline) conversion. Block-level
 * conversion lives in read.ts and write.ts.
 */

import type { RichText, Annotations, TextRichText, MentionRichText } from "./types.js";
import { DEFAULT_ANNOTATIONS } from "./types.js";

/**
 * Set by the CLI entry so tokenizer warnings (e.g. dropped link schemes)
 * surface on stderr without coupling this module to process.stderr.
 * Tests leave it unset so test output stays clean.
 */
let warnHandler: ((msg: string) => void) | null = null;
export function setTokenizerWarnHandler(fn: ((msg: string) => void) | null): void {
  warnHandler = fn;
}

type MarkerKey = "bold" | "italic" | "strikethrough" | "code";
/**
 * `code` is deliberately absent: an inline code span needs a delimiter sized to
 * its own content (see codeSpan), which the open/close stack cannot express.
 * Code runs are emitted whole by runContent instead.
 */
const MARKER_ORDER: MarkerKey[] = ["bold", "italic", "strikethrough"];
const MARKERS: Record<MarkerKey, string> = {
  bold: "**",
  italic: "_",
  strikethrough: "~~",
  code: "`",
};

export function richTextToMarkdown(inputRuns: RichText[]): string {
  const runs = mergeAdjacentRuns(inputRuns);
  // Escaping is decided over the whole line, not one run at a time. Two
  // adjacent plain runs can each hold a character that looks literal in
  // isolation while the concatenation hands the write-path scanner a matching
  // pair — `5*x` followed by ` and 2*3` came back with `x and 2` italicised.
  const scope = runs
    .map((r) => (r.type === "text" && !r.annotations.code ? r.text.content : ""))
    .join("");
  // The markers this function adds are not in `scope`, and a literal `*` can
  // pair with one of them: `2*3, see **notes**` came back italic.
  const hasMarkers = runs.some((r) => r.annotations.bold || r.annotations.italic);
  let out = "";
  const openStack: MarkerKey[] = [];
  // Track whether italic was opened with _ or * so we close with the same char.
  // We switch to * when the preceding char is a word char (intraword _ would be
  // parsed as literal by the write-path CommonMark scanner).
  let italicChar = "_";
  // Where the current italic opener sits in `out`, so the close-side rewrite
  // below can correct that exact character instead of hunting backwards for an
  // underscore — the hunt could land on one inside the run's own text.
  let italicOpenIdx = -1;

  for (const run of runs) {
    const desired = activeMarkers(run.annotations);
    const hasLink = isLinkRun(run);

    // Find the deepest stack marker that must close (not in desired).
    // Everything above it must also close, even if still desired — we'll
    // re-open those after the unwanted marker is gone.
    let mustCloseFrom = openStack.length;
    for (let j = 0; j < openStack.length; j++) {
      if (!desired.includes(openStack[j]!)) {
        mustCloseFrom = j;
        break;
      }
    }

    // Close from top down to mustCloseFrom, collecting markers that
    // need to re-open because they're still in `desired`.
    const toReopen: MarkerKey[] = [];
    while (openStack.length > mustCloseFrom) {
      const top = openStack.pop()!;
      out += top === "italic" ? italicChar : MARKERS[top];
      if (desired.includes(top)) {
        toReopen.push(top);
      }
    }

    // Re-open markers that were closed prematurely (reverse to restore order).
    for (let j = toReopen.length - 1; j >= 0; j--) {
      const m = toReopen[j]!;
      const openChar = (m === "italic")
        ? (/\w/.test(out[out.length - 1] ?? "") ? "*" : "_")
        : MARKERS[m];
      if (m === "italic") { italicChar = openChar; italicOpenIdx = out.length; }
      out += openChar;
      openStack.push(m);
    }

    // Open any markers in `desired` that are not currently open.
    for (const marker of desired) {
      if (!openStack.includes(marker)) {
        const openChar = (marker === "italic")
          ? (/\w/.test(out[out.length - 1] ?? "") ? "*" : "_")
          : MARKERS[marker];
        if (marker === "italic") { italicChar = openChar; italicOpenIdx = out.length; }
        out += openChar;
        openStack.push(marker);
      }
    }

    // Guard against intraword underscore: if italic just closed with `_` and
    // the next content starts with a word char, switch the already-emitted `_`
    // to `*`. This handles the close side; the open side uses italicChar above.
    const content = runContent(run, scope, hasMarkers);
    const firstContentChar = hasLink ? "[" : (content[0] ?? "");
    if (
      out.length >= 2 &&
      out[out.length - 1] === "_" &&
      /\w/.test(out[out.length - 2]!) &&
      /\w/.test(firstContentChar)
    ) {
      if (openStack.length > 0) {
        // There are still open markers — close and reopen them to bracket the _
        const remaining = [...openStack];
        while (openStack.length > 0) {
          const top = openStack.pop()!;
          out += top === "italic" ? italicChar : MARKERS[top];
        }
        for (const m of remaining) {
          const openChar = (m === "italic")
            ? (/\w/.test(out[out.length - 1] ?? "") ? "*" : "_")
            : MARKERS[m];
          if (m === "italic") { italicChar = openChar; italicOpenIdx = out.length; }
          out += openChar;
          openStack.push(m);
        }
      } else {
        // No remaining open markers — switch the trailing _ to * to avoid
        // the intraword rule treating it as literal.
        out = out.slice(0, -1) + "*";
        // Correct the opener we actually wrote. Scanning back for "an
        // underscore" used to rewrite one belonging to the text instead,
        // silently turning content like `a_b` into `a*b`.
        if (italicOpenIdx >= 0 && out[italicOpenIdx] === "_") {
          out = out.slice(0, italicOpenIdx) + "*" + out.slice(italicOpenIdx + 1);
        }
      }
    }

    // Emit the run content
    if (hasLink) {
      const url = linkUrl(run);
      out += `[${content}](${url})`;
    } else {
      out += content;
    }
  }

  // Close any remaining open markers
  while (openStack.length > 0) {
    const top = openStack.pop()!;
    out += top === "italic" ? italicChar : MARKERS[top];
  }

  return out;
}

/**
 * Join consecutive text runs carrying identical annotations and the same link.
 *
 * Notion caps a run at 2000 characters, so a longer inline code span arrives as
 * several adjacent runs. Since `code` left MARKER_ORDER each run gets its own
 * delimiter pair, and `a` + `b` was emitted as `` `a``b` `` — which reads back
 * as one span whose content is ``a`b``, growing by two characters per
 * round-trip until the annotation collapses entirely. Merging first is also
 * exactly what the open/close stack used to do for these runs.
 */
function mergeAdjacentRuns(runs: RichText[]): RichText[] {
  const out: RichText[] = [];
  for (const run of runs) {
    const prev = out[out.length - 1];
    if (
      prev !== undefined &&
      prev.type === "text" &&
      run.type === "text" &&
      sameAnnotations(prev.annotations, run.annotations) &&
      isLinkRun(prev) === isLinkRun(run) &&
      linkUrl(prev) === linkUrl(run)
    ) {
      const content = prev.text.content + run.text.content;
      out[out.length - 1] = { ...prev, text: { ...prev.text, content }, plain_text: content };
      continue;
    }
    out.push(run);
  }
  return out;
}

function sameAnnotations(a: Annotations, b: Annotations): boolean {
  return a.bold === b.bold
    && a.italic === b.italic
    && a.strikethrough === b.strikethrough
    && a.underline === b.underline
    && a.code === b.code
    && a.color === b.color;
}

function activeMarkers(annotations: Annotations): MarkerKey[] {
  const markers: MarkerKey[] = [];
  for (const key of MARKER_ORDER) {
    if (annotations[key]) markers.push(key);
  }
  return markers;
}

function isLinkRun(run: RichText): boolean {
  if (run.type !== "text") return false;
  return run.text.link !== null && run.text.link !== undefined;
}

function linkUrl(run: RichText): string {
  if (run.type !== "text" || !run.text.link) return "";
  return run.text.link.url;
}

/**
 * Find-and-replace across a rich-text array, treating the runs as a single
 * flat string. A match that spans multiple text runs is replaced with the
 * annotations of the match's first character. Non-text runs (equation,
 * mention) are opaque — any match that would cross them is skipped.
 *
 * Spans run boundaries so a match that crosses two adjacent text runs is
 * replaced correctly.
 */
export function findReplaceRichText(
  runs: RichText[],
  find: string,
  replace: string,
): { runs: RichText[]; count: number } {
  if (find.length === 0) return { runs, count: 0 };

  interface FlatChar {
    c: string;
    ref: RichText;
  }
  const flat: FlatChar[] = [];
  for (const run of runs) {
    const content = run.type === "text" ? run.text.content : run.plain_text;
    for (const c of content) flat.push({ c, ref: run });
  }

  let full = flat.map((f) => f.c).join("");
  let count = 0;
  let searchStart = 0;

  while (searchStart <= full.length) {
    const idx = full.indexOf(find, searchStart);
    if (idx === -1) break;

    let crossesNonText = false;
    for (let k = idx; k < idx + find.length; k++) {
      if (flat[k]!.ref.type !== "text") {
        crossesNonText = true;
        break;
      }
    }
    if (crossesNonText) {
      searchStart = idx + 1;
      continue;
    }

    const firstRef = flat[idx]!.ref;
    const replacementChars: FlatChar[] = [];
    for (const c of replace) replacementChars.push({ c, ref: firstRef });
    flat.splice(idx, find.length, ...replacementChars);
    full = flat.map((f) => f.c).join("");
    searchStart = idx + replace.length;
    count++;
  }

  if (count === 0) return { runs, count: 0 };

  const result: RichText[] = [];
  let i = 0;
  while (i < flat.length) {
    const currentRef = flat[i]!.ref;
    const start = i;
    while (i < flat.length && flat[i]!.ref === currentRef) i++;
    if (currentRef.type === "text") {
      const content = flat.slice(start, i).map((f) => f.c).join("");
      const linked = (currentRef as TextRichText).text.link;
      result.push({
        type: "text",
        text: { content, link: linked },
        annotations: { ...currentRef.annotations },
        plain_text: content,
        href: currentRef.href,
      } as RichText);
    } else {
      // Non-text runs are never split by find (we skip matches that cross them)
      result.push(currentRef);
    }
  }

  return { runs: result, count };
}

/**
 * Escape markdown marker characters in plain text so they survive round-trip
 * through markdownToRichText without being reinterpreted as formatting.
 *
 * Context-aware: uses all-or-nothing per character type to avoid context-shift
 * problems (where escaping one char changes a neighbor's parsing context).
 *
 * - `_` : skip ALL escaping when every underscore in the string is intraword
 *         (surrounded by \w on both sides). Common win: `multi_select_value`.
 * - `*` : skip ALL escaping when every asterisk is between alphanumerics AND
 *         the run is not inside bold/italic context. Common win: `2*3 = 6`.
 */
export function escapeMarkdownContent(s: string, inEmphasisCtx: boolean = false, scope: string = s): string {
  const escUnderscore = hasEmphasisUnderscore(s);
  const escAsterisk = inEmphasisCtx || hasEmphasisAsterisk(s, scope);
  // Each of these scans the whole line, and runContent calls this once per run.
  // A run with no `$` (or no `<`) cannot be changed by the answer, so skip it.
  const escDollar = s.includes("$") && hasEquationDollar(scope);
  const escAngle = s.includes("<") && hasDateMention(scope);
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    if (c === "_" && escUnderscore) { out += "\\_"; }
    else if (c === "*" && escAsterisk) { out += "\\*"; }
    else if (c === "$" && escDollar) { out += "\\$"; }
    else if (c === "<" && escAngle) { out += "\\<"; }
    else if (c === "\\" || c === "`" || c === "~" || c === "[" || c === "]") { out += "\\" + c; }
    else { out += c; }
  }
  return out;
}

/**
 * Whether any `$` in the text would open an inline equation when read back.
 * Must stay in step with the scanner's rule in markdownToRichText — nothing
 * escaped `$` at all, so a paragraph reading `The variable $n$ is the count`
 * came back with `$n$` retyped as an equation run and the dollars gone.
 */
function hasEquationDollar(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "$") continue;
    const next = s[i + 1];
    if (next === undefined || next === "$" || /\s/.test(next)) continue;
    if (s[i - 1] === "$") continue;
    const end = s.indexOf("$", i + 1);
    if (end === -1 || end <= i + 1) continue;
    if (/\s/.test(s[end - 1]!)) continue;
    const after = s[end + 1];
    if (after !== undefined && /[A-Za-z0-9]/.test(after)) continue;
    return true;
  }
  return false;
}

/** Whether any `<...>` in the text would be read back as a date mention. */
function hasDateMention(s: string): boolean {
  for (let i = s.indexOf("<"); i !== -1; i = s.indexOf("<", i + 1)) {
    const close = s.indexOf(">", i + 1);
    if (close === -1) return false;
    if (DATE_MENTION_RE.test(s.slice(i + 1, close))) return true;
  }
  return false;
}

/** True when at least one underscore could trigger italic (not purely intraword). */
function hasEmphasisUnderscore(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== "_") continue;
    const prev = i > 0 ? s[i - 1]! : "";
    const next = i < s.length - 1 ? s[i + 1]! : "";
    if (!(/\w/.test(prev) && /\w/.test(next))) return true;
  }
  return false;
}

/** True when at least one asterisk could trigger emphasis (not purely between alphanums). */
/**
 * Whether any `*` in the text would be read back as emphasis, and so has to be
 * escaped. This must stay in step with `canDelimit` — when the two
 * disagreed, one direction lost an annotation and the other lost the literal
 * asterisks from text such as `5*x*2`.
 */
function hasEmphasisAsterisk(s: string, scope: string = s): boolean {
  if (!s.includes("*")) return false;
  // Scanned over `scope` — the whole line — because the write-path scanner
  // sees the concatenation, not this run alone. Deciding from `s` let two
  // runs each keep an asterisk that only pairs up once they are joined.
  //
  // Single pass. The nested "look for a closer" loop this replaces restarted
  // from every asterisk, and its search range only ever shrank, so the first
  // asterisk already decided the answer for all of them — the later passes
  // were re-derived, not new information. On a line where no asterisk short-
  // circuits (each followed by an alphanumeric, each preceded by a space —
  // `takes *ctx and *req`) that cost was quadratic per run and quadratic
  // again across runs: 200 runs over 23k characters took 2.5s, now ~5ms.
  let sawOpener = false;
  for (let i = 0; i < scope.length; i++) {
    if (scope[i] !== "*") continue;
    const next = i < scope.length - 1 ? scope[i + 1]! : "";
    if (!/[A-Za-z0-9]/.test(next)) return true;
    // An opener needs a closer later in the text; a lone `*` stays literal.
    if (sawOpener && /\S/.test(scope[i - 1] ?? "")) return true;
    sawOpener = true;
  }
  return false;
}

/**
 * An inline code span delimited by a run of backticks longer than any run
 * inside the content, per CommonMark. A fixed single backtick truncated any
 * span that contained one: a code run holding ``a`b`` came back as code "a"
 * followed by the literal text "b`".
 *
 * A space is added each side when the content starts or ends with a backtick
 * (or the delimiters merge into it) or with a space (or a reader strips one
 * from each end and the content loses it). Readers remove exactly one pair.
 *
 * All-whitespace content is the exception: CommonMark only strips the pair
 * when the content is *not* entirely spaces, so padding one would never be
 * taken back and a code span holding a single space came back holding three.
 * Unpadded it round-trips exactly, because that same rule leaves it alone.
 */
function codeSpan(content: string): string {
  if (content.length === 0) return "";
  let longest = 0;
  for (const m of content.match(/`+/g) ?? []) if (m.length > longest) longest = m.length;
  const fence = "`".repeat(longest + 1);
  const needsPad = /^[`\s]/.test(content) || /[`\s]$/.test(content);
  const pad = needsPad && content.trim().length > 0 ? " " : "";
  return `${fence}${pad}${content}${pad}${fence}`;
}

function runContent(run: RichText, scope: string = "", lineHasMarkers = false): string {
  if (run.type === "text") {
    // Code content is literal, but the delimiter has to be sized to it.
    if (run.annotations.code) return codeSpan(run.text.content);
    return escapeMarkdownContent(run.text.content, lineHasMarkers, scope || run.text.content);
  }
  if (run.type === "equation") return `$${run.equation.expression}$`;
  if (run.type === "mention") {
    const m = run.mention;
    // Every label here is remote text — a person's name, a page or link-preview
    // title — so it is escaped before it goes inside `[...]`. Left raw, a `]`
    // in a title ended the link early and the rest became a link of its own.
    const label = escapeMarkdownContent(run.plain_text);
    if (m.type === "user") return `[${label}](notion://user/${m.user.id})`;
    if (m.type === "page") return `[${label}](notion://page/${m.page.id})`;
    if (m.type === "database") return `[${label}](notion://database/${m.database.id})`;
    if (m.type === "date") {
      const range = m.date.end ? `${m.date.start}..${m.date.end}` : m.date.start;
      return `<${range}>`;
    }
    if (m.type === "link_preview") return `[${label}](${m.link_preview.url})`;
    // Notion adds mention kinds over time; render the escaped text rather than
    // emitting an unknown shape raw.
    return label;
  }
  // Unreachable for the run types we model; kept for a shape Notion adds later.
  // Escaped for the same reason the mention kinds are: it is remote text.
  return escapeMarkdownContent((run as { plain_text?: string }).plain_text ?? "");
}

/**
 * Write path: Markdown inline → Notion rich-text runs.
 *
 * Two passes. `scanInline` cuts the text into literal text, finished runs
 * (code, equations, mentions, links) and delimiter runs of `*`, `_` or `~`.
 * `markdownToRichText` then walks those with the set of open annotations.
 *
 * A delimiter opens only when something later in the text closes it, so that
 * `src/**\/*.ts`, `**kwargs`, `2 ** 8` and `_next/` stay as they are.
 *
 * Escapes: a backslash before any marker character treats it literally.
 */

interface ScannerState {
  bold: boolean;
  italic: boolean;
  strikethrough: boolean;
  code: boolean;
}

const PLAIN: ScannerState = { bold: false, italic: false, strikethrough: false, code: false };

interface Delimiter {
  kind: "delimiter";
  char: "*" | "_" | "~";
  length: number;
  /** Characters either side of the run; empty at the ends of the text. */
  prev: string;
  next: string;
}

type InlineToken = { kind: "text"; text: string } | { kind: "runs"; runs: RichText[] } | Delimiter;

export { unescapeLabel };

function scanInline(md: string, inLabel: boolean): InlineToken[] {
  const tokens: InlineToken[] = [];
  let buffer = "";
  const flush = (): void => {
    if (buffer.length > 0) tokens.push({ kind: "text", text: buffer });
    buffer = "";
  };
  const pushRuns = (...runs: RichText[]): void => {
    flush();
    tokens.push({ kind: "runs", runs });
  };

  let i = 0;
  while (i < md.length) {
    const c = md[i]!;
    const next = md[i + 1];

    // Escape
    if (c === "\\" && next !== undefined && isMarkerChar(next)) {
      buffer += next;
      i += 2;
      continue;
    }

    // Inline equation $...$  (single $, not $$)
    // Uses a pandoc-style tightness rule so currency like "$5 and $10" is not
    // misparsed: the opening $ must be followed by non-whitespace, the closing
    // $ must be preceded by non-whitespace, and the closing $ must not be
    // followed by an alphanumeric (so "$5$45" isn't two concatenated "equations").
    // The preceding character must not be `$` either, or the second `$` of a
    // literal `$$x$$` opens an equation and rewrites the text as text+equation+text.
    if (c === "$" && next !== "$" && md[i - 1] !== "$" && next !== undefined && !/\s/.test(next)) {
      // Skip an escaped `\$`. A literal dollar written by escapeMarkdownContent
      // was being accepted as the closing delimiter, so a paragraph mixing
      // prose dollars with a real equation run swallowed the equation and
      // emitted a new one whose expression ended in the stray backslash.
      const end = indexOfUnescaped(md, "$", i + 1);
      if (end !== -1 && end > i + 1 && !/\s/.test(md[end - 1]!)) {
        const afterClose = md[end + 1];
        if (afterClose === undefined || !/[A-Za-z0-9]/.test(afterClose)) {
          const expr = md.slice(i + 1, end);
          pushRuns({
            type: "equation",
            equation: { expression: expr },
            annotations: { ...DEFAULT_ANNOTATIONS },
            plain_text: `$${expr}$`,
            href: null,
          });
          i = end + 1;
          continue;
        }
      }
    }

    // Date mention <YYYY-MM-DD[..YYYY-MM-DD]> — the shape runContent emits.
    // Unhandled, it came back as literal text and the mention was lost.
    if (c === "<") {
      const close = md.indexOf(">", i + 1);
      const dm = close === -1 ? null : DATE_MENTION_RE.exec(md.slice(i + 1, close));
      if (dm) {
        pushRuns({
          type: "mention",
          mention: { type: "date", date: { start: dm[1]!, end: dm[2] ?? null, time_zone: null } },
          annotations: { ...DEFAULT_ANNOTATIONS },
          plain_text: md.slice(i + 1, close),
          href: null,
        });
        i = close + 1;
        continue;
      }
    }

    // Inline code — opaque, no nesting. Opened by a run of N backticks and
    // closed by a run of exactly N, so a span containing backticks survives.
    if (c === "`") {
      let openLen = 1;
      while (md[i + openLen] === "`") openLen++;
      const end = findCodeFenceClose(md, i + openLen, openLen);
      if (end === -1) {
        buffer += md.slice(i, i + openLen);
        i += openLen;
        continue;
      }
      let inner = md.slice(i + openLen, end);
      // CommonMark strips one space from each end when both are spaces and the
      // content is not all spaces — exactly the pair codeSpan() adds.
      if (inner.length >= 2 && inner.startsWith(" ") && inner.endsWith(" ") && inner.trim().length > 0) {
        inner = inner.slice(1, -1);
      }
      pushRuns(makeRun(inner, { ...PLAIN, code: true }, null));
      i = end + openLen;
      continue;
    }

    // Link [text](url) — CommonMark also supports [text](url "title") where
    // the title is surrounded by double-quotes, single-quotes, or parens.
    // Notion's API doesn't have a title field on links, so we strip it.
    // Inside a label, an image (a README badge) contributes its alt text.
    const linkAt = inLabel && c === "!" && next === "[" ? i + 1 : i;
    if (md[linkAt] === "[") {
      const linkEnd = findLinkEnd(md, linkAt);
      if (linkEnd !== null) {
        const rawLabel = md.slice(linkAt + 1, linkEnd.labelEnd);
        const label = unescapeLabel(rawLabel);
        const url = stripLinkTitle(md.slice(linkEnd.urlStart, linkEnd.urlEnd));
        if (url.length > 0 && !isAllowedLinkUrl(url) && warnHandler && !inLabel) {
          warnHandler(
            `notionctl: link URL '${url}' is not one Notion accepts — kept label '${label}' as plain text. It takes complete URLs starting with https, http, mailto, tel, notion, ftp or sms.`,
          );
        }
        const mention = makeMentionRun(url, label);
        // The label is Markdown too: a linked `code` name kept its backticks
        // as text, and each sync wrote them into the page.
        if (mention) pushRuns(mention);
        // An empty label would leave nothing to click; show the address.
        else pushRuns(...parseInline(rawLabel || (isAllowedLinkUrl(url) ? url : ""), true).map((run) => (inLabel ? run : withLink(run, url))));
        i = linkEnd.urlEnd + 1;
        continue;
      }
    }

    if (c === "*" || c === "_" || c === "~") {
      let length = 1;
      while (md[i + length] === c) length++;
      flush();
      tokens.push({ kind: "delimiter", char: c, length, prev: md[i - 1] ?? "", next: md[i + length] ?? "" });
      i += length;
      continue;
    }

    buffer += c;
    i++;
  }
  flush();
  return tokens;
}

function isBlank(c: string): boolean {
  return c === "" || /\s/.test(c);
}

/**
 * Whether a delimiter run can open or close emphasis, judged by its neighbours.
 *
 * More permissive than CommonMark on purpose: `page get` writes an annotation
 * exactly as wide as the run it covers, so `**bold **text` — space inside the
 * markers — is something existing files contain and has to keep parsing.
 * `strong` is the two-character form, otherwise the one-character one.
 */
function canDelimit(d: Delimiter, role: "open" | "close", strong: boolean, inBold: boolean): boolean {
  const { char, prev, next } = d;
  if (isBlank(prev) && isBlank(next)) return false;
  if (char === "~") return true;
  if (char === "_") {
    if (/\w/.test(prev) && /\w/.test(next)) return false;
    if (!strong) return true;
    return role === "open" ? !isBlank(next) && !/\w/.test(prev) : !isBlank(prev) && !/\w/.test(next);
  }
  // A path glob: `src/**\/*.ts`.
  if (strong) return !(prev === "/" && next === "/");
  if (role === "close") return inBold || (!isBlank(prev) && !/[([{]/.test(prev));
  // `*.md`, `/*` and `$5 * $10` are not emphasis; words, quotes, brackets and
  // code are what an author puts in italics.
  if (inBold) return !isBlank(next);
  // Nor is `2*(a+b)*3`, where the marker sits between a word and a bracket.
  if (/[A-Za-z0-9]/.test(prev) && !/[\p{L}\p{N}]/u.test(next)) return false;
  return /[\p{L}\p{N}\p{Extended_Pictographic}"'“‘«(\[`#@$<&¿¡]/u.test(next);
}

/** Notion rejects a rich_text array longer than this. */
export const MAX_RUNS = 100;

export function markdownToRichText(md: string): RichText[] {
  const runs = parseInline(md, false);
  if (runs.length <= MAX_RUNS) return runs;
  // Only reached where the text cannot be divided over several blocks (a table
  // cell, a list item). Failing the whole document is worse than losing the
  // formatting at the end of one entry.
  warnHandler?.(
    `notionctl: a single block has ${runs.length} differently formatted pieces and Notion allows ${MAX_RUNS} — the end of it is written without formatting.`,
  );
  const tail = runs.slice(MAX_RUNS - 10).map((r) => (r.type === "text" ? r.text.content : r.plain_text)).join("");
  return [...runs.slice(0, MAX_RUNS - 10), ...splitLongRuns([makeRun(tail, PLAIN, null)])];
}

/** Every run in the text, however many there are. */
export function parseInline(md: string, inLabel = false): RichText[] {
  if (md.length === 0) return [];
  const tokens = scanInline(md, inLabel);

  // Where the last possible closer of each kind sits. An opener with nothing
  // after it to close it is literal text.
  const lastCloser = new Map<string, number>();
  tokens.forEach((t, idx) => {
    if (t.kind !== "delimiter" || t.length > 3) return;
    for (const strong of [false, true]) {
      if (hasPart(t, strong) && canDelimit(t, "close", strong, false)) lastCloser.set(`${t.char}${strong}`, idx);
    }
    // Inside bold the rule for closing `*` is looser; see canDelimit.
    if (hasPart(t, false) && canDelimit(t, "close", false, true)) lastCloser.set(`${t.char}inBold`, idx);
  });

  // The nearest opener takes the closer: in `2*3, see *this*` the first `*` is
  // text. Only a `*` outside bold can tell; every other marker may also close.
  const superseded = new Set<number>();
  let following: "open" | "close" | undefined;
  for (let idx = tokens.length - 1; idx >= 0; idx--) {
    const t = tokens[idx]!;
    if (t.kind !== "delimiter" || t.length > 3 || t.char !== "*" || !hasPart(t, false)) continue;
    if (following === "open") superseded.add(idx);
    if (canDelimit(t, "close", false, false)) following = "close";
    else if (canDelimit(t, "open", false, false)) following = "open";
  }

  const open = new Set<string>();
  const runs: RichText[] = [];
  let buffer = "";
  const state = (): ScannerState => ({
    bold: open.has("*true") || open.has("_true"),
    italic: open.has("*false") || open.has("_false"),
    strikethrough: open.has("~true"),
    code: false,
  });
  const flush = (): void => {
    if (buffer.length > 0) runs.push(makeRun(buffer, state(), null));
    buffer = "";
  };

  for (let idx = 0; idx < tokens.length; idx++) {
    const t = tokens[idx]!;
    if (t.kind === "text") {
      buffer += t.text;
      continue;
    }
    if (t.kind === "runs") {
      flush();
      runs.push(...t.runs.map((run) => withState(run, state())));
      continue;
    }
    // `** **` is how `page get` writes a bold space standing alone, and has
    // blanks on both sides like the `**` of `2 ** 8`.
    const space = tokens[idx + 1];
    const closer = tokens[idx + 2];
    if (t.length === 2 && t.char === "*" && !open.has("*true") && space?.kind === "text" && space.text.trim() === ""
      && closer?.kind === "delimiter" && closer.char === "*" && closer.length === 2) {
      flush();
      runs.push(makeRun(space.text, { ...state(), bold: true }, null));
      idx += 2;
      continue;
    }
    // `****` between two bold runs closes one and opens the next; `page get`
    // writes it when the formatting inside the bold changes.
    if (t.char === "*" && t.length === 4 && open.has("*true")) continue;
    // Only `~~` is a marker; `~5` and `~/dir` are text.
    if (t.length > 3 || (t.char === "~" && t.length !== 2)) {
      buffer += t.char.repeat(t.length);
      continue;
    }
    for (const strong of [true, false]) {
      if (!hasPart(t, strong)) continue;
      const key = `${t.char}${strong}`;
      const inBold = t.char === "*" && !strong && state().bold;
      if (open.has(key)) {
        if (canDelimit(t, "close", strong, inBold)) {
          flush();
          open.delete(key);
          continue;
        }
      } else if (!strong && !inBold && superseded.has(idx)) {
        // literal
      } else if (canDelimit(t, "open", strong, inBold) && (lastCloser.get(inBold ? "*inBold" : key) ?? -1) > idx) {
        flush();
        open.add(key);
        continue;
      }
      buffer += t.char.repeat(strong ? 2 : 1);
    }
  }
  flush();
  return splitLongRuns(runs);
}

/** `***` holds a strong part and a plain one; `~` only exists doubled. */
function hasPart(d: Delimiter, strong: boolean): boolean {
  return strong ? d.length === 2 || (d.length === 3 && d.char !== "~") : d.length % 2 === 1 && d.char !== "~";
}

/** Add the surrounding emphasis to a run that was finished on its own. */
function withState(run: RichText, state: ScannerState): RichText {
  if (run.type === "equation") return run;
  const a = run.annotations;
  return {
    ...run,
    annotations: {
      ...a,
      bold: a.bold || state.bold,
      italic: a.italic || state.italic,
      strikethrough: a.strikethrough || state.strikethrough,
    },
  };
}

function withLink(run: RichText, url: string): RichText {
  if (run.type !== "text") return run;
  return { ...run, text: { ...run.text, link: isAllowedLinkUrl(url) ? { url } : null }, href: url };
}

/**
 * Strip an optional CommonMark link title from the raw URL portion of a
 * `[text](url "title")` construct. The title can be wrapped in `"..."`,
 * `'...'`, or `(...)`. We trim trailing whitespace + the title if present,
 * returning just the URL.
 */
function stripLinkTitle(raw: string): string {
  const trimmed = raw.trimEnd();
  if (trimmed.length === 0) return raw;
  const last = trimmed[trimmed.length - 1]!;
  if (last === '"' || last === "'") {
    const open = trimmed.lastIndexOf(last, trimmed.length - 2);
    if (open > 0 && /\s/.test(trimmed[open - 1]!)) {
      return trimmed.slice(0, open).trimEnd();
    }
  }
  if (last === ")") {
    const open = trimmed.lastIndexOf("(", trimmed.length - 2);
    if (open > 0 && /\s/.test(trimmed[open - 1]!) && !trimmed.slice(open + 1, -1).includes("(")) {
      return trimmed.slice(0, open).trimEnd();
    }
  }
  return raw;
}

/**
 * Undo `escapeMarkdownContent` for a link label. The scanner unescapes as it
 * buffers text, but a label is sliced out in one piece and never passes
 * through that loop, so it needs the same treatment here.
 */
function unescapeLabel(s: string): string {
  let out = "";
  for (let i = 0; i < s.length; i++) {
    const next = s[i + 1];
    if (s[i] === "\\" && next !== undefined && isMarkerChar(next)) {
      out += next;
      i++;
    } else {
      out += s[i];
    }
  }
  return out;
}

function isMarkerChar(c: string): boolean {
  // `$` and `<` open an inline equation and a date mention respectively, so
  // they need to be escapable too — otherwise there was no way to write either
  // one literally.
  return c === "*" || c === "_" || c === "~" || c === "`" || c === "["
    || c === "]" || c === "\\" || c === "$" || c === "<";
}

/** Index of the next unescaped `ch` at or after `from`, or -1. */
function indexOfUnescaped(md: string, ch: string, from: number): number {
  for (let i = from; i < md.length; i++) {
    if (md[i] === "\\") { i++; continue; }
    if (md[i] === ch) return i;
  }
  return -1;
}

/** Index of a backtick run of exactly `len`, at or after `from`. */
function findCodeFenceClose(md: string, from: number, len: number): number {
  let i = from;
  while (i < md.length) {
    if (md[i] !== "`") { i++; continue; }
    let run = 1;
    while (md[i + run] === "`") run++;
    if (run === len) return i;
    i += run;
  }
  return -1;
}

/**
 * A date mention as runContent writes it: an ISO date, optionally a `..` range.
 * Anchored, so ordinary angle-bracketed text is left alone.
 */
const DATE_MENTION_RE =
  /^(\d{4}-\d{2}-\d{2}(?:T[0-9:.+\-Z]+)?)(?:\.\.(\d{4}-\d{2}-\d{2}(?:T[0-9:.+\-Z]+)?))?$/;

/**
 * Link URL safelist for rich-text conversion. Notion's API only accepts a
 * small set of URL schemes in `text.link.url`; anything else is rejected at
 * write time with "Invalid URL for link". The schemes below are the ones
 * verified to work against the live API. Fragment-only (#anchor) and
 * relative (/path) URLs are NOT in this list — Notion rejects both — so
 * those links degrade gracefully to plain text.
 */
const ALLOWED_LINK_SCHEMES = /^(https?|mailto|tel|notion|ftp|sms):/i;
function isAllowedLinkUrl(url: string): boolean {
  if (!ALLOWED_LINK_SCHEMES.test(url)) return false;
  // `http://<host>:8080` and a bare `https://` have the right scheme and still
  // failed the whole document with "Invalid URL for link".
  try {
    new URL(url);
    return true;
  } catch {
    return false;
  }
}

function findLinkEnd(md: string, startIdx: number): { labelEnd: number; urlStart: number; urlEnd: number } | null {
  // startIdx points at '['. Find matching ']', then '(' immediately after, then matching ')'.
  let depth = 1;
  let i = startIdx + 1;
  while (i < md.length) {
    if (md[i] === "\\") { i += 2; continue; }
    if (md[i] === "[") depth++;
    if (md[i] === "]") {
      depth--;
      if (depth === 0) break;
    }
    i++;
  }
  if (depth !== 0) return null;
  const labelEnd = i;
  if (md[i + 1] !== "(") return null;
  const urlStart = i + 2;
  // Match balanced parentheses in the URL (e.g. Wikipedia links)
  let parenDepth = 1;
  let j = urlStart;
  while (j < md.length && parenDepth > 0) {
    if (md[j] === "\\") { j += 2; continue; }
    if (md[j] === "(") parenDepth++;
    else if (md[j] === ")") parenDepth--;
    if (parenDepth > 0) j++;
  }
  if (parenDepth !== 0) return null;
  return { labelEnd, urlStart, urlEnd: j };
}

const MAX_RICH_TEXT_LENGTH = 2000;

/**
 * Split any rich-text runs whose content exceeds Notion's 2000-character
 * limit into multiple runs with identical annotations.
 *
 * Splits at UTF-16 code-unit boundaries but never in the middle of a
 * surrogate pair, so emoji and astral-plane characters stay intact.
 */
export function splitLongText(content: string): string[] {
  const chunks: string[] = [];
  let offset = 0;
  while (offset < content.length) {
    let end = Math.min(offset + MAX_RICH_TEXT_LENGTH, content.length);
    if (end < content.length) {
      const code = content.charCodeAt(end - 1);
      if (code >= 0xD800 && code <= 0xDBFF) end -= 1;  // don't split a surrogate pair
    }
    chunks.push(content.slice(offset, end));
    offset = end;
  }
  return chunks;
}

export function splitLongRuns(runs: RichText[]): RichText[] {
  const result: RichText[] = [];
  for (const run of runs) {
    if (run.type !== "text" || run.text.content.length <= MAX_RICH_TEXT_LENGTH) {
      result.push(run);
      continue;
    }
    for (const chunk of splitLongText(run.text.content)) {
      result.push({ ...run, text: { ...run.text, content: chunk }, plain_text: chunk });
    }
  }
  return result;
}

const NOTION_MENTION_RE = /^notion:\/\/(user|page|database)\/([0-9a-fA-F-]+)$/;
const CANONICAL_ID_RE = /^[0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12}$/i;

/**
 * `notion://user/<id>` and friends are how the read path writes a mention.
 * Rebuilding the mention run keeps it a mention in Notion — written back as an
 * ordinary link it would become a URL nothing can follow. Anything that is not
 * a well-formed id falls through to the normal link handling.
 */
function makeMentionRun(url: string, label: string): MentionRichText | null {
  const m = NOTION_MENTION_RE.exec(url);
  if (!m) return null;
  const raw = m[2]!;
  // Dashes anywhere summing to 32 hex characters used to pass, and the id went
  // to the API verbatim — one stray dash failed the entire request.
  if (!CANONICAL_ID_RE.test(raw)) return null;
  const hex = raw.replace(/-/g, "").toLowerCase();
  const id = `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
  const kind = m[1] as "user" | "page" | "database";
  const mention = kind === "user"
    ? { type: "user" as const, user: { id } }
    : kind === "page"
      ? { type: "page" as const, page: { id } }
      : { type: "database" as const, database: { id } };
  return {
    type: "mention",
    mention,
    annotations: { ...DEFAULT_ANNOTATIONS },
    plain_text: label,
    href: null,
  };
}

function makeRun(content: string, state: ScannerState, linkUrl: string | null): TextRichText {
  return {
    type: "text",
    text: {
      content,
      link: linkUrl && isAllowedLinkUrl(linkUrl) ? { url: linkUrl } : null,
    },
    annotations: {
      ...DEFAULT_ANNOTATIONS,
      bold: state.bold,
      italic: state.italic,
      strikethrough: state.strikethrough,
      code: state.code,
    },
    plain_text: content,
    href: linkUrl,
  };
}
