/**
 * Block tree utilities. The Notion API returns blocks flat (with
 * has_children: true but no inline children), so anywhere we want to
 * render or serialize a nested block subtree we have to pre-fetch the
 * tree manually. This module is the single place that does that.
 *
 * Two modes:
 *   - "content" (default): recurses into list blocks, toggleable
 *     headings, paragraphs with children, and other content-bearing
 *     block types — everything the markdown read path and
 *     find-replace walker need to see.
 *   - "all": recurses into every block with has_children, used by
 *     `block children --recursive` to dump a full subtree.
 *
 * Children are attached to the block as `_children` so consumers that
 * don't need nesting can ignore them (the field is non-standard and
 * never sent to the Notion API).
 */

import { notionRequest } from "./http.js";
import type { Block, RichText } from "./markdown/types.js";
import { splitLongRuns } from "./markdown/tokenizer.js";

/**
 * Block types we recurse into in "content" mode. This is every block type
 * that can legitimately carry nested children in Notion AND that our
 * renderer / find-replace walkers know how to unfold. Headings and
 * paragraphs are included because `is_toggleable` headings and deeply
 * appended paragraphs both carry children, and leaving them out silently
 * drops content from `page get` and misses matches in find-replace.
 */
const CONTENT_BLOCK_TYPES = new Set([
  "bulleted_list_item", "numbered_list_item", "to_do", "table",
  "toggle", "callout", "quote",
  "heading_1", "heading_2", "heading_3", "heading_4",
  "paragraph",
  "column_list", "column",
]);

export type FetchBlockTreeMode = "content" | "all";

const MAX_RECURSION_DEPTH = 20;

export async function fetchBlockTree(
  blockId: string,
  mode: FetchBlockTreeMode = "content",
  depth: number = 0,
): Promise<Block[]> {
  const res = await notionRequest<{ results: Block[] }>("GET", `/blocks/${blockId}/children`);
  if (depth >= MAX_RECURSION_DEPTH) return res.results;
  for (const block of res.results) {
    if (!block.has_children) continue;
    const shouldRecurse = mode === "all" || CONTENT_BLOCK_TYPES.has(block.type);
    if (shouldRecurse) {
      (block as unknown as { _children: Block[] })._children = await fetchBlockTree(block.id, mode, depth + 1);
    }
  }
  return res.results;
}

/**
 * Block types Markdown can express, so a replace may delete the original and
 * rebuild it from the file. Everything else is left in place: deleting a
 * `child_page` trashes the page itself, deleting an original `synced_block`
 * takes its content off every page that mirrors it, and a type added to Notion
 * after this list was written is safer kept than destroyed.
 */
const REBUILDABLE_TYPES = new Set([
  "paragraph", "heading_1", "heading_2", "heading_3", "heading_4",
  "bulleted_list_item", "numbered_list_item", "to_do", "toggle", "quote",
  "code", "divider", "callout", "table", "table_row", "equation",
  "bookmark", "link_preview", "embed", "image", "video", "file", "pdf", "audio",
  "column_list", "column", "table_of_contents", "breadcrumb",
]);

export function isLiveReference(block: Block): boolean {
  return !REBUILDABLE_TYPES.has(block.type);
}

export interface RemovalPlan {
  remove: Block[];
  /** Blocks to preserve, wherever they sit. */
  kept: Block[];
  /** How many containers stay because of what is in them. */
  retained: number;
  /** What the page holds once `remove` is gone, nested in `_children`. */
  remains: Block[];
}

/**
 * Work out how to remove a block without taking a preserved one with it.
 * Deleting a container deletes its whole subtree, so a sub-page inside a toggle
 * was trashed even though a top-level one was carefully kept. A container that
 * holds something to preserve stays, and only the rest of its content goes.
 */
export async function planRemoval(blocks: Block[]): Promise<RemovalPlan> {
  const remove: Block[] = [];
  const kept: Block[] = [];
  const remains: Block[] = [];
  let retained = 0;
  for (const block of blocks) {
    if (isLiveReference(block)) {
      kept.push(block);
      remains.push(block);
      continue;
    }
    // A table holds only rows, so there is nothing to look for in one.
    if (block.has_children && block.type !== "table") {
      const { results } = await notionRequest<{ results: Block[] }>("GET", `/blocks/${block.id}/children`);
      const inner = await planRemoval(results);
      if (inner.kept.length > 0) {
        remove.push(...inner.remove);
        kept.push(...inner.kept);
        retained += inner.retained + 1;
        remains.push({ ...block, _children: inner.remains } as Block);
        continue;
      }
    }
    remove.push(block);
  }
  return { remove, kept, retained, remains };
}

/**
 * Reduce rich text from the shape Notion returns to the one it accepts. The
 * two differ for mentions: a user comes back with name, type and e-mail, and
 * sending those is rejected — which failed the whole block, or the whole page.
 * And runs written in 2000-character pieces come back joined into one.
 */
export function writableRichText<T extends { type: string }>(runs: T[], inPlace = false): T[] {
  const writable = runs.map((run) => {
    if (run.type !== "mention") return run;
    const { mention, annotations, plain_text, href } = run as unknown as Extract<RichText, { type: "mention" }>;
    const kind = mention.type as string;
    const value = (mention as unknown as Record<string, { id?: string }>)[kind];
    const target = value?.id ? { id: value.id }
      // Only a block that is already in a template may hold a template mention.
      : kind === "date" || (inPlace && kind === "template_mention") ? value
      : undefined;
    // Link previews and link mentions exist only on the way out; keep text and link.
    if (target === undefined) {
      return { type: "text", text: { content: plain_text, link: href ? { url: href } : null }, annotations, plain_text, href };
    }
    return { type: "mention", mention: { type: kind, [kind]: target }, annotations, plain_text, href };
  });
  return splitLongRuns(writable as unknown as RichText[]) as unknown as T[];
}
