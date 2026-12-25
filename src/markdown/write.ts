/**
 * Markdown → block tree conversion (write path).
 *
 * Line-based parser. Groups lines into block-level units:
 *   - fenced code blocks
 *   - HTML details (toggles)
 *   - HTML comment markers (pass-through)
 *   - GFM tables (table rows separated by header separator row)
 *   - GFM alerts (callouts via > [!NOTE] prefix)
 *   - blockquotes, lists, to_dos, headings, paragraphs
 *
 * Inline formatting within each line is delegated to markdownToRichText.
 *
 * Split across Tasks 19 (basic) and 20 (complex + pass-through).
 */

import { markdownToRichText, MAX_RUNS, parseInline, splitLongRuns, unescapeLabel } from "./tokenizer.js";
import type { Block, CalloutIcon, RichText } from "./types.js";
import { HOSTED_ICON } from "./types.js";

const ALERT_TYPE_TO_EMOJI: Record<string, string> = {
  NOTE: "💡",
  TIP: "🔥",
  WARNING: "⚠️",
  IMPORTANT: "❗",
  CAUTION: "🛑",
};

/**
 * Rebuild a callout icon from the sidecar the read path wrote. A URL is an
 * external icon, `notion:<name>:<color>` one of Notion's built-ins, and
 * anything else an emoji. An icon marked as unreconstructible falls back to the
 * alert default with a warning rather than writing a URL that has expired.
 */
function calloutIcon(value: string | undefined, alertType: string): CalloutIcon {
  const fallback = { type: "emoji" as const, emoji: ALERT_TYPE_TO_EMOJI[alertType] ?? "💡" };
  if (!value) return fallback;
  if (value === HOSTED_ICON) {
    warnHandler?.(
      "notionctl: a callout icon uploaded to Notion cannot be written back — its URL is temporary. The callout keeps a default icon; set it again in Notion, or use an image URL.",
    );
    return fallback;
  }
  if (/^https?:\/\//i.test(value)) return { type: "external", external: { url: value } };
  const builtin = /^notion:([\w-]+):([\w-]+)$/.exec(value);
  if (builtin) return { type: "icon", icon: { name: builtin[1]!, color: builtin[2]! } };
  // Anything left has to be an emoji. A hand-edited sidecar reaches here with
  // whatever was typed, and Notion rejects the whole request rather than just
  // the icon, so require an actual pictograph rather than ruling out words.
  // Anchored: "contains an emoji" let `🚀 launch` through, and Notion rejects
  // the whole request for a bad icon rather than just dropping it.
  const looksLikeEmoji = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}|[\p{Mn}\u200D\uFE0F\u20E3\u0030-\u0039#*])+$/u.test(value);
  if (!looksLikeEmoji) {
    warnHandler?.(
      `notionctl: '${value.replace(/[\p{Cc}\p{Cf}]/gu, "")}' is not an emoji, an image URL, or notion:<name>:<colour> — the callout keeps its default icon.`,
    );
    return fallback;
  }
  return { type: "emoji", emoji: value };
}

const NOTION_COLORS = new Set([
  "default", "gray", "brown", "orange", "yellow", "green", "blue", "purple", "pink", "red",
  "gray_background", "brown_background", "orange_background", "yellow_background",
  "green_background", "blue_background", "purple_background", "pink_background", "red_background",
]);

/** A colour Notion does not know fails the whole request, so fall back instead. */
function calloutColor(value: string | undefined, alertType: string): string {
  const fallback = ALERT_TYPE_TO_COLOR[alertType] ?? "default";
  if (value === undefined) return fallback;
  if (NOTION_COLORS.has(value)) return value;
  warnHandler?.(
    `notionctl: '${value.replace(/[\p{Cc}\p{Cf}]/gu, "")}' is not a Notion colour — the callout keeps its default.`,
  );
  return fallback;
}

const ALERT_TYPE_TO_COLOR: Record<string, string> = {
  NOTE: "blue_background",
  TIP: "green_background",
  WARNING: "yellow_background",
  IMPORTANT: "red_background",
  CAUTION: "red_background",
};

// The sidecar comment supports an optional trailing suffix (e.g. `name="foo"
// hosted=notion`) that the read path uses to convey extra info for
// Notion-hosted media blocks. The write path only cares about `type` and
// `id`, so the trailing portion is matched non-greedily and discarded.
const PASS_THROUGH_RE = /^<!--\s*notion-block:\s*(\w+)\s+id=([\w-]+)(?:\s[^>]*)?\s*-->$/;

export const MEDIA_TYPES = new Set(["image", "video", "file", "pdf", "audio"]);
/** Blocks with no content of their own, rebuilt from their sidecar alone. */
const STRUCTURAL_SIDECAR_TYPES = new Set(["table_of_contents", "breadcrumb"]);
const LINK_SIDECAR_TYPES = new Set(["bookmark", "link_preview", "embed"]);
/**
 * A link line whose sidecar names one of these is a *reference* to a block the
 * replace path deliberately leaves in place. Writing anything for it would sit
 * alongside the block that was kept, so the pair is consumed and dropped.
 */
const PRESERVED_SIDECAR_TYPES = new Set(["child_page", "child_database"]);

function peekSidecar(lines: string[], startIdx: number): { type: string; nextIdx: number } | null {
  let i = startIdx;
  while (i < lines.length && lines[i]!.trim().length === 0) i++;
  if (i >= lines.length) return null;
  const m = PASS_THROUGH_RE.exec(lines[i]!.trim());
  if (!m) return null;
  return { type: m[1]!, nextIdx: i + 1 };
}

/** Index of the next non-blank line at or after `from`, or -1 when there is none. */
function nextContentIdx(lines: string[], from: number): number {
  let j = from;
  while (j < lines.length && lines[j]!.trim().length === 0) j++;
  return j < lines.length ? j : -1;
}

function parseBareLinkLine(line: string): { label: string; url: string } | null {
  if (!line.startsWith("[")) return null;
  let i = 1;
  let depth = 1;
  while (i < line.length && depth > 0) {
    if (line[i] === "\\") { i += 2; continue; }
    if (line[i] === "[") depth++;
    else if (line[i] === "]") { depth--; if (depth === 0) break; }
    i++;
  }
  if (depth !== 0) return null;
  const labelEnd = i;
  if (line[i + 1] !== "(") return null;
  let parenDepth = 1;
  let j = i + 2;
  while (j < line.length && parenDepth > 0) {
    if (line[j] === "\\") { j += 2; continue; }
    if (line[j] === "(") parenDepth++;
    else if (line[j] === ")") { parenDepth--; if (parenDepth === 0) break; }
    j++;
  }
  if (parenDepth !== 0) return null;
  if (j !== line.length - 1) return null;
  const label = line.slice(1, labelEnd);
  const url = line.slice(labelEnd + 2, j);
  if (url.length === 0) return null;
  return { label, url };
}

export function markdownToBlocks(md: string): Block[] {
  // Normalize CRLF and stray CR to LF so paragraph runs don't carry trailing
  // carriage returns that would bleed into Notion rich_text content.
  const normalized = md.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const ctx: ParseContext = { warnedHeadingDowngrade: false, promoted: false };
  const blocks = markdownToBlocksInternal(normalized, ctx, 0);
  if (ctx.promoted && warnHandler) {
    warnHandler(
      "notionctl: content nested deeper than 2 levels was moved up beside its parent. Notion's API supports at most 2 levels of nested children.",
    );
  }
  return blocks;
}

interface ParseContext {
  warnedHeadingDowngrade: boolean;
  /** Set when any block had to be promoted out of a full container. */
  promoted: boolean;
}

/**
 * Notion rejects any request whose `children` nest more than two levels below
 * the top-level array: a block may sit at depth 0, 1 or 2, but a depth-2 block
 * may not carry children of its own. Verified live against the API — exceeding
 * it fails the entire request, not just the offending block.
 */
const MAX_BLOCK_DEPTH = 2;

function canNestAt(depth: number): boolean {
  return depth < MAX_BLOCK_DEPTH;
}

/**
 * Attach `children` to a container block's payload, or hand them back for the
 * caller to emit as siblings when one more level would exceed Notion's limit.
 * Promoting keeps the content; nesting it would fail the whole request.
 */
function nestOrPromote(data: { children?: Block[] }, children: Block[], depth: number, ctx: ParseContext): Block[] {
  if (children.length === 0) return [];
  if (canNestAt(depth)) {
    // A table carries its rows as children, so it needs one more level than a
    // block that ends at itself — Notion does not even accept `table` as a type
    // at the deepest level. Only the table and what follows it move out, which
    // keeps reading order and leaves siblings that fit where they are.
    const firstTable = canNestAt(depth + 1) ? -1 : children.findIndex((b) => b.type === "table");
    if (firstTable === -1) {
      data.children = children;
      return [];
    }
    if (firstTable > 0) data.children = children.slice(0, firstTable);
    ctx.promoted = true;
    return children.slice(firstTable);
  }
  ctx.promoted = true;
  return children;
}

/** Depth to parse a container's body at — the same depth once nesting is full. */
function childDepth(depth: number): number {
  return canNestAt(depth) ? depth + 1 : depth;
}

function markdownToBlocksInternal(md: string, ctx: ParseContext, depth: number): Block[] {
  const lines = md.split("\n");
  const blocks: Block[] = [];
  let i = 0;
  let tableNoHeader = false;
  let pendingHeading: HeadingLevel | null = null;

  while (i < lines.length) {
    const line = lines[i]!;
    const trimmed = line.trim();

    if (trimmed.length === 0) {
      i++;
      continue;
    }

    // Fenced code block — match closing fence with same or more backticks/tildes
    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch) {
      const fenceChar = fenceMatch[1]![0]!;
      const fenceLen = fenceMatch[1]!.length;
      const lang = fenceMatch[2]!.trim();
      const closePat = fenceChar === "`"
        ? new RegExp(`^\`{${fenceLen},}\\s*$`)
        : new RegExp(`^~{${fenceLen},}\\s*$`);
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !closePat.test(lines[i]!.replace(/^ {0,3}/, ""))) {
        codeLines.push(lines[i]!);
        i++;
      }
      i++;  // consume closing fence
      blocks.push(makeCodeBlock(codeLines.join("\n"), lang));
      continue;
    }

    // Divider (---, ***, ___)
    if (isDivider(trimmed)) {
      blocks.push(makeDividerBlock());
      i++;
      continue;
    }

    // Image: ![alt](url) — only when it's the entire line. Parses the URL
    // with balanced parentheses so links like Wikipedia's Foo_(bar).png work.
    const parsedImage = parseImageLine(trimmed);
    if (parsedImage) {
      const { alt, url } = parsedImage;
      if (!/^https?:\/\//i.test(url)) {
        // Skip non-HTTP image URLs (javascript:, data:, file://, etc.)
        const shown = url.length > 80 ? `${url.slice(0, 77)}...` : url;
        warnHandler?.(
          `notionctl: image '${shown}' was left out — Notion only takes images by http(s) URL. For a local file, run 'notionctl file upload <file> --parent <page-id>'.`,
        );
        i++;
        continue;
      }
      // If the next non-blank line is a round-trip sidecar comment naming a
      // media type (video/file/pdf), upgrade the block's type so the original
      // Notion block type survives round-tripping from read → write.
      let blockType: "image" | "video" | "file" | "pdf" | "audio" = "image";
      const sidecar = peekSidecar(lines, i + 1);
      if (sidecar && MEDIA_TYPES.has(sidecar.type)) {
        blockType = sidecar.type as typeof blockType;
        i = sidecar.nextIdx;
      } else {
        i++;
      }
      const altText = unescapeLabel(alt);
      const caption = altText ? [{ type: "text", text: { content: altText, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" }, plain_text: altText, href: null }] : [];
      blocks.push({
        object: "block",
        id: "",
        type: blockType,
        has_children: false,
        [blockType]: {
          type: "external",
          external: { url },
          caption,
        },
      } as unknown as Block);
      continue;
    }

    // Bare link line: [caption](url) alone on a line. On its own this would
    // become a paragraph with a link, but when followed by a bookmark/
    // link_preview sidecar from the read path we upgrade it to that block type
    // so the round-trip preserves the original Notion block shape.
    if (trimmed.startsWith("[")) {
      const parsedLink = parseBareLinkLine(trimmed);
      if (parsedLink) {
        const sidecar = peekSidecar(lines, i + 1);
        if (sidecar && PRESERVED_SIDECAR_TYPES.has(sidecar.type)) {
          // The sub-page itself is untouched by a replace — see
          // LIVE_REFERENCE_TYPES in commands/page.ts. Emit nothing.
          i = sidecar.nextIdx;
          continue;
        }
        if (sidecar && LINK_SIDECAR_TYPES.has(sidecar.type)) {
          if (sidecar.type === "embed") {
            blocks.push({
              object: "block",
              id: "",
              type: "embed",
              has_children: false,
              embed: { url: parsedLink.url },
            } as unknown as Block);
          } else {
            const blockType = sidecar.type as "bookmark" | "link_preview";
            const caption = unescapeLabel(parsedLink.label);
            const captionRuns = caption && caption !== parsedLink.url
              ? [{ type: "text", text: { content: caption, link: null }, annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" }, plain_text: caption, href: null }]
              : [];
            blocks.push({
              object: "block",
              id: "",
              type: blockType,
              has_children: false,
              [blockType]: { url: parsedLink.url, caption: captionRuns },
            } as unknown as Block);
          }
          i = sidecar.nextIdx;
          continue;
        }
      }
    }

    // Headings. An empty body (`#` alone) is a heading with no text, which is
    // what the read path emits for an empty Notion heading; requiring a body
    // used to bring it back as a paragraph reading "#".
    const atx = /^(#{1,6})(?:\s+(.*))?$/.exec(trimmed);
    if (atx) {
      const hashes = atx[1]!.length;
      if (hashes > 4 && !ctx.warnedHeadingDowngrade) {
        process.stderr.write(
          "warning: Notion only supports H1-H4; H5/H6 headings will be written as H4.\n",
        );
        ctx.warnedHeadingDowngrade = true;
      }
      blocks.push(makeHeadingBlock(Math.min(hashes, 4) as HeadingLevel, atx[2] ?? ""));
      i++;
      continue;
    }

    // Lists: bulleted, numbered, to-do — all indentation levels
    if (isListLine(line)) {
      const { blocks: listBlocks, nextIdx } = parseListSection(lines, i, ctx, depth);
      blocks.push(...listBlocks);
      // Defense in depth: if parseListSection made no progress, force-advance
      // to avoid an infinite loop on a line that isListLine recognizes but
      // classifyListLine rejects. The main parser must always consume at
      // least one line per iteration or hang.
      i = nextIdx > i ? nextIdx : i + 1;
      continue;
    }

    // Quote (plain, no alert prefix — alerts handled below)
    if (trimmed.startsWith(">") && !ALERT_RE.test(trimmed)) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const ql = lines[i]!.trim();
        if (!/^>/.test(ql) || ALERT_RE.test(ql)) break; // stop at non-quote or alert
        // Strip one or more levels of > prefix; flatten nested > > to single level
        const raw = ql.replace(/^>(\s?>)*\s?/, "");
        quoteLines.push(raw);
        i++;
      }
      // Recurse into the quote body so block-level constructs (lists, nested
      // code, headings) become structured children of the quote instead of
      // being collapsed into a flat rich_text run.
      //
      // Plain prose: when every inner block is a paragraph we keep the
      // legacy behavior of joining them into a single rich_text run with
      // double-newline separators — that matches how the read path renders
      // multi-paragraph blockquotes and round-trips cleanly.
      //
      // Mixed content (lists, code, etc.): emit non-paragraph blocks as
      // children. Any leading paragraph still becomes the quote's
      // rich_text body so the visual ordering is preserved.
      const innerMd = quoteLines.join("\n");
      const innerBlocks = innerMd.length > 0
        ? markdownToBlocksInternal(innerMd, ctx, childDepth(depth))
        : [];
      const allParagraphs = innerBlocks.length > 0
        && innerBlocks.every((b) => b.type === "paragraph");
      let quoteRichText: RichText[] = [];
      let quoteChildren: Block[] = [];
      if (allParagraphs) {
        // Concatenate each paragraph's rich_text runs directly, separating
        // paragraphs with a literal "\n\n" text run. Building a flat runs
        // array preserves inline annotations (bold, italic, links) that
        // would be stripped if we re-serialized to plain text and re-parsed.
        const sep: RichText = {
          type: "text",
          text: { content: "\n\n", link: null },
          annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" },
          plain_text: "\n\n",
          href: null,
        } as unknown as RichText;
        for (let bi = 0; bi < innerBlocks.length; bi++) {
          if (bi > 0) quoteRichText.push(sep);
          const runs = (innerBlocks[bi] as { paragraph: { rich_text: RichText[] } }).paragraph.rich_text;
          quoteRichText.push(...runs);
        }
      } else if (innerBlocks.length > 0 && innerBlocks[0]!.type === "paragraph") {
        quoteRichText = (innerBlocks[0]!.paragraph as { rich_text: RichText[] }).rich_text;
        quoteChildren = innerBlocks.slice(1);
      } else {
        quoteChildren = innerBlocks;
      }
      const quoteData: any = { rich_text: quoteRichText, color: "default" };
      const quotePromoted = nestOrPromote(quoteData, quoteChildren, depth, ctx);
      blocks.push({
        object: "block",
        id: "",
        type: "quote",
        has_children: quoteData.children !== undefined,
        quote: quoteData,
      } as unknown as Block);
      blocks.push(...quotePromoted);
      continue;
    }

    // GFM alert (callout)
    if (ALERT_RE.test(trimmed)) {
      const alertMatch = ALERT_RE.exec(trimmed);
      const alertType = (alertMatch?.[1] ?? "NOTE").toUpperCase();
      const firstLine = alertMatch?.[2] ?? "";
      i++;
      // Collect continuation lines (> text or bare >), stripping the > prefix
      const continuationLines: string[] = [];
      if (firstLine) continuationLines.push(firstLine);
      let overrideIcon: string | undefined;
      let overrideColor: string | undefined;
      while (i < lines.length) {
        const next = lines[i]!.trim();
        // The read path writes these sidecars *inside* the blockquote (`> <!-- … -->`)
        // so an HTML comment line cannot end the quote early in CommonMark
        // renderers. The bare form is still accepted — files written by an
        // earlier version have it, and must keep round-tripping.
        const sidecarLine = next.replace(/^>\s?/, "");
        const iconComment = /^<!--\s*icon:\s*(.+?)\s*-->$/.exec(sidecarLine);
        const colorComment = /^<!--\s*color:\s*(.+?)\s*-->$/.exec(sidecarLine);
        if (iconComment) { overrideIcon = iconComment[1]!; i++; continue; }
        if (colorComment) { overrideColor = colorComment[1]!; i++; continue; }
        // Any other comment here is not ours — a hand-edited sidecar, a stray
        // HTML comment. Skipping keeps the callout together; falling through to
        // the break below ended it and left its body as a separate quote. Our
        // own markers are excluded so they keep reaching the handlers that
        // warn about them rather than vanishing.
        if (/^<!--.*-->$/.test(sidecarLine) && !/^<!--\s*notion-/.test(sidecarLine)) { i++; continue; }
        if (/^>\s/.test(next)) {
          continuationLines.push(next.slice(2));
          i++;
          continue;
        }
        if (/^>[^\s]/.test(next)) {
          // No space after > — still a valid continuation line
          continuationLines.push(next.slice(1));
          i++;
          continue;
        }
        if (next === ">") {
          // Bare > is a blank continuation line (paragraph break within callout)
          continuationLines.push("");
          i++;
          continue;
        }
        break;
      }
      // Parse continuation as markdown to detect child block structure
      const innerMd = continuationLines.join("\n").trim();
      const childBlocks = innerMd.length > 0
        ? markdownToBlocksInternal(innerMd, ctx, childDepth(depth))
        : [];
      // First child paragraph becomes the callout's rich_text; rest become children
      let calloutRichText: RichText[] = [];
      let calloutChildren: Block[] = [];
      if (childBlocks.length > 0 && childBlocks[0]!.type === "paragraph") {
        calloutRichText = (childBlocks[0]!.paragraph as { rich_text: RichText[] }).rich_text;
        calloutChildren = childBlocks.slice(1);
      } else if (childBlocks.length > 0) {
        // No leading paragraph — put everything in children, use empty rich_text
        calloutChildren = childBlocks;
      } else {
        calloutRichText = markdownToRichText(innerMd);
      }
      const calloutData: any = {
        rich_text: calloutRichText,
        icon: calloutIcon(overrideIcon, alertType),
        color: calloutColor(overrideColor, alertType),
      };
      const calloutPromoted = nestOrPromote(calloutData, calloutChildren, depth, ctx);
      blocks.push({
        object: "block",
        id: "",
        type: "callout",
        has_children: calloutData.children !== undefined,
        callout: calloutData,
      } as unknown as Block);
      blocks.push(...calloutPromoted);
      continue;
    }

    // Sidecar marking the following <details> as a toggleable heading rather
    // than a plain toggle (emitted by the read path).
    const headingSidecar = /^<!--\s*notion-heading:\s*([1234])\s*-->$/.exec(trimmed);
    if (headingSidecar) {
      // Bind only to a <details> that directly follows. A marker left behind by
      // hand-editing must not retype an unrelated toggle further down.
      const next = nextContentIdx(lines, i + 1);
      if (next !== -1 && DETAILS_OPEN_RE.test(lines[next]!.trim())) {
        pendingHeading = Number(headingSidecar[1]) as HeadingLevel;
        i = next;
      } else {
        i++;
      }
      continue;
    }

    // HTML toggle: <details><summary>...</summary>...</details>
    if (DETAILS_OPEN_RE.test(trimmed)) {
      // Check if </details> is on the same line (inline form)
      const inlineCloseMatch = /^<details(?:\s[^>]*)?>(?:<summary>(.*?)<\/summary>)?(.*?)<\/details>/i.exec(trimmed);
      if (inlineCloseMatch) {
        const summary = inlineCloseMatch[1] ?? "";
        const bodyText = (inlineCloseMatch[2] ?? "").trim();
        const childBlocks = bodyText.length > 0
          ? markdownToBlocksInternal(bodyText, ctx, childDepth(depth))
          : [];
        i++;
        const toggleData: any = { rich_text: markdownToRichText(unescapeSummary(summary)), color: "default" };
        const togglePromoted = nestOrPromote(toggleData, childBlocks, depth, ctx);
        blocks.push(makeDisclosureBlock(pendingHeading, toggleData));
        pendingHeading = null;
        blocks.push(...togglePromoted);
        continue;
      }

      // Multi-line form: scan for summary (may be on this line or next)
      let summary = "";
      const sameLine = /<summary>(.*?)<\/summary>/i.exec(trimmed);
      if (sameLine) {
        summary = sameLine[1] ?? "";
      }
      i++;
      // If summary not found on first line, check subsequent lines
      if (!summary && i < lines.length) {
        const nextSummary = /<summary>(.*?)<\/summary>/i.exec(lines[i]!);
        if (nextSummary) {
          summary = nextSummary[1] ?? "";
          i++;
        }
      }
      const end = detailsEnd(lines, i);
      const bodyLines = lines.slice(i, end);
      i = end + 1; // consume </details>

      const bodyMd = bodyLines.join("\n").trim();
      const childBlocks = bodyMd.length > 0
        ? markdownToBlocksInternal(bodyMd, ctx, childDepth(depth))
        : [];

      const toggleData: any = {
        rich_text: markdownToRichText(unescapeSummary(summary)),
        color: "default",
      };
      const togglePromoted = nestOrPromote(toggleData, childBlocks, depth, ctx);

      blocks.push(makeDisclosureBlock(pendingHeading, toggleData));
      pendingHeading = null;
      blocks.push(...togglePromoted);
      continue;
    }

    // Equation block — single-line $$expr$$ or multi-line $$ ... $$
    if (/^\$\$/.test(trimmed)) {
      if (/^\$\$.+\$\$$/.test(trimmed)) {
        // Single-line: $$expr$$
        const expr = trimmed.slice(2, -2);
        blocks.push({
          object: "block",
          id: "",
          type: "equation",
          has_children: false,
          equation: { expression: expr },
        } as unknown as Block);
        i++;
      } else {
        // Multi-line: opening $$ on its own line
        const eqLines: string[] = [];
        if (trimmed.length > 2) eqLines.push(trimmed.slice(2)); // text after opening $$
        i++;
        while (i < lines.length && !/^\$\$\s*$/.test(lines[i]!.trim())) {
          eqLines.push(lines[i]!);
          i++;
        }
        i++; // consume closing $$
        const expression = eqLines
          .map((l) => (/^\\\$\$\s*$/.test(l) ? l.slice(1) : l))
          .join("\n");
        blocks.push({
          object: "block",
          id: "",
          type: "equation",
          has_children: false,
          equation: { expression },
        } as unknown as Block);
      }
      continue;
    }

    // Round-trip sidecar comment with no preceding media line. These are
    // emitted by the read path for block types we can't reconstruct from
    // markdown — structural blocks (synced_block, column_list, etc.)
    // and Notion-hosted media (uploaded files/images/videos/pdfs whose URLs
    // are short-lived signed links Notion's own API can't re-ingest).
    // Creating a stub block here would fail Notion's API or silently store
    // an empty block, so we drop it and warn.
    const passMatch = PASS_THROUGH_RE.exec(trimmed);
    if (passMatch && STRUCTURAL_SIDECAR_TYPES.has(passMatch[1]!)) {
      const type = passMatch[1]!;
      blocks.push({ object: "block", id: "", type, has_children: false, [type]: {} } as unknown as Block);
      i++;
      continue;
    }
    if (passMatch) {
      if (warnHandler) {
        const droppedType = passMatch[1]!;
        const reason = MEDIA_TYPES.has(droppedType)
          ? `Notion-hosted media (uploaded files/images) cannot round-trip through markdown — the signed S3 URL is ephemeral. Re-upload with 'notionctl file upload' or use 'page append' for additive edits.`
          : droppedType === "column_list"
            ? `Markdown has no columns. Their content is written one column after the other.`
            : `it cannot be created from Markdown. On a page that already contains it, page update and page sync leave it in place.`;
        warnHandler(`notionctl: dropped '${droppedType}' block on write — ${reason}`);
      }
      i++;
      continue;
    }

    // Sidecar comment for tables without a column header (emitted by read path).
    // Consume it and let the following table inherit has_column_header=false.
    if (/^<!--\s*notion-table:\s*has_column_header=false\s*-->$/.test(trimmed)) {
      const next = nextContentIdx(lines, i + 1);
      // Require a real table — a row line followed by a separator row — so a
      // paragraph that merely looks like a row cannot absorb the marker and
      // leave it to strip the header off the next table further down.
      const isTable = next !== -1
        && isTableStart(lines, next);
      if (isTable) {
        tableNoHeader = true;
        i = next;
      } else {
        i++;
      }
      continue;
    }

    // GFM table — separator row may have alignment colons: | :--- | ---: | :---: |
    if (isTableStart(lines, i)) {
      const noHeader = tableNoHeader;
      tableNoHeader = false;
      const headerCells = parseTableRow(trimmed);
      i += 2;  // skip header + separator
      const rowBlocks: Block[] = [];
      // When has_column_header=false, the header row is a synthetic empty
      // row emitted by the read path — skip it from the block list.
      if (!noHeader) {
        rowBlocks.push({
          object: "block",
          id: "",
          type: "table_row",
          has_children: false,
          table_row: { cells: headerCells.map((c) => markdownToRichText(c)) },
        } as unknown as Block);
      }
      while (i < lines.length && isTableRow(lines[i]!)) {
        let rowCells = parseTableRow(lines[i]!.trim());
        // Normalize cell count to match header width (Notion API requires uniform width)
        if (rowCells.length > headerCells.length) rowCells = rowCells.slice(0, headerCells.length);
        while (rowCells.length < headerCells.length) rowCells.push("");
        rowBlocks.push({
          object: "block",
          id: "",
          type: "table_row",
          has_children: false,
          table_row: { cells: rowCells.map((c) => markdownToRichText(c)) },
        } as unknown as Block);
        i++;
      }
      blocks.push({
        object: "block",
        id: "",
        type: "table",
        has_children: true,
        table: {
          table_width: headerCells.length,
          has_column_header: !noHeader,
          has_row_header: false,
          children: rowBlocks,
        },
      } as unknown as Block);
      continue;
    }

    // Default: paragraph (may span multiple lines until blank line)
    const paraLines: string[] = [line];
    i++;
    while (i < lines.length && lines[i]!.trim().length > 0 && !interruptsProse(lines[i]!) && !isTableStart(lines, i)) {
      paraLines.push(lines[i]!);
      i++;
    }
    // Setext heading: prose underlined by `===` (H1) or `---` (H2) on the very
    // next line. A blank line in between means the underline is a divider
    // instead, which is what the read path emits, so round-trips are unaffected.
    const level = i < lines.length ? setextLevel(lines[i]!) : null;
    if (level !== null) {
      blocks.push(makeHeadingBlock(level, unescapeBlockStarts(paraLines.join("\n"))));
      i++;
      continue;
    }
    blocks.push(...makeParagraphBlocks(paraLines.join("\n")));
  }

  // Strip empty id fields — Notion API rejects id:"" on new blocks.
  // Must recurse into type-specific children (e.g. table.children).
  stripEmptyIds(blocks);
  return blocks;
}

/**
 * Parse a standalone image line `![alt](url)` where the URL may contain
 * balanced parentheses (Wikipedia-style links) and optional title text.
 * Returns null if the line does not match the full `![...](...)` shape end-to-end.
 */
function parseImageLine(line: string): { alt: string; url: string } | null {
  if (!line.startsWith("![")) return null;
  let i = 2;
  let bracketDepth = 1;
  while (i < line.length) {
    if (line[i] === "\\") { i += 2; continue; }
    if (line[i] === "[") bracketDepth++;
    else if (line[i] === "]") {
      bracketDepth--;
      if (bracketDepth === 0) break;
    }
    i++;
  }
  if (bracketDepth !== 0) return null;
  const alt = line.slice(2, i);
  if (line[i + 1] !== "(") return null;
  let j = i + 2;
  const urlStart = j;
  let parenDepth = 1;
  while (j < line.length) {
    if (line[j] === "\\") { j += 2; continue; }
    if (line[j] === "(") parenDepth++;
    else if (line[j] === ")") {
      parenDepth--;
      if (parenDepth === 0) break;
    }
    j++;
  }
  if (parenDepth !== 0) return null;
  if (j !== line.length - 1) return null;
  const inner = line.slice(urlStart, j);
  // Strip optional title: "<url> \"title\"" or "<url> 'title'"
  const titleMatch = /^(\S+)\s+(["']).*\2$/.exec(inner);
  const url = titleMatch ? titleMatch[1]! : inner.trim();
  return { alt, url };
}

/**
 * Level of the setext heading a line underlines, or null when it is ordinary
 * text. `=` is H1, `-` is H2; a run of three or more `-` doubles as a divider
 * and only reads as an underline when prose sits directly above it.
 */
function setextLevel(line: string): 1 | 2 | null {
  const t = line.trim();
  if (/^=+$/.test(t)) return 1;
  if (/^-+$/.test(t)) return 2;
  return null;
}

type HeadingLevel = 1 | 2 | 3 | 4;

/** The five GitHub alert types. Any other `[!word]` is an ordinary quote. */
const ALERT_RE = /^>\s*\[!(NOTE|TIP|WARNING|IMPORTANT|CAUTION)\]\s*(.*)$/i;
const DETAILS_OPEN_RE = /^<details(?:\s[^>]*)?>/i;

/** `---`, or `- - -` with a space between every two. (`- ---` is a list item.) */
function isDivider(trimmed: string): boolean {
  return /^[-*_]{3,}\s*$/.test(trimmed) || /^([-*_])(?:\s+\1){2,}$/.test(trimmed);
}

/** `|---|:-:|` or `--- | ---`; one dash per column is enough, as in GFM. */
function isTableSeparator(line: string): boolean {
  const t = line.trim();
  return t.includes("|") && /^\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?$/.test(t);
}

/** A table row. The outer pipes are optional; an escaped pipe is just text. */
function isTableRow(line: string): boolean {
  const t = line.trim();
  return /^\|.*\|$/.test(t) || (/(?:^|[^\\])\|/.test(t) && !isBlockStart(line) && !isListLine(line));
}

/** A row directly above a separator with the same number of columns. */
function isTableStart(lines: string[], i: number): boolean {
  const separator = lines[i + 1];
  if (separator === undefined || !isTableSeparator(separator) || !isTableRow(lines[i]!)) return false;
  return parseTableRow(lines[i]!).length === parseTableRow(separator).length
    // What earlier versions accepted; keep reading tables they wrote.
    || (/^\|.*\|$/.test(lines[i]!.trim()) && /^\|\s*:?---/.test(separator.trim()));
}

/**
 * Index of the `</details>` closing a toggle whose body starts at `from`, or
 * the end of the text. Tags inside a fenced code block are content — counting
 * them let a documented `<details>` example absorb the blocks after the toggle.
 */
function detailsEnd(lines: string[], from: number): number {
  let depth = 0;
  let fence: RegExp | null = null;
  for (let i = from; i < lines.length; i++) {
    const t = lines[i]!.trim();
    if (fence) {
      if (fence.test(t)) fence = null;
      continue;
    }
    const open = /^(`{3,}|~{3,})/.exec(t);
    if (open) {
      fence = new RegExp(`^${open[1]![0]}{${open[1]!.length},}\\s*$`);
      continue;
    }
    // One written on a single line opens and closes itself.
    if (DETAILS_OPEN_RE.test(t) && !/<\/details>\s*$/i.test(t)) depth++;
    if (/^<\/details>\s*$/i.test(t)) {
      if (depth === 0) return i;
      depth--;
    }
  }
  return lines.length;
}

/**
 * True when a line would be parsed as the start of a block rather than prose.
 * Exported so the read path can shield paragraph text that happens to look like
 * a marker — the two sides must agree on this set or round-trips silently
 * change block types.
 */
export function isBlockStart(line: string): boolean {
  const t = line.trim();
  return (
    /^#{1,6}(\s|$)/.test(t) ||
    /^[-*+]\s/.test(t) ||
    /^\d+[.)]\s/.test(t) ||
    /^>/.test(t) ||
    /^```/.test(t) ||
    isDivider(t) ||
    isTableSeparator(t) ||
    setextLevel(t) !== null ||
    /^\|.*\|$/.test(t) ||
    /^\$\$/.test(t) ||
    /^!\[/.test(t) ||
    DETAILS_OPEN_RE.test(t) ||
    // The closing tag too: only the opener was shielded, so a paragraph inside
    // a toggle whose text began `</details>` closed the element early and the
    // toggle lost its body.
    /^<\/details>/i.test(t) ||
    /^<!--\s*notion-(?:block|heading|table):/.test(t)
  );
}

/**
 * Undo the line-start shielding the read path applies (see `escapeBlockStarts`
 * in read.ts). Only a backslash that actually shields a marker is removed, so
 * text legitimately beginning with a backslash survives — `\\# foo` keeps its
 * backslash because `\# foo` is not itself a block start.
 */
function unescapeBlockStarts(text: string): string {
  return text
    .split("\n")
    .map((l) => (l.startsWith("\\") && isBlockStart(l.slice(1)) ? l.slice(1) : l))
    .join("\n");
}

/** Usually one paragraph; more when the text has more runs than one may hold. */
function makeParagraphBlocks(text: string): Block[] {
  const runs = parseInline(unescapeBlockStarts(text));
  const out: Block[] = [];
  for (let i = 0; i === 0 || i < runs.length; i += MAX_RUNS) {
    out.push({
      object: "block",
      id: "",
      type: "paragraph",
      has_children: false,
      paragraph: { rich_text: runs.slice(i, i + MAX_RUNS), color: "default" },
    } as Block);
  }
  return out;
}

/**
 * Whether a line ends the paragraph above it. A wrapped sentence can happen to
 * break before `2019) …`; as in GFM only `1)` starts a list there.
 */
function interruptsProse(line: string): boolean {
  return isBlockStart(line) && !/^(?!1\))\d+\)\s/.test(line.trim());
}

function makeHeadingBlock(level: HeadingLevel, text: string): Block {
  const key = `heading_${level}` as const;
  return {
    object: "block",
    id: "",
    type: key,
    has_children: false,
    [key]: { rich_text: markdownToRichText(text), color: "default", is_toggleable: false },
  } as Block;
}

/** Undo read.ts's `escapeSummary` so a title may contain HTML close tags. */
function unescapeSummary(text: string): string {
  return text
    .replace(/&lt;(\/(?:summary|details)>)/gi, "<$1")
    .replace(/&amp;(?=(?:amp;)*lt;\/(?:summary|details)>)/gi, "&");
}

/**
 * A `<details>` block becomes a toggleable heading when the read path marked it
 * with a level sidecar, and a plain toggle otherwise. Both carry their body the
 * same way, so only the wrapper differs.
 */
function makeDisclosureBlock(level: HeadingLevel | null, data: { children?: Block[] }): Block {
  const key = level === null ? "toggle" : `heading_${level}` as const;
  return {
    object: "block",
    id: "",
    type: key,
    has_children: data.children !== undefined,
    [key]: level === null ? data : { ...data, is_toggleable: true },
  } as unknown as Block;
}

interface ParsedListLine {
  type: "bulleted" | "numbered" | "todo";
  text: string;
  checked: boolean;
  indent: number;
  /** Column the item's body starts at — where its continuation dedents to. */
  body: number;
}

interface ListItem extends ParsedListLine {
  children: ListItem[];
  trailingMd: string;
  /** True when the continuation appeared above the item's nested children. */
  trailingFirst: boolean;
}

function isListLine(line: string): boolean {
  return (/^\s*[-*+]\s+/.test(line) && !isDivider(line.trim())) || /^\s*\d+[.)]\s+/.test(line);
}

function indentOf(line: string): number {
  return line.length - line.trimStart().length;
}

function dedent(line: string, width: number): string {
  return line.slice(Math.min(width, indentOf(line)));
}

/**
 * Consumes a run of list lines plus any content indented under them.
 *
 * Content that is not itself a list line belongs to the innermost open item
 * whose body column it clears — that is what lets `- a` keep a trailing
 * paragraph even when a deeper `  - b` was parsed in between. The ownership
 * threshold is deliberately looser than the exact marker width (2 spaces reads
 * as continuation of a `1. ` item too) while the dedent uses the real width, so
 * no leading space leaks into the text.
 *
 * Known limit: an item with continuation content both above and below its
 * nested children emits all of it on whichever side the first chunk appeared.
 */
function parseListSection(lines: string[], startIdx: number, ctx: ParseContext, depth: number): { blocks: Block[]; nextIdx: number } {
  const rawItems: ParsedListLine[] = [];
  const contLines = new Map<number, string[]>();
  const contFirst = new Set<number>();
  // Items still open at the current indentation, innermost last. Bounded by
  // nesting depth, so ownership lookup stays cheap however long the list is.
  const open: number[] = [];
  let i = startIdx;

  /** Innermost open item that owns content starting at column `col`, or -1. */
  const ownerAt = (col: number): number => {
    for (let n = open.length - 1; n >= 0; n--) {
      const idx = open[n]!;
      if (col >= rawItems[idx]!.indent + 2) return idx;
    }
    return -1;
  };

  /** Buffer for `owner`, noting whether it opened before any nested child. */
  const bufferFor = (owner: number): string[] => {
    let buf = contLines.get(owner);
    if (!buf) {
      buf = [];
      contLines.set(owner, buf);
      if (owner === rawItems.length - 1) contFirst.add(owner);
    }
    return buf;
  };

  while (i < lines.length) {
    const cur = lines[i]!;

    if (isListLine(cur)) {
      const parsed = classifyListLine(cur);
      if (parsed === null) break;
      rawItems.push(parsed);
      while (open.length > 0 && rawItems[open[open.length - 1]!]!.indent >= parsed.indent) open.pop();
      open.push(rawItems.length - 1);
      i++;
      // Prose on the very next lines is a soft wrap of this item's own text,
      // the way every markdown renderer treats it — not a child block.
      const wrapped: string[] = [];
      while (i < lines.length) {
        const next = lines[i]!;
        if (next.trim().length === 0 || indentOf(next) < parsed.indent + 2) break;
        if ((isListLine(next) || isBlockStart(next)) && interruptsProse(next)) break;
        wrapped.push(next.trim());
        i++;
      }
      if (wrapped.length > 0) parsed.text = [parsed.text, ...wrapped].join(" ").trim();
      continue;
    }

    if (cur.trim().length === 0) {
      let scan = i;
      while (scan < lines.length && lines[scan]!.trim().length === 0) scan++;
      if (scan >= lines.length) break;
      if (isListLine(lines[scan]!)) { i = scan; continue; }
      if (ownerAt(indentOf(lines[scan]!)) < 0) break;
      // Blank lines only matter once the owner has content to separate, and
      // any run of them is a single block separator when re-parsed.
      const buf = contLines.get(ownerAt(indentOf(lines[scan]!)));
      if (buf && buf.length > 0) buf.push("");
      i = scan;
      continue;
    }

    const owner = ownerAt(indentOf(cur));
    if (owner < 0) break;
    const buf = bufferFor(owner);
    // A fence or a toggle dedents to its own column, body included, so the
    // re-parse still recognises the closing marker and code keeps its
    // indentation; everything else dedents to the item's body column.
    const fence = /^(`{3,}|~{3,})/.exec(cur.trim());
    const toggle = DETAILS_OPEN_RE.test(cur.trim()) && !/<\/details>\s*$/i.test(cur.trim())
      && detailsEnd(lines, i + 1) < lines.length;
    const width = fence || toggle ? indentOf(cur) : rawItems[owner]!.body;
    buf.push(dedent(cur, width));
    i++;
    if (fence) {
      // Only a backtick or a tilde can reach the pattern, both regex-inert.
      const closeFence = new RegExp(`^${fence[1]![0]}{${fence[1]!.length},}\\s*$`);
      while (i < lines.length) {
        const line = lines[i]!;
        buf.push(dedent(line, width));
        i++;
        if (closeFence.test(line.trim())) break;
      }
    } else if (toggle) {
      // Taken whole: a list in its body would otherwise be read as further
      // items of the list around it.
      const end = Math.min(detailsEnd(lines, i) + 1, lines.length);
      while (i < end) buf.push(dedent(lines[i++]!, width));
    }
  }

  const tree = buildListTree(rawItems, contLines, contFirst, depth, ctx);
  return { blocks: tree.flatMap((it) => listItemToBlocks(it, depth, ctx)), nextIdx: i };
}

function classifyListLine(line: string): ParsedListLine | null {
  const indent = indentOf(line);
  const trimmed = line.trim();
  // Body column is measured off the raw line per branch, so it can never drift
  // from the marker the branch actually matched.
  const bodyAfter = (re: RegExp): number => re.exec(line)?.[0]!.length ?? indent + 2;
  // Allow empty to-do bodies (`- [ ]` with no trailing text). The previous
  // regex required at least one whitespace + content, which silently
  // demoted bare checkboxes to bulleted list items containing "[x]".
  const todoMatch = /^[-*+]\s+\[([ xX])\](?:\s+(.*))?$/.exec(trimmed);
  if (todoMatch) {
    return {
      indent,
      body: bodyAfter(/^\s*[-*+]\s+\[[ xX]\]\s*/),
      type: "todo",
      text: todoMatch[2] ?? "",
      checked: todoMatch[1]!.toLowerCase() === "x",
    };
  }
  // Empty-body bullet (`- `, `*\t`, `+  `) — isListLine() on the untrimmed
  // line already confirmed it looks like a bullet, so accept it as an empty
  // item instead of returning null. Returning null used to leave the main
  // loop stuck at the same index because isListLine kept matching, producing
  // an infinite loop on innocuous input like "- \n- real".
  const bulletMatch = /^[-*+](?:\s+(.*))?$/.exec(trimmed);
  if (bulletMatch) {
    return { indent, body: bodyAfter(/^\s*[-*+]\s*/), type: "bulleted", text: bulletMatch[1] ?? "", checked: false };
  }
  // Same guard for numbered lists: `1.` with no body needs to be accepted as
  // an empty item rather than dropped to null.
  const numMatch = /^\d+[.)](?:\s+(.*))?$/.exec(trimmed);
  if (numMatch) {
    return { indent, body: bodyAfter(/^\s*\d+[.)]\s*/), type: "numbered", text: numMatch[1] ?? "", checked: false };
  }
  return null;
}

/**
 * Notion's nesting limit is applied here rather than during block
 * construction, so the tree can never be deeper than the limit and a
 * pathologically indented file cannot exhaust the call stack.
 */
function buildListTree(
  flat: ParsedListLine[],
  contLines: Map<number, string[]>,
  contFirst: Set<number>,
  baseDepth: number,
  ctx: ParseContext,
): ListItem[] {
  const roots: ListItem[] = [];
  const stack: ListItem[] = [];
  const maxAncestors = Math.max(0, MAX_BLOCK_DEPTH - baseDepth);
  for (let idx = 0; idx < flat.length; idx++) {
    const item: ListItem = {
      ...flat[idx]!,
      children: [],
      trailingMd: (contLines.get(idx) ?? []).join("\n"),
      trailingFirst: contFirst.has(idx),
    };
    while (stack.length > 0 && stack[stack.length - 1]!.indent >= item.indent) {
      stack.pop();
    }
    if (stack.length > maxAncestors) ctx.promoted = true;
    const parent = stack[Math.min(stack.length, maxAncestors) - 1];
    if (parent) parent.children.push(item);
    else roots.push(item);
    stack.push(item);
  }
  return roots;
}

/**
 * Set by the CLI entry so write.ts can warn about flattened nesting without
 * importing process.stderr directly. Tests leave it unset so test
 * output stays clean.
 */
type WarnHandler = ((msg: string) => void) | null;
let warnHandler: WarnHandler = null;
/** Returns the handler it replaces. */
export function setMarkdownWarnHandler(fn: WarnHandler): WarnHandler {
  const previous = warnHandler;
  warnHandler = fn;
  return previous;
}

const LIST_TYPE_TO_BLOCK_TYPE = {
  todo: "to_do",
  bulleted: "bulleted_list_item",
  numbered: "numbered_list_item",
} as const;

/**
 * Returns the item's block plus any content that had to be promoted to a
 * sibling because the item already sits at Notion's deepest nesting level.
 */
function listItemToBlocks(item: ListItem, depth: number, ctx: ParseContext): Block[] {
  const trailing = item.trailingMd.length > 0
    ? markdownToBlocksInternal(item.trailingMd, ctx, childDepth(depth))
    : [];
  const nested = item.children.flatMap((c) => listItemToBlocks(c, depth + 1, ctx));
  const kids = item.trailingFirst ? [...trailing, ...nested] : [...nested, ...trailing];
  const body: any = { rich_text: markdownToRichText(item.text), color: "default" };
  if (item.type === "todo") body.checked = item.checked;
  const promoted = nestOrPromote(body, kids, depth, ctx);
  const key = LIST_TYPE_TO_BLOCK_TYPE[item.type];
  return [
    {
      object: "block",
      type: key,
      has_children: body.children !== undefined,
      [key]: body,
    } as unknown as Block,
    ...promoted,
  ];
}

const VALID_LANGUAGES = new Set([
  "abap", "abc", "agda", "arduino", "ascii art", "assembly", "bash", "basic",
  "bnf", "c", "c#", "c++", "clojure", "coffeescript", "coq", "css", "dart",
  "dhall", "diff", "docker", "ebnf", "elixir", "elm", "erlang", "f#", "flow",
  "fortran", "gherkin", "glsl", "go", "graphql", "groovy", "haskell", "hcl",
  "html", "idris", "java", "javascript", "json", "julia", "kotlin", "latex",
  "less", "lisp", "livescript", "llvm ir", "lua", "makefile", "markdown",
  "markup", "matlab", "mathematica", "mermaid", "nix", "notion formula",
  "objective-c", "ocaml", "pascal", "perl", "php", "plain text", "powershell",
  "prolog", "protobuf", "purescript", "python", "r", "racket", "reason",
  "ruby", "rust", "sass", "scala", "scheme", "scss", "shell", "smalltalk",
  "solidity", "sql", "swift", "toml", "typescript", "vb.net", "verilog",
  "vhdl", "visual basic", "webassembly", "xml", "yaml", "java/c/c++/c#",
]);

const LANGUAGE_ALIASES: Record<string, string> = {
  sh: "shell",
  zsh: "shell",
  console: "shell",
  "shell-session": "shell",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  tsx: "typescript",
  jsonc: "json",
  json5: "json",
  golang: "go",
  csharp: "c#",
  patch: "diff",
  make: "makefile",
  ps1: "powershell",
  vue: "html",
  svelte: "html",
  gql: "graphql",
  postgresql: "sql",
  mysql: "sql",
  fish: "shell",
  yml: "yaml",
  ts: "typescript",
  js: "javascript",
  py: "python",
  rb: "ruby",
  rs: "rust",
  cs: "c#",
  cpp: "c++",
  objc: "objective-c",
  kt: "kotlin",
  hs: "haskell",
  ex: "elixir",
  erl: "erlang",
  fs: "f#",
  vb: "visual basic",
  asm: "assembly",
  tf: "hcl",
  dockerfile: "docker",
  proto: "protobuf",
  tex: "latex",
  md: "markdown",
};

function makeCodeBlock(content: string, language: string): Block {
  // The whole info string first (`visual basic`), then its first word: what
  // follows is for other tools, as in ```js title="app.js" or ```python {3}.
  const info = language.toLowerCase();
  const lang = [info, info.split(/[\s{,:]/)[0]!]
    .map((name) => LANGUAGE_ALIASES[name] ?? name)
    .find((name) => VALID_LANGUAGES.has(name)) ?? "plain text";
  const richText: RichText[] = [
    {
      type: "text",
      text: { content, link: null },
      annotations: { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" },
      plain_text: content,
      href: null,
    },
  ];
  return {
    object: "block",
    id: "",
    type: "code",
    has_children: false,
    code: { rich_text: splitLongRuns(richText), caption: [], language: lang },
  } as Block;
}

function makeDividerBlock(): Block {
  return {
    object: "block",
    id: "",
    type: "divider",
    has_children: false,
    divider: {},
  } as Block;
}

function stripEmptyIds(blocks: unknown[]): void {
  for (const b of blocks as any[]) {
    if (b.id === "") delete b.id;
    // Recurse into type-specific children (e.g. table.children, list .children)
    const typeData = b[b.type];
    if (typeData?.children && Array.isArray(typeData.children)) {
      stripEmptyIds(typeData.children);
    }
    if (Array.isArray(b.children)) {
      stripEmptyIds(b.children);
    }
  }
}

function parseTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\||\|$/g, "");
  // Split on unescaped | only (not \| and not inside backticks)
  const cells: string[] = [];
  let current = "";
  let inCode = false;
  for (let i = 0; i < trimmed.length; i++) {
    // Escapes first: an escaped backtick is content, not a code delimiter.
    // Checking the backtick before this let `\`` open a span that swallowed
    // every remaining cell in the row.
    if (trimmed[i] === "\\" && i + 1 < trimmed.length) {
      // The pipe is ours to unescape; anything else belongs to the tokenizer.
      current += trimmed[i + 1] === "|" ? "|" : trimmed[i]! + trimmed[i + 1]!;
      i++;
      continue;
    }
    if (trimmed[i] === "`") {
      // A backtick with no partner is text, not a span over the other cells.
      if (inCode || trimmed.includes("`", i + 1)) inCode = !inCode;
      current += "`";
      continue;
    }
    if (inCode) {
      current += trimmed[i];
      continue;
    }
    if (trimmed[i] === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += trimmed[i];
    }
  }
  cells.push(current.trim());
  return cells;
}
