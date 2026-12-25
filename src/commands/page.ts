/**
 * Page commands: get, create, append, update, delete. The sync command
 * is in Task 29 to keep this file reviewable.
 *
 * page get outputs YAML front-matter (database page properties) plus
 * the body as Markdown. page create/append/update accept Markdown input
 * (from --from file or stdin) and convert to blocks.
 */

import { open, rename, realpath, rm, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { extractFrontmatter, frontmatterBody, malformedFrontmatterError, updateSyncKeys } from "../sync/frontmatter.js";
import { classifySyncState, computeContentHash, SyncState, RESERVED_FRONTMATTER_KEYS } from "../sync/sync.js";
import { notionRequest, appendBlocksChunked, splitForCreate } from "../http.js";
import { blocksToMarkdown, markdownToBlocks, splitLongText, MEDIA_TYPES } from "../markdown/index.js";
import type { Block, RichText } from "../markdown/index.js";
import { setMarkdownWarnHandler } from "../markdown/write.js";
import { writeKey } from "../properties/parse.js";
import { renderProperty } from "../properties/render.js";
import { completeProperties } from "../properties/complete.js";
import { stringifyYaml, type YamlObject } from "../utils/yaml.js";
import { resolvePageId, parseFlags, getBooleanFlag, fetchWith404Hint, readStdinBounded, readFileText, rejectExtraPositionals, resolveDatabase } from "./shared.js";
import { fetchBlockTree, isLiveReference, planRemoval, writableRichText, type RemovalPlan } from "../blocks.js";

import { NotionCliError, ErrorCode, stripControlChars } from "../errors.js";
import { renderJson, chooseFormat, isStdoutTty, type Format } from "../output.js";

/** The page fields the Markdown rendering reads. */
export interface PageObject {
  id: string;
  properties: Record<string, unknown>;
  parent: { type?: string; database_id?: string };
  last_edited_time?: string;
}

export async function pageGetCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page get <id>");
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);

  const page = await fetchWith404Hint(
    () => notionRequest<PageObject>("GET", `/pages/${id}`),
    `Page ${id}`,
  );
  await completeProperties(page);

  const childBlocks = await fetchBlockTree(id);

  const format = chooseFormat(flags.get("format") as Format | undefined, {
    isTty: isStdoutTty(),
    defaultFormat: "md",
  });
  if (format === "json") {
    return renderJson({ page, children: childBlocks });
  }
  if (format !== "md") {
    throw new NotionCliError(ErrorCode.USAGE, `page get does not support --format ${format}. Use md or json.`);
  }
  return renderPageMarkdown(page, childBlocks);
}

/**
 * A page as the Markdown file `page sync` works with. `db row get` prints the
 * same thing: without the hash and timestamp, syncing its output skipped drift
 * detection and overwrote whatever had been edited in Notion meanwhile.
 */
export function renderPageMarkdown(page: PageObject, childBlocks: Block[]): string {
  // API 2025-09-03+ returns parent.type = "data_source_id" for DB rows but
  // still includes the database_id field. Use field presence (not type string)
  // to detect database pages, matching the pattern in db.ts.
  const isDbRow = !!page.parent.database_id;

  const frontmatter: YamlObject = {
    notion_id: page.id,
  };
  if (isDbRow) {
    for (const [name, value] of Object.entries(page.properties)) {
      // Internal sync metadata keys are reserved — a DB column named
      // `notion_id` (or hash/synced_at) must not clobber them. Doing so
      // would let a workspace owner redirect the sync target to an
      // attacker-controlled page on the next `page sync`.
      if (RESERVED_FRONTMATTER_KEYS.has(name)) continue;
      const rendered = renderProperty(value);
      if (rendered !== null && rendered !== undefined) {
        frontmatter[name] = rendered;
      }
    }
  }

  // Prepend # Title for non-database pages
  let titleLine = "";
  if (!isDbRow) {
    const titleProp = page.properties.title as { title?: Array<{ plain_text?: string }> } | undefined;
    const title = titleProp?.title?.map((t) => t.plain_text ?? "").join("") ?? "";
    if (title) titleLine = `# ${title}\n\n`;
  }

  const body = blocksToMarkdown(childBlocks);
  // Include sync metadata so `page get > f.md && page sync f.md` detects the
  // file as UNCHANGED instead of re-pushing all blocks unnecessarily.
  // The output ends with "\n" so index.ts doesn't append another; the hash
  // must match what extractFrontmatter would return on read-back (body with
  // trailing newline).
  const fullBody = `${titleLine}${body}`;
  const bodyForHash = fullBody.endsWith("\n") ? fullBody : fullBody + "\n";
  frontmatter.notion_hash = computeContentHash(bodyForHash);
  // The remote's own timestamp, not ours — `page sync` compares this against
  // last_edited_time, and a local clock running slow made that comparison
  // report drift on a file nobody had touched. See remoteSyncedAt().
  frontmatter.notion_synced_at = page.last_edited_time ?? new Date().toISOString();
  const yaml = stringifyYaml(frontmatter);
  // Emit exactly the bytes that were hashed. Appending another "\n" here when
  // fullBody already ended in one made the written body differ from the hashed
  // body, so the next `page sync` recomputed a different hash and classified an
  // untouched file as CHANGED — which deletes and recreates every block,
  // destroying Notion-hosted media that markdown cannot reconstruct.
  return `---\n${yaml}\n---\n\n${bodyForHash}`;
}

/**
 * Detect whether the given id points at a database or a page. Notion
 * returns NOT_FOUND for missing ids and an API_ERROR like "is a page,
 * not a database" when the id belongs to a page — both are valid
 * fall-backs to page_id. Auth / network / 5xx errors propagate so
 * callers see the real failure instead of a mysterious wrong-parent
 * rejection later.
 */
async function detectParentKey(parentId: string): Promise<"page_id" | "database_id"> {
  try {
    await notionRequest("GET", `/databases/${parentId}`);
    return "database_id";
  } catch (err) {
    if (err instanceof NotionCliError) {
      if (err.code === ErrorCode.NOT_FOUND) return "page_id";
      if (err.code === ErrorCode.API_ERROR && /not a database|is a page/i.test(err.message)) {
        return "page_id";
      }
    }
    throw err;
  }
}

async function readInputMarkdown(flags: Map<string, string>): Promise<string> {
  const fromFile = flags.get("from");
  // Support --from - as explicit stdin alias
  if (fromFile !== undefined && fromFile !== "-") return readFileText(fromFile, "input markdown");
  if (fromFile === "-" || !process.stdin.isTTY) return readStdinBounded();
  return "";
}

/**
 * Strip YAML frontmatter from markdown so page get → page update/append
 * round-trips cleanly. `replacesContent` decides how a block that will not
 * parse is handled — see frontmatterBody.
 */
function stripFrontmatter(md: string, source: string, replacesContent = false): string {
  return frontmatterBody(md, source, replacesContent);
}

/** How to name the input in an error — the file if there was one, else stdin. */
function inputLabel(flags: Map<string, string>): string {
  const from = flags.get("from");
  return from && from !== "-" ? from : "the input read from stdin";
}

/**
 * Remove a leading `# <title>` line from a markdown body when it matches the
 * page's title. Only inspects the very first non-blank line — later H1s are
 * preserved, even if they happen to match. Keeps page-create output from
 * showing the title twice while staying out of the way of multi-section docs.
 */
export function stripLeadingTitleHeading(body: string, title: string): string {
  const lines = body.split("\n");
  let firstNonBlank = 0;
  while (firstNonBlank < lines.length && lines[firstNonBlank]!.trim() === "") firstNonBlank++;
  if (firstNonBlank >= lines.length) return body;
  const first = lines[firstNonBlank]!;
  const headingMatch = /^#\s+(.+?)\s*$/.exec(first);
  if (!headingMatch) return body;
  if (headingMatch[1] !== title) return body;
  const remaining = lines.slice(firstNonBlank + 1).join("\n");
  return remaining.replace(/^[\n\r]+/, "");
}

/**
 * Warn before a replace-style write deletes blocks that markdown cannot
 * reconstruct.
 *
 * Two distinct hazards, both reported from the flat top-level child list:
 *   - Notion-hosted media (uploaded files/images/videos/pdfs) render to
 *     markdown as a placeholder, so re-pushing that markdown loses the file.
 *   - Container blocks with children. Deleting a container deletes its whole
 *     subtree, and we do not inspect it — so hosted media nested inside a
 *     toggle/callout/column disappears too. Previously the absence of a
 *     warning in exactly that case read as "nothing to lose", which is worse
 *     than no warning at all. Counting `has_children` costs no extra API
 *     calls, unlike walking the tree.
 */
function warnAboutPreservedReferences(action: string, kept: Block[], retained: number): void {
  if (kept.length === 0) return;
  const names = kept
    .map((b) => (b as unknown as Record<string, { title?: string }>)[b.type]?.title)
    .filter((t): t is string => typeof t === "string" && t.length > 0);
  const detail = names.length > 0 ? ` (${stripControlChars(names.join(", "))})` : "";
  process.stderr.write(
    `notionctl: ${action} keeps ${kept.length} block(s)${detail} that markdown cannot recreate: ${[...new Set(kept.map((b) => b.type))].join(", ")}. `
    + `Deleting a sub-page's block would move the sub-page itself to the trash, so these are left in place${retained > 0 ? `, along with the ${retained} toggle(s), column(s) or other block(s) around them` : ""} — reorder or remove them in Notion.\n`,
  );
}

/**
 * Refuse a replace whose input parsed to no blocks at all.
 *
 * `page append` has always guarded this; the two commands that *replace*
 * content did not. A `--from` file that reduces to nothing — an empty file,
 * the wrong path, a document whose only line is the `# H1` that gets consumed
 * as the title — deleted every block on the page, reported `deletedBlocks: N,
 * appendedBlocks: 0`, and exited 0. Nothing in the output said the content was
 * gone, and there is no undo on the Notion side.
 *
 * Emptying a page on purpose is legitimate, so it stays available behind
 * --force rather than being blocked outright.
 */
function assertReplacementNotEmpty(
  action: string,
  existing: Block[],
  newBlocks: unknown[],
  flags: Map<string, string>,
): void {
  if (newBlocks.length > 0 || existing.length === 0) return;
  if (getBooleanFlag(flags, "force")) return;
  throw new NotionCliError(
    ErrorCode.USAGE,
    `${action} would delete all ${existing.length} block(s) on this page — the input parsed to no blocks at all.`,
    {
      suggestions: [
        "Check the input has the content you expect: an empty file, a wrong path, or a document whose only line is the title all parse to nothing.",
        "Re-run with --force if you really do mean to empty the page.",
      ],
    },
  );
}

function warnAboutDestructiveReplace(action: string, existing: Block[]): void {
  const hostedMedia = existing.filter((b) => {
    const t = b.type;
    if (!MEDIA_TYPES.has(t)) return false;
    const media = (b as any)[t];
    if (!media) return false;
    return media.type === "file" || media.type === "file_upload";
  });
  if (hostedMedia.length > 0) {
    process.stderr.write(
      `notionctl: ${action} will DELETE ${hostedMedia.length} Notion-hosted media block(s) (uploaded files/images/videos/pdfs). These cannot be recreated from markdown and will need to be re-uploaded manually. Use 'notionctl file upload' after the update, or use 'page append' for additive edits that preserve existing attachments.\n`,
    );
  }
  const styled = existing.filter((b) => {
    const data = (b as any)[b.type] as { color?: string; rich_text?: RichText[] } | undefined;
    // A callout's own colour is written to the file; every other block's is not.
    return (b.type !== "callout" && (data?.color ?? "default") !== "default")
      || (data?.rich_text ?? []).some((r) => r.annotations?.underline || (r.annotations?.color ?? "default") !== "default");
  });
  if (styled.length > 0) {
    process.stderr.write(
      `notionctl: ${action} will lose text colour, highlight or underline in ${styled.length} block(s) — Markdown has no form for them.\n`,
    );
  }
  const withChildren = existing.filter((b) => (b as any).has_children === true);
  if (withChildren.length > 0) {
    process.stderr.write(
      `notionctl: ${action} will DELETE ${withChildren.length} block(s) that have nested children (toggles, callouts, columns, list items). Their entire subtree goes with them — including any Notion-hosted media inside, which is not counted above and cannot be recreated from markdown.\n`,
    );
  }
}

/** The name of a page's title property and the text in it. */
function titleOf(properties: Record<string, unknown> | undefined): { key: string; runs: RichRun[] } | undefined {
  for (const [key, value] of Object.entries(properties ?? {})) {
    const prop = value as { type?: string; title?: RichRun[] };
    if (prop?.type === "title") return { key, runs: prop.title ?? [] };
  }
  return undefined;
}

/**
 * Title and body to write for a file that replaces a page. A file made from a
 * database row carries the row's name under its title column, so a leading H1
 * in it is content, not a new name.
 */
function replacementTitle(
  page: PageObject,
  frontmatter: Record<string, unknown>,
  body: string,
): { title: string; syncBody: string; explicit: boolean } {
  // A title column literally called `title` is what extractSyncTitle reads.
  if (carriesRowName(page, frontmatter) && titleOf(page.properties)!.key !== "title") {
    return { title: "", syncBody: body, explicit: false };
  }
  return extractSyncTitle(frontmatter, body);
}

function carriesRowName(page: PageObject, frontmatter: Record<string, unknown>): boolean {
  const key = page.parent?.database_id ? titleOf(page.properties)?.key : undefined;
  return key !== undefined && key in frontmatter;
}

/**
 * Replace a page's content. New blocks go in before the old ones come out, so
 * a failure never leaves the page empty; the error says which state it is in.
 */
async function replaceContent(
  action: string,
  pageId: string,
  { remove, kept, retained, remains }: RemovalPlan,
  newBlocks: Block[],
  finish: string,
): Promise<{ deleted: number; appended: number }> {
  warnAboutDestructiveReplace(action, remove);
  warnAboutPreservedReferences(action, kept, retained);
  const fresh = withoutRepeats(newBlocks, remains);
  let deleted = 0;
  let written = false;
  try {
    await appendBlocksChunked(pageId, fresh);
    written = true;
    for (const b of remove) {
      await notionRequest("DELETE", `/blocks/${b.id}`);
      deleted++;
    }
  } catch (err) {
    if (!(err instanceof NotionCliError)) throw err;
    const state = written
      ? `The new content is on the page, but ${remove.length - deleted} of ${remove.length} old block(s) are still there too.`
      : "The page's original content is untouched; part of the new content may have been added below it.";
    throw new NotionCliError(err.code, `${err.message} — ${action} stopped part-way. ${state}`, {
      suggestions: [finish, ...err.suggestions],
      cause: err,
    });
  }
  return { deleted, appended: fresh.length };
}

/**
 * Leave out new blocks that only repeat what stays on the page. A file from
 * `page get` shows the toggle around a sub-page like any other toggle, so every
 * get-edit-sync round added one more empty copy of it.
 */
function withoutRepeats(blocks: Block[], remains: Block[]): Block[] {
  // Silent: what this would warn about was already said for the file itself.
  const handler = setMarkdownWarnHandler(null);
  let present: string[];
  try {
    present = markdownToBlocks(blocksToMarkdown(remains)).map((b) => JSON.stringify(b));
  } finally {
    setMarkdownWarnHandler(handler);
  }
  return blocks.filter((block) => {
    const at = present.indexOf(JSON.stringify(block));
    if (at !== -1) present.splice(at, 1);
    return at === -1;
  });
}

export async function pageCreateCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  const parent = flags.get("parent");
  const title = flags.get("title");
  if (!parent || !title) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      "Usage: notionctl page create --parent <id> --title <text> [--from file.md]",
    );
  }
  rejectExtraPositionals(positional, 0);
  const parentId = resolvePageId(parent);

  const parentKey = await detectParentKey(parentId);

  let bodyMd = stripFrontmatter(await readInputMarkdown(flags), inputLabel(flags));
  bodyMd = stripLeadingTitleHeading(bodyMd, title);
  const blocks = bodyMd.length > 0 ? markdownToBlocks(bodyMd) : [];

  const { first: firstChunk, rest: overflow } = splitForCreate(blocks);

  // For both regular pages and DB rows, the title property id is always
  // `title`, so keying the PATCH by that id works even when the user
  // renamed their title column to something other than the default. For
  // non-DB pages we use the bare `title:` shorthand the API accepts at
  // the page level.
  const titleProp = parentKey === "database_id"
    ? { title: { title: [{ type: "text", text: { content: title, link: null } }] } }
    : { title: [{ type: "text", text: { content: title, link: null } }] };

  const payload = {
    parent: { [parentKey]: parentId },
    properties: titleProp,
    children: firstChunk,
  };

  if (getBooleanFlag(flags, "dry-run")) {
    return renderJson({ action: "page create", payload: { ...payload, children: blocks } });
  }

  const created = await fetchWith404Hint(
    () => notionRequest<{ id: string; url: string }>("POST", "/pages", payload),
    `Parent ${parentId}`,
  );
  if (overflow.length > 0) {
    try {
      await appendBlocksChunked(created.id, overflow);
    } catch (err) {
      // The page exists but is incomplete. Without the id in the error the
      // user has no way to find or clean up what was just created.
      const detail = err instanceof NotionCliError ? err.message : String(err);
      throw new NotionCliError(
        ErrorCode.API_ERROR,
        `Page was created but only the first ${firstChunk.length} blocks were written: ${detail}`,
        {
          suggestions: [
            `The partially-written page is ${created.url} (id ${created.id}).`,
            "Re-run with `page update` against that id to replace its content, or delete it and retry.",
          ],
        },
      );
    }
  }
  const out: Record<string, unknown> = { id: created.id, url: created.url };
  if (blocks.length === 0) out["warning"] = "no blocks parsed from input";
  return renderJson(out);
}

export async function pageAppendCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page append <id> [--from file.md]");
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);
  const bodyMd = stripFrontmatter(await readInputMarkdown(flags), inputLabel(flags));
  const blocks = markdownToBlocks(bodyMd);

  if (blocks.length === 0) {
    return renderJson({ action: "page append", blockId: id, blocks: [], warning: "no blocks parsed from input" });
  }

  if (getBooleanFlag(flags, "dry-run")) {
    return renderJson({ action: "page append", blockId: id, blocks });
  }

  const res = await fetchWith404Hint(() => appendBlocksChunked(id, blocks), `Page ${id}`);
  return renderJson(res);
}

export async function pageUpdateCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page update <id> [--title <text>] [--from file.md]");
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);
  const title = flags.get("title");
  // page update requires explicit --from to read body content. Unlike
  // page create/append where piped stdin is the primary input, page update
  // replaces ALL blocks — auto-reading empty stdin in non-TTY contexts would
  // silently destroy content (e.g. `page update <id> --title "X"` in a script).
  const hasFrom = flags.has("from");

  if (!title && !hasFrom) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page update <id> [--title <text>] [--from file.md]\nProvide at least --title or --from.");
  }

  // Strip frontmatter and extract title from H1 when --from is used without
  // --title. We use the same semantics as `page create`: only strip the
  // leading H1 if it matches the explicit title; otherwise leave the body
  // alone so an unrelated H1 isn't silently dropped from the user's content.
  let resolvedTitle = title;
  let newBlocks: ReturnType<typeof markdownToBlocks> | null = null;
  if (hasFrom) {
    const input = await readInputMarkdown(flags);
    const raw = stripFrontmatter(input, inputLabel(flags), true);
    let bodyForBlocks = raw;
    if (!resolvedTitle) {
      // No explicit --title: use the leading H1 as the new title and strip
      // it from the body so it isn't duplicated. Test the `explicit` flag, not
      // the title string — comparing against "Untitled" meant a document whose
      // leading heading really is `# Untitled` collided with the sentinel, so
      // the page kept its old name and the H1 stayed in the body as a duplicate.
      const { title: h1Title, syncBody, explicit } = extractSyncTitle({}, raw);
      const { data } = extractFrontmatter(input);
      // In a file made from a database row the leading H1 is content — see
      // replacementTitle. Only a file with front-matter can be one.
      const isRowFile = explicit && Object.keys(data).length > 0
        && carriesRowName(await fetchPage(id), data);
      if (explicit && !isRowFile) {
        resolvedTitle = h1Title;
        bodyForBlocks = syncBody;
      }
    } else {
      // --title is explicit: only strip a leading H1 if it matches the
      // chosen title (same rule as `page create`).
      bodyForBlocks = stripLeadingTitleHeading(raw, resolvedTitle);
    }
    newBlocks = markdownToBlocks(bodyForBlocks);
  }

  if (getBooleanFlag(flags, "dry-run")) {
    const result: Record<string, unknown> = { action: "page update", pageId: id };
    if (resolvedTitle) result["title"] = resolvedTitle;
    if (newBlocks !== null) result["willReplaceBlocks"] = newBlocks.length;
    return renderJson(result);
  }

  const result: Record<string, unknown> = {};

  // Read the current blocks before anything is written, so a replace that
  // would empty the page is refused while the page is still untouched — the
  // title included.
  let plan: RemovalPlan | null = null;
  if (newBlocks !== null) {
    const existing = await fetchWith404Hint(
      () => notionRequest<{ results: Block[] }>("GET", `/blocks/${id}/children`),
      `Page ${id}`,
    );
    assertReplacementNotEmpty("page update", existing.results, newBlocks, flags);
    plan = await planRemoval(existing.results);
  }

  if (resolvedTitle) {
    const properties = { title: { title: [{ type: "text", text: { content: resolvedTitle, link: null } }] } };
    await fetchWith404Hint(() => notionRequest("PATCH", `/pages/${id}`, { properties }), `Page ${id}`);
    result["title"] = resolvedTitle;
  }

  if (newBlocks !== null && plan !== null) {
    const { deleted, appended } = await replaceContent(
      "page update", id, plan, newBlocks,
      "Run the same command again to finish: it replaces everything on the page.",
    );
    result["deletedBlocks"] = deleted;
    result["appendedBlocks"] = appended;
  }

  return renderJson(result);
}

function fetchPage(id: string): Promise<PageObject> {
  return fetchWith404Hint(() => notionRequest<PageObject>("GET", `/pages/${id}`), `Page ${id}`);
}

export async function pageDuplicateCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      "Usage: notionctl page duplicate <page-id> [--parent <new-parent-id>] [--title <new-title>]",
    );
  }
  rejectExtraPositionals(positional, 1);
  const sourceId = resolvePageId(positional[0]!);

  const sourcePage = await fetchWith404Hint(
    () => notionRequest<{
      id: string;
      properties: Record<string, unknown>;
      parent: PageParent;
    }>("GET", `/pages/${sourceId}`),
    `Source page ${sourceId}`,
  );
  await completeProperties(sourcePage);
  const sourceBlocks = await fetchBlockTree(sourceId);

  const sourceName = titleOf(sourcePage.properties);
  const sourceTitle = sourceName?.runs.map((r) => r.plain_text ?? "").join("") || "Untitled";
  const newTitle = flags.get("title") ?? `${sourceTitle} (copy)`;

  // Determine parent: --parent flag or same as source
  const parentFlag = flags.get("parent");
  let parentKey: "page_id" | "database_id";
  let parentId: string;
  if (parentFlag) {
    parentId = resolvePageId(parentFlag);
    parentKey = await detectParentKey(parentId);
  } else {
    const container = await containingPage(sourcePage.parent);
    if (container.database_id) {
      parentId = container.database_id;
      parentKey = "database_id";
    } else if (container.page_id) {
      parentId = container.page_id;
      parentKey = "page_id";
    } else {
      throw new NotionCliError(
        ErrorCode.USAGE,
        "Source page has no page or database parent (workspace root). Specify --parent explicitly.",
      );
    }
  }

  // Block types that cannot be recreated via the public blocks API from a
  // duplication. We filter them out of the duplicate with a warning so the
  // copy still succeeds for the rest of the content.
  let droppedBlocks = 0;
  let skippedUploadedFiles = 0;

  // Strip API-only fields and null values so blocks are valid for creation
  const sanitizeForCreate = (blocks: Block[]): unknown[] => {
    const out: unknown[] = [];
    for (const b of blocks) {
      // A link preview only ever comes back from the API; a bookmark is the
      // nearest thing it accepts.
      const typeKey = b.type === "link_preview" ? "bookmark" : b.type;
      // A link to a page can be copied; the others would need their target copied.
      if (isLiveReference(b) && (b.type as string) !== "link_to_page") {
        droppedBlocks++;
        continue;
      }
      const typeData = (b as any)[b.type];
      if (!typeData) {
        droppedBlocks++;
        continue;
      }
      // Media blocks with a Notion-hosted `file` source carry a short-lived
      // signed URL that Notion's API cannot ingest as an `external` URL on a
      // new block (the S3 fetch fails silently and the block ends up with no
      // URL). Re-uploading would require downloading then re-posting the
      // bytes, which is out of scope here, so we drop these blocks with a
      // warning and let the rest of the duplicate succeed.
      if (MEDIA_TYPES.has(typeKey) && typeData && typeof typeData === "object"
        && typeData.type === "file") {
        skippedUploadedFiles++;
        continue;
      }
      // Deep-clone the type data and strip null values
      const cleaned = JSON.parse(JSON.stringify(typeData, (_k, v) => v === null ? undefined : v));
      for (const key of ["rich_text", "caption"]) {
        if (Array.isArray(cleaned[key])) cleaned[key] = writableRichText(cleaned[key]);
      }
      if (typeKey === "table_row") cleaned.cells = cleaned.cells.map((cell: RichText[]) => writableRichText(cell));
      // Present on read, refused on create.
      if (typeKey === "table") delete cleaned.merged_cells;
      if (cleaned.icon?.type === "file") delete cleaned.icon;
      const nested = (b as any)._children as Block[] | undefined;
      if (nested && nested.length > 0) {
        cleaned.children = sanitizeForCreate(nested);
      } else if (typeKey === "column") {
        cleaned.children = [];
      }
      out.push({ object: "block", type: typeKey, [typeKey]: cleaned });
    }
    return out;
  };

  const children = sanitizeForCreate(sourceBlocks);
  if (droppedBlocks > 0) {
    process.stderr.write(
      `notionctl: skipped ${droppedBlocks} block(s) in duplicate — types like child_page and synced_block cannot be copied via the API.\n`,
    );
  }
  if (skippedUploadedFiles > 0) {
    process.stderr.write(
      `notionctl: skipped ${skippedUploadedFiles} uploaded-file block(s) in duplicate — Notion-hosted files cannot be referenced from a new page via signed URL; re-upload manually in the copy if needed.\n`,
    );
  }
  const { first: firstChunk, rest: overflow } = splitForCreate(children);

  let properties: Record<string, unknown>;
  if (parentKey === "database_id") {
    properties = {};
    for (const [name, value] of Object.entries(sourcePage.properties)) {
      const writable = writableProperty(value as PropertyValue);
      if (writable !== undefined) properties[writeKey(name, value as PropertyValue)] = writable;
    }
    if (sourceName) properties[sourceName.key] = { title: [{ type: "text", text: { content: newTitle, link: null } }] };
  } else {
    properties = {
      title: [{ type: "text", text: { content: newTitle, link: null } }],
    };
  }

  const payload = {
    parent: { [parentKey]: parentId },
    properties,
    children: firstChunk,
  };

  if (getBooleanFlag(flags, "dry-run")) {
    return renderJson({ action: "page duplicate", source: sourceId, title: newTitle, parent: parentId, blockCount: children.length });
  }

  const created = await notionRequest<{ id: string; url: string }>("POST", "/pages", payload);
  if (overflow.length > 0) {
    try {
      await appendBlocksChunked(created.id, overflow);
    } catch (err) {
      // Same hazard `page create` and `db row create` already handle: the copy
      // exists but is incomplete, and without the id in the error there is no
      // way to find or clean up what was just made.
      const detail = err instanceof NotionCliError ? err.message : String(err);
      throw new NotionCliError(
        ErrorCode.API_ERROR,
        `Duplicate was created but only the first ${firstChunk.length} blocks were copied: ${detail}`,
        {
          suggestions: [
            `The partial copy is ${created.url} (id ${created.id}).`,
            "Delete it and retry, or re-run `page update` against that id.",
          ],
        },
      );
    }
  }
  return renderJson({ id: created.id, url: created.url, copiedFrom: sourceId });
}

interface PageParent {
  type?: string;
  page_id?: string;
  database_id?: string;
  block_id?: string;
}

/** Climb out of the toggle or column a sub-page sits in to the page around it. */
async function containingPage(parent: PageParent): Promise<PageParent> {
  let current = parent;
  while (current.block_id && !current.page_id && !current.database_id) {
    current = (await notionRequest<{ parent: PageParent }>("GET", `/blocks/${current.block_id}`)).parent;
  }
  return current;
}

interface PropertyValue {
  id?: string;
  type?: string;
  [key: string]: unknown;
}

const WRITABLE_PROPERTY_TYPES = new Set([
  "title", "rich_text", "number", "select", "status", "multi_select", "date", "checkbox",
  "url", "email", "phone_number", "people", "files", "relation",
]);

/** A row's property value in the shape Notion accepts, or undefined to omit it. */
function writableProperty(prop: PropertyValue): Record<string, unknown> | undefined {
  const type = prop.type;
  if (!type || !WRITABLE_PROPERTY_TYPES.has(type)) return undefined;
  const value = prop[type];
  if (!Array.isArray(value)) return { [type]: value };
  const items = value as Array<{ type: string; id?: string }>;
  if (type === "people" || type === "relation") return { [type]: items.map(({ id }) => ({ id })) };
  if (type === "rich_text" || type === "title") return { [type]: writableRichText(items) };
  if (type === "files") {
    const external = items.filter((f) => f.type === "external");
    if (external.length < items.length) {
      process.stderr.write(
        `notionctl: skipped ${items.length - external.length} uploaded file(s) in a property — Notion-hosted files cannot be referenced from a new page.\n`,
      );
    }
    return { files: external };
  }
  return { [type]: items };
}

export async function pageMoveCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      "Usage: notionctl page move <page-id> --to <new-parent-id>",
    );
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);
  const to = flags.get("to");
  if (!to) {
    throw new NotionCliError(ErrorCode.USAGE, "page move requires --to <new-parent-id>");
  }
  const toId = resolvePageId(to);

  const parentKey = await detectParentKey(toId);
  // Unlike page creation, a move into a database has to name its data source.
  const body = {
    parent: parentKey === "database_id"
      ? { type: "data_source_id", data_source_id: (await resolveDatabase(toId)).dataSourceId }
      : { type: "page_id", page_id: toId },
  };

  if (getBooleanFlag(flags, "dry-run")) {
    return renderJson({ action: "page move", pageId: id, body });
  }

  const res = await fetchWith404Hint(
    () => notionRequest<{ id: string; parent: unknown; url: string }>(
      "POST",
      `/pages/${id}/move`,
      body,
    ),
    `Page ${id}`,
  );
  return renderJson({ id: res.id, parent: res.parent, url: res.url });
}

export async function pageOpenCommand(ctx: { args: string[] }): Promise<string> {
  const { positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page open <id-or-url>");
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);
  const page = await fetchWith404Hint(
    () => notionRequest<{ url: string }>("GET", `/pages/${id}`),
    `Page ${id}`,
  );
  const url = page.url;

  // Only open known-safe Notion URLs — reject file://, data:, javascript:, etc.
  // The character class matters as much as the host: on Windows the opener runs
  // through `cmd /c start`, which splits on `&` and friends, so anything outside
  // the set a Notion URL actually uses is refused rather than passed along.
  if (!/^https:\/\/(?:(?:www|app)\.)?notion\.(?:so|com)\/[A-Za-z0-9\-._~/?#[\]@!$'()*+,;=%:]*$/.test(url)) {
    throw new NotionCliError(ErrorCode.GENERIC, `Refusing to open non-Notion URL: ${url}`);
  }

  const opener = process.platform === "darwin" ? "open"
    : process.platform === "win32" ? "cmd"
    : "xdg-open";
  const openerArgs = process.platform === "win32" ? ["/c", "start", "", url] : [url];

  return new Promise((resolve, reject) => {
    execFile(opener, openerArgs, (err) => {
      if (err) reject(new NotionCliError(ErrorCode.GENERIC, `Failed to open browser: ${err.message}`));
      else resolve(url);
    });
  });
}

interface RichRun {
  type: string;
  text?: { content: string; link?: unknown };
  plain_text: string;
  annotations?: unknown;
  href?: unknown;
}

/**
 * Find and replace across rich-text runs, including matches that span
 * run boundaries (e.g. "**bold tar**get" where "target" crosses runs).
 * Replacement text inherits annotations from the run containing the
 * match start — partial annotation loss is unavoidable when spans cross
 * formatting boundaries, so we pick a consistent rule.
 *
 * Equation and mention runs act as boundaries: they are passed through
 * unchanged, and matches cannot cross them. This prevents the replacement
 * from rewriting an equation's expression or a mention's referenced ID
 * into a plain-text run and losing the original data.
 *
 * Exported for unit testing. Production callers use pageFindReplaceCommand.
 */
export function replaceInRichText(
  runs: RichRun[],
  findStr: string,
  replaceStr: string,
): { newRuns: RichRun[]; count: number } {
  if (findStr.length === 0) return { newRuns: runs, count: 0 };
  const newRuns: RichRun[] = [];
  let totalCount = 0;
  let i = 0;
  while (i < runs.length) {
    if (runs[i]!.type !== "text") {
      newRuns.push(runs[i]!);
      i++;
      continue;
    }
    const groupStart = i;
    while (i < runs.length && runs[i]!.type === "text") i++;
    const group = runs.slice(groupStart, i);
    const { newRuns: gResult, count } = replaceInTextRunGroup(group, findStr, replaceStr);
    newRuns.push(...gResult);
    totalCount += count;
  }
  return { newRuns, count: totalCount };
}

function replaceInTextRunGroup(
  runs: RichRun[],
  findStr: string,
  replaceStr: string,
): { newRuns: RichRun[]; count: number } {
  const charRuns: number[] = [];
  let flat = "";
  for (let i = 0; i < runs.length; i++) {
    const content = runs[i]!.text?.content ?? "";
    for (let c = 0; c < content.length; c++) charRuns.push(i);
    flat += content;
  }

  const matches: Array<{ start: number; end: number }> = [];
  let pos = 0;
  while (true) {
    const idx = flat.indexOf(findStr, pos);
    if (idx === -1) break;
    matches.push({ start: idx, end: idx + findStr.length });
    pos = idx + findStr.length;
  }
  if (matches.length === 0) return { newRuns: runs, count: 0 };

  interface Segment { content: string; runIdx: number }
  const segments: Segment[] = [];
  const pushSlice = (from: number, to: number): void => {
    if (from >= to) return;
    let subStart = from;
    let currentRun = charRuns[subStart]!;
    for (let c = from + 1; c <= to; c++) {
      if (c === to || charRuns[c] !== currentRun) {
        segments.push({ content: flat.slice(subStart, c), runIdx: currentRun });
        subStart = c;
        if (c < to) currentRun = charRuns[c]!;
      }
    }
  };

  let cursor = 0;
  for (const m of matches) {
    pushSlice(cursor, m.start);
    segments.push({ content: replaceStr, runIdx: charRuns[m.start]! });
    cursor = m.end;
  }
  pushSlice(cursor, flat.length);

  // Join what came from the same run again. Left as separate pieces, two per
  // match, a block with 51 matches went over Notion's limit of 100 runs.
  const joined: Segment[] = [];
  for (const seg of segments) {
    const prev = joined[joined.length - 1];
    if (prev?.runIdx === seg.runIdx) prev.content += seg.content;
    else joined.push({ ...seg });
  }
  const newRuns = joined
    .filter((seg) => seg.content.length > 0)
    .flatMap((seg) => {
      const orig = runs[seg.runIdx]!;
      return splitLongText(seg.content).map((content) => ({
        type: "text",
        text: { content, link: orig.text?.link ?? null },
        annotations: orig.annotations,
        plain_text: content,
        href: orig.href ?? null,
      }));
    });
  return { newRuns, count: matches.length };
}

/** Block types that carry rich_text content suitable for find-replace. */
const RICH_TEXT_BLOCK_TYPES: Record<string, string> = {
  paragraph: "paragraph",
  heading_1: "heading_1",
  heading_2: "heading_2",
  heading_3: "heading_3",
  heading_4: "heading_4",
  bulleted_list_item: "bulleted_list_item",
  numbered_list_item: "numbered_list_item",
  to_do: "to_do",
  quote: "quote",
  callout: "callout",
  toggle: "toggle",
};

export async function pageFindReplaceCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      "Usage: notionctl page find-replace <id> --find <text> --replace <text>",
    );
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);
  const findStr = flags.get("find");
  const replaceStr = flags.get("replace");
  if (!findStr) throw new NotionCliError(ErrorCode.USAGE, "Missing --find <text>");
  if (replaceStr === undefined) throw new NotionCliError(ErrorCode.USAGE, "Missing --replace <text>");

  const dryRun = getBooleanFlag(flags, "dry-run");
  let matchCount = 0;
  let blockCount = 0;

  // Also check/update the page title. For database rows, the title is stored
  // on whichever property has `type: "title"` (the user may have renamed it);
  // for regular pages the runs live under the `title` property key directly.
  let titleUpdated = false;
  const page = await fetchWith404Hint(
    () => notionRequest<{ properties: Record<string, unknown> }>("GET", `/pages/${id}`),
    `Page ${id}`,
  );
  const blocks = await fetchBlockTree(id);

  /** A failure here leaves earlier replacements in place, so say how many. */
  const write = async (path: string, body: unknown): Promise<void> => {
    if (dryRun) return;
    try {
      await notionRequest("PATCH", path, body);
    } catch (err) {
      const done = blockCount + (titleUpdated ? 1 : 0);
      if (done === 0 || !(err instanceof NotionCliError)) throw err;
      throw new NotionCliError(
        err.code,
        `${err.message} — stopped part-way: ${titleUpdated ? "the title and " : ""}${blockCount} block(s) were already changed.`,
        { suggestions: err.suggestions, cause: err },
      );
    }
  };

  const title = titleOf(page.properties);
  if (title) {
    const { newRuns, count } = replaceInRichText(title.runs, findStr, replaceStr);
    if (count > 0) {
      await write(`/pages/${id}`, { properties: { [title.key]: { title: writableRichText(newRuns, true) } } });
      matchCount += count;
      titleUpdated = true;
    }
  }

  const processBlocks = async (blks: Block[]): Promise<void> => {
    for (const block of blks) {
      const typeKey = RICH_TEXT_BLOCK_TYPES[block.type];
      if (!typeKey) {
        const nestedOnly = (block as any)._children as Block[] | undefined;
        if (nestedOnly) await processBlocks(nestedOnly);
        continue;
      }
      const typeData = (block as any)[typeKey];
      const richText = typeData?.rich_text as RichRun[] | undefined;
      if (!richText) continue;

      const { newRuns, count } = replaceInRichText(richText, findStr, replaceStr);
      if (count > 0) {
        await write(`/blocks/${block.id}`, { [typeKey]: { rich_text: writableRichText(newRuns, true) } });
        matchCount += count;
        blockCount++;
      }

      // Recurse into nested children
      const nested = (block as any)._children as Block[] | undefined;
      if (nested) await processBlocks(nested);
    }
  };

  await processBlocks(blocks);

  return renderJson({
    action: "find-replace",
    find: findStr,
    replace: replaceStr,
    matchCount,
    blocksModified: blockCount,
    titleUpdated,
    dryRun,
  });
}

export async function pageRestoreCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page restore <id>");
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);
  if (getBooleanFlag(flags, "dry-run")) {
    return renderJson({ action: "page restore", pageId: id, wouldRestore: true });
  }
  const res = await fetchWith404Hint(
    () => notionRequest<{ id: string; url: string }>("PATCH", `/pages/${id}`, { in_trash: false }),
    `Page ${id}`,
  );
  return renderJson({ id: res.id, url: res.url, restored: true });
}

export async function pageDeleteCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page delete <id> --yes");
  }
  rejectExtraPositionals(positional, 1);
  const id = resolvePageId(positional[0]!);
  if (!getBooleanFlag(flags, "yes")) {
    throw new NotionCliError(
      ErrorCode.USAGE,
      "Refusing to archive without --yes confirmation",
    );
  }
  if (getBooleanFlag(flags, "dry-run")) {
    return renderJson({ action: "page delete", pageId: id, wouldTrash: true });
  }
  const res = await fetchWith404Hint(
    () => notionRequest("PATCH", `/pages/${id}`, { in_trash: true }),
    `Page ${id}`,
  );
  return renderJson(res);
}

/**
 * Remove the first top-level `# Title` line from `body` when it matches
 * `title`, skipping any lines inside fenced code blocks. Used by page create
 * so the explicit `--title` doesn't duplicate an H1 in the body.
 */
export function stripLeadingTitleH1(body: string, title: string): string {
  const lines = body.split("\n");
  let inFence = false;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (/^(`{3,}|~{3,})/.test(line.trim())) {
      inFence = !inFence;
      continue;
    }
    if (inFence) continue;
    const match = /^# (.+?)\s*$/.exec(line);
    if (!match) continue;
    if (match[1]!.trim() === title) {
      lines.splice(i, 1);
      return lines.join("\n").replace(/^\n+/, "");
    }
    // First non-matching top-level H1 stops the scan — the title can only
    // shadow the *first* heading, not one further down.
    return body;
  }
  return body;
}

export function extractSyncTitle(
  frontmatter: Record<string, unknown>,
  body: string,
): { title: string; syncBody: string; explicit: boolean } {
  if (frontmatter.title) {
    return { title: String(frontmatter.title), syncBody: body, explicit: true };
  }
  // Only the *leading* H1 is the page's title — that is what `page get` writes
  // at the top, and what `stripLeadingTitleHeading` assumes. Scanning the whole
  // body meant a heading further down was taken as the title and then deleted
  // from the content: a database row, which has no title line of its own, was
  // renamed to its first section and lost that heading on every sync.
  const lines = body.split("\n");
  let i = 0;
  while (i < lines.length && lines[i]!.trim().length === 0) i++;
  // trimEnd() also takes the \r of a CRLF file, which `.` does not match: such
  // a file never had a title, and its page was created as "Untitled".
  const h1 = i < lines.length ? /^# (.+)$/.exec(lines[i]!.trimEnd()) : null;
  if (h1) {
    const title = h1[1]!.trim();
    const syncBody = [...lines.slice(0, i), ...lines.slice(i + 1)].join("\n").trimStart();
    return { title, syncBody, explicit: true };
  }
  return { title: "Untitled", syncBody: body, explicit: false };
}

/**
 * Write-then-rename. The temp path must not be guessable, so `writeFile` —
 * which follows symlinks — cannot be talked into writing through one a
 * same-UID process had planted there. `wx` refuses to open an existing path at
 * all, symlink or not, which is the same protection auth.ts applies to the
 * config file.
 *
 * The random suffix is what makes `wx` safe to use here. Keyed on the pid
 * alone, any leftover temp — a run killed between open and rename, a write
 * that failed on a full disk, two containers sharing a volume and a pid
 * number — made every later run fail EEXIST. That lands as a bare
 * "Internal error" *after* the remote write, which on the create path means
 * the new page id is never recorded and the next sync makes a second page:
 * precisely the orphan the caller takes care to avoid. A fresh name cannot
 * collide, so the open only fails for reasons worth failing on.
 */
async function atomicWriteFile(path: string, content: string): Promise<void> {
  const { mode } = await stat(path);
  const tmp = `${path}.tmp-${process.pid}-${randomBytes(6).toString("hex")}`;
  const fh = await open(tmp, "wx");
  try {
    await fh.writeFile(content, "utf8");
    await fh.chmod(mode & 0o777);
  } catch (err) {
    // Leaving a half-written temp behind is litter next to the user's file.
    await fh.close();
    await rm(tmp, { force: true });
    throw err;
  }
  await fh.close();
  try {
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/**
 * Timestamp a sync against Notion's clock rather than ours.
 *
 * `notion_synced_at` is compared to the remote `last_edited_time` on the next
 * run, so recording the local clock made the comparison cross-clock: a
 * workstation running a couple of minutes slow stamped a sync time earlier
 * than the edit it had just made, and every later run saw remote > local and
 * refused as DRIFT forever, needing --force each time.
 */
async function remoteSyncedAt(pageId: string): Promise<string> {
  try {
    const page = await notionRequest<{ last_edited_time?: string }>("GET", `/pages/${pageId}`);
    if (typeof page.last_edited_time === "string" && page.last_edited_time.length > 0) {
      return page.last_edited_time;
    }
  } catch {
    // Fall back to the local clock rather than failing a sync that has landed.
  }
  return new Date().toISOString();
}

export async function pageSyncCommand(ctx: { args: string[] }): Promise<string> {
  const { flags, positional } = parseFlags(ctx.args);
  if (positional.length === 0) {
    throw new NotionCliError(ErrorCode.USAGE, "Usage: notionctl page sync <file.md>");
  }
  rejectExtraPositionals(positional, 1);
  const file = resolve(positional[0]!);
  const cwd = process.cwd();
  const cwdPrefix = cwd.endsWith(sep) ? cwd : cwd + sep;
  if (file !== cwd && !file.startsWith(cwdPrefix)) {
    throw new NotionCliError(ErrorCode.USAGE, `Refusing to sync file outside working directory: ${file}`);
  }
  // Written to in place of `file`: renaming over a symlink replaced it with a
  // copy, leaving the real file without the notion_id.
  let target = file;
  // Resolve symlinks so a symlink inside the working directory cannot be used
  // to redirect sync state into a file outside the working directory.
  try {
    const realCwd = await realpath(cwd);
    const realFile = await realpath(file);
    const realCwdPrefix = realCwd.endsWith(sep) ? realCwd : realCwd + sep;
    if (realFile !== realCwd && !realFile.startsWith(realCwdPrefix)) {
      throw new NotionCliError(
        ErrorCode.USAGE,
        `Refusing to sync file outside working directory (resolved target ${realFile} escapes ${realCwd}).`,
      );
    }
    target = realFile;
  } catch (err) {
    if (err instanceof NotionCliError) throw err;
    // ENOENT is fine — the file may not exist yet on first sync.
  }
  const source = await readFileText(file, "sync file");
  const { data: frontmatter, body: rawBody, malformed, raw } = extractFrontmatter(source);
  // Blank lines above the text do not survive being put under front-matter, so
  // hashing them made an untouched file look edited on the very next sync.
  const body = rawBody.replace(/^[\r\n]+/, "");
  // Falling through here would read as "no front-matter", classify as CREATE,
  // and make a second page while the original keeps the id nobody can now find.
  // No --force override: there is no safe reading of a broken block.
  if (malformed) {
    throw malformedFrontmatterError(
      file,
      malformed,
      "If this is front-matter, fix the offending line. Syncing while it cannot be parsed would ignore notion_id, create a second page, and leave the existing one orphaned.",
    );
  }
  // A key that is present but unusable (blank, null, a number) is the same
  // orphaning hazard as a block that will not parse: classifySyncState reads a
  // non-string id as absent and creates a second page. An absent key is fine —
  // that is a first sync.
  if ("notion_id" in frontmatter) {
    const rawId = frontmatter.notion_id;
    if (typeof rawId !== "string" || rawId.trim().length === 0) {
      throw new NotionCliError(
        ErrorCode.USAGE,
        `Front-matter in ${file} has a notion_id with no usable value (${JSON.stringify(rawId)})`,
        {
          suggestions: [
            "Restore the page id to keep syncing to the page this file already tracks.",
            "Or delete the notion_id line entirely to deliberately create a new page. Leaving it blank would create one anyway and orphan the page it pointed at.",
          ],
        },
      );
    }
  }

  // Fetch remote page metadata for drift detection when notion_id exists
  let remotePage: PageObject | undefined;
  let remoteEditedAt: string | undefined;
  let validatedNotionId: string | undefined;
  let remoteFetchFailed = false;
  let remoteFetchWasNotFound = false;
  if (typeof frontmatter.notion_id === "string" && frontmatter.notion_id) {
    validatedNotionId = resolvePageId(frontmatter.notion_id);
    try {
      remotePage = await notionRequest<PageObject>("GET", `/pages/${validatedNotionId}`);
      remoteEditedAt = remotePage.last_edited_time;
    } catch (err) {
      remoteFetchFailed = true;
      // A missing page is not an unverifiable page: the CHANGED branch below
      // reports it with the instruction that actually helps (drop notion_id and
      // re-create), so let it through rather than masking it as drift.
      remoteFetchWasNotFound = err instanceof NotionCliError && err.code === ErrorCode.NOT_FOUND;
    }
  }

  const state = classifySyncState({ frontmatter, localBody: body, remoteEditedAt });

  if (getBooleanFlag(flags, "dry-run")) {
    return renderJson({
      file,
      state,
      ...(state === SyncState.UNCHANGED ? { message: "no changes to sync" } : {}),
      remoteEditedAt,
    });
  }

  if (state === SyncState.UNCHANGED) {
    if (remoteFetchFailed && validatedNotionId) {
      process.stderr.write(
        `notionctl: notion_id ${validatedNotionId} could not be fetched — the page may have been trashed or the integration disconnected. Local file is unchanged so no action was taken, but the remote may no longer exist. Remove notion_id from frontmatter and sync again to recreate if needed.\n`,
      );
    }
    return renderJson({ file, state, message: "no changes to sync" });
  }

  // Drift detection needs the remote timestamp. When the fetch above failed we
  // do not have one, and classifySyncState silently skips the check — so a
  // transient 5xx or a 403 downgraded the guard to off and the next write blew
  // away remote edits without ever reporting DRIFT. Refuse instead, on the same
  // terms as real drift.
  if (remoteFetchFailed && !remoteFetchWasNotFound && !getBooleanFlag(flags, "force")) {
    throw new NotionCliError(
      ErrorCode.SYNC_DRIFT,
      `Could not read the remote page ${validatedNotionId} to check whether it changed — refusing to overwrite it unchecked.`,
      {
        suggestions: [
          "Re-run once the API is reachable, so drift detection can do its job.",
          "Check the page still exists and the integration is still connected to it.",
          "Or use --force to overwrite remote with your local version regardless.",
        ],
      },
    );
  }

  if (state === SyncState.DRIFT && !getBooleanFlag(flags, "force")) {
    throw new NotionCliError(
      ErrorCode.SYNC_DRIFT,
      `Remote page was edited in Notion after your last sync — refusing to overwrite.`,
      {
        suggestions: [
          "Run: notionctl page get <id> to fetch the latest remote content.",
          "Merge remote changes into your local file, then run sync again.",
          "Or use --force to overwrite remote with your local version.",
        ],
      },
    );
  }

  if (state === SyncState.CREATE) {
    const parent = flags.get("parent");
    if (!parent) {
      throw new NotionCliError(
        ErrorCode.USAGE,
        "First sync of this file requires --parent <parent-page-id>",
      );
    }
    const { title, syncBody } = extractSyncTitle(frontmatter, body);
    const parentId = resolvePageId(parent);
    const parentKey = await detectParentKey(parentId);
    // The title property id is always `title`, so the PATCH works for DB rows
    // whose title column has been renamed, as well as for regular pages.
    const titleProp = parentKey === "database_id"
      ? { title: { title: [{ type: "text", text: { content: title, link: null } }] } }
      : { title: [{ type: "text", text: { content: title, link: null } }] };
    const { first, rest: overflow } = splitForCreate(markdownToBlocks(syncBody));
    const created = await fetchWith404Hint(
      () => notionRequest<{ id: string; url: string }>("POST", "/pages", {
        parent: { [parentKey]: parentId },
        properties: titleProp,
        children: first,
      }),
      `Parent ${parentId}`,
    );
    // Record the new page id before writing the remaining blocks. If the
    // overflow append then fails, the file still points at the page that was
    // created, so the next sync classifies as CHANGED and updates it — rather
    // than seeing no notion_id, re-entering CREATE, and minting a duplicate
    // page on every retry. The hash is deliberately left unset until the whole
    // body has landed, so a partial write can never look UNCHANGED.
    if (overflow.length > 0) {
      // Drop any hash carried over from a previous sync of this file. It
      // describes content on a *different* page, and leaving it would let the
      // next run classify the new, still-incomplete page as UNCHANGED and
      // never finish writing the overflow.
      await atomicWriteFile(target, updateSyncKeys(raw, { notion_id: created.id }, body));
      await appendBlocksChunked(created.id, overflow);
    }
    await atomicWriteFile(target, updateSyncKeys(raw, {
      notion_id: created.id,
      notion_hash: computeContentHash(body),
      notion_synced_at: await remoteSyncedAt(created.id),
    }, body));
    return renderJson({ file, state, createdId: created.id });
  }

  if (state === SyncState.CHANGED || state === SyncState.DRIFT) {
    const pageId = validatedNotionId!;
    const { title, syncBody, explicit: titleExplicit } = remotePage
      ? replacementTitle(remotePage, frontmatter, body)
      : extractSyncTitle(frontmatter, body);
    let existing: { results: Block[] };
    try {
      existing = await notionRequest<{ results: Block[] }>("GET", `/blocks/${pageId}/children`);
    } catch (err) {
      if (err instanceof NotionCliError && err.code === ErrorCode.NOT_FOUND) {
        throw new NotionCliError(
          ErrorCode.NOT_FOUND,
          `Page ${pageId} was not found — it may have been trashed in Notion.`,
          { suggestions: ["Remove notion_id from the file's YAML frontmatter and sync again to recreate it."] },
        );
      }
      throw err;
    }
    const newBlocks = markdownToBlocks(syncBody);
    assertReplacementNotEmpty("page sync", existing.results, newBlocks, flags);
    const plan = await planRemoval(existing.results);
    // Only PATCH the title when the file explicitly specifies one (via
    // frontmatter `title:` or a leading `# H1`). Otherwise, a DB row or
    // regular page keeps its existing name — otherwise files without a
    // title source silently clobber the row with "Untitled".
    if (titleExplicit) {
      await notionRequest("PATCH", `/pages/${pageId}`, {
        properties: { title: { title: [{ type: "text", text: { content: title, link: null } }] } },
      });
    }
    await replaceContent(
      "page sync", pageId, plan, newBlocks,
      "Run page sync again with --force to finish: it replaces everything on the page. Without --force it reports drift, because this run already changed the page.",
    );
    await atomicWriteFile(target, updateSyncKeys(raw, {
      notion_id: String(frontmatter.notion_id),
      notion_hash: computeContentHash(body),
      notion_synced_at: await remoteSyncedAt(pageId),
    }, body));
    return renderJson({ file, state, updatedId: pageId });
  }

  throw new NotionCliError(ErrorCode.GENERIC, `Unexpected sync state: ${state as string}`);
}

