/**
 * An in-memory Notion that enforces the limits the real API was observed to
 * enforce, so a test can assert what a page ends up holding rather than which
 * requests were sent.
 */
import { setTokenProvider, resetForTesting } from "../src/http.js";
import { AuthSource } from "../src/auth.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
type Json = Record<string, any>;

export const PAGE = "11111111-1111-1111-1111-111111111111";
export const PARENT = "22222222-2222-2222-2222-222222222222";
export const DB = "33333333-3333-3333-3333-333333333333";
export const DS = "44444444-4444-4444-4444-444444444444";

export const text = (content: string, annotations: Json = {}): Json =>
  ({ type: "text", text: { content, link: null }, plain_text: content, annotations });
export const para = (content: string, children: Json[] = []): Json =>
  ({ type: "paragraph", paragraph: { rich_text: [text(content)], children } });

/** Notion hands neighbouring runs that look the same back as one, however long. */
function joinRuns(runs: Json[]): Json[] {
  const out: Json[] = [];
  for (const run of runs) {
    const prev = out.at(-1);
    const look = (r: Json): string => JSON.stringify([r.type, r.annotations ?? {}, r.text?.link ?? null]);
    if (prev?.type === "text" && look(prev) === look(run)) {
      const content = prev.text.content + run.text.content;
      out[out.length - 1] = { ...prev, text: { ...prev.text, content }, plain_text: content };
    } else out.push(run);
  }
  return out;
}

export class FakeNotion {
  pages = new Map<string, Json>();
  children = new Map<string, Json[]>();
  schema: Json = { Name: { id: "title", type: "title", title: {} } };
  rows: Json[] = [];
  calls: Array<{ method: string; path: string; body: any }> = [];
  /** Return a status to fail this request with it. */
  fail: (method: string, path: string, body: any) => number | undefined = () => undefined;
  private next = 0;

  constructor() {
    this.addPage(PARENT, { type: "workspace", workspace: true }, "Parent");
    this.addPage(PAGE, { type: "page_id", page_id: PARENT }, "My Page");
  }

  addPage(id: string, parent: Json, title: string, blocks: Json[] = []): Json {
    const page = {
      object: "page", id, parent, url: `https://app.notion.com/p/${id.replace(/-/g, "")}`,
      last_edited_time: "2026-01-01T00:00:00.000Z", in_trash: false,
      properties: { title: { id: "title", type: "title", title: [text(title)] } } as Json,
    };
    this.pages.set(id, page);
    this.children.set(id, []);
    this.append(id, blocks);
    return page;
  }

  /** The content under a block or page as `type: text`, nested blocks indented. */
  outline(id = PAGE, depth = 0): string[] {
    return (this.children.get(id) ?? []).flatMap((b) => {
      const data = b[b.type];
      const runs = data.rich_text ?? (data.cells ?? []).flat();
      const label = runs.map((r: Json) => r.text?.content ?? r.plain_text).join("") || data.title || "";
      return [`${"  ".repeat(depth)}${b.type}${label ? `: ${label}` : ""}`, ...this.outline(b.id, depth + 1)];
    });
  }

  writes(): string[] {
    return this.calls.filter((c) => c.method !== "GET" && !c.path.endsWith("/query")).map((c) => `${c.method} ${c.path}`);
  }

  private newId(): string {
    return `aaaaaaaa-0000-0000-0000-${String(++this.next).padStart(12, "0")}`;
  }

  private append(parentId: string, blocks: Json[], afterId?: string): Json[] {
    const created = blocks.map((b) => {
      const { children = [], ...data } = b[b.type] as Json;
      if (data.rich_text) data.rich_text = joinRuns(data.rich_text);
      const id = b.id || this.newId();
      this.children.set(id, []);
      this.append(id, children);
      return { object: "block", id, type: b.type, has_children: children.length > 0, [b.type]: data };
    });
    const list = this.children.get(parentId)!;
    const at = afterId ? list.findIndex((b) => b.id === afterId) + 1 : list.length;
    list.splice(at, 0, ...created);
    return created;
  }

  private invalid(blocks: Json[], depth = 0): string | undefined {
    if (blocks.length > 100) return `children.length should be <= 100, got ${blocks.length}`;
    for (const b of blocks) {
      const data = b[b.type] as Json;
      const runs: Json[] = [...(data.rich_text ?? []), ...(data.caption ?? [])];
      if (runs.length > 100) return `rich_text.length should be <= 100, got ${runs.length}`;
      for (const cell of data.cells ?? []) runs.push(...cell);
      if (runs.some((r) => r.type === "text" && r.text.content.length > 2000)) return "text.content.length should be <= 2000";
      if (runs.some((r) => r.mention?.user?.name)) return "mention.user.name should be not present";
      if (runs.some((r) => r.mention?.template_mention)) return "Template mentions cannot be created outside of templates.";
      if (data.merged_cells !== undefined) return "merged_cells should be not present";
      const kids = (data.children ?? []) as Json[];
      if (b.type === "table" && kids.length === 0) return "table.children should be defined";
      if (b.type === "column" && data.children === undefined) return "column.children should be defined";
      if (b.type === "column_list" && depth > 0) return "column_list cannot be nested";
      if (kids.length > 0 && depth >= 2) return "children should be not present";
      const nested = this.invalid(kids, depth + 1);
      if (nested) return nested;
    }
    return undefined;
  }

  private count(blocks: Json[]): number {
    return blocks.reduce((n, b) => n + 1 + this.count(b[b.type].children ?? []), 0);
  }

  private checkChildren(blocks: Json[]): string | undefined {
    if (this.count(blocks) > 1000) return "Number of blocks in the request exceeds limit of 1000";
    return this.invalid(blocks);
  }

  handle(method: string, path: string, query: URLSearchParams, body: any): [number, Json] {
    const notFound: [number, Json] = [404, { message: `Could not find ${path}` }];
    const bad = (message: string): [number, Json] => [400, { message }];
    const [, kind, id = "", sub, subId] = path.split("/");

    if (kind === "databases") {
      if (id !== DB) return notFound;
      return [200, { id: DB, url: "https://app.notion.com/p/db", data_sources: [{ id: DS }] }];
    }
    if (kind === "data_sources") {
      if (id !== DS) return notFound;
      if (sub === "query") return [200, { object: "list", results: this.rows, has_more: false, next_cursor: null }];
      if (method === "PATCH") Object.assign(this.schema, body.properties);
      return [200, { id: DS, parent: { type: "database_id", database_id: DB }, properties: this.schema }];
    }
    if (kind === "pages" && method === "POST" && !id) {
      if (body.parent.page_id && !this.pages.has(body.parent.page_id)) return notFound;
      const problem = this.checkChildren(body.children ?? []);
      if (problem) return bad(problem);
      const newId = this.newId();
      const inDb = body.parent.data_source_id ?? body.parent.database_id;
      const page = this.addPage(newId, inDb ? { type: "data_source_id", data_source_id: DS, database_id: DB } : body.parent, "");
      Object.assign(page.properties, body.properties);
      this.append(newId, body.children ?? []);
      return [200, page];
    }
    if (kind === "pages") {
      const page = this.pages.get(id);
      if (!page) return notFound;
      if (sub === "properties") {
        const prop = Object.values(page.properties as Json).find((p) => p.id === subId);
        return [200, { object: "list", results: prop.full.map((v: Json) => ({ type: prop.type, [prop.type]: v })), has_more: false, next_cursor: null }];
      }
      if (method === "PATCH") {
        if (body.in_trash !== undefined) page.in_trash = body.in_trash;
        for (const [name, value] of Object.entries(body.properties ?? {})) {
          const key = Object.keys(page.properties).find((k) => page.properties[k].id === name) ?? name;
          Object.assign(page.properties[key] ??= {}, value);
        }
        page.last_edited_time = "2026-01-02T00:00:00.000Z";
      }
      return [200, page];
    }
    if (kind === "blocks" && sub === "children") {
      const list = this.children.get(id);
      if (!list) return notFound;
      if (method === "PATCH") {
        const problem = this.checkChildren(body.children);
        if (problem) return bad(problem);
        const results = this.append(id, body.children, body.position?.after_block?.id);
        const owner = [...this.children.values()].flat().find((b) => b.id === id);
        if (owner) owner.has_children = true;
        return [200, { object: "list", results, has_more: false, next_cursor: null }];
      }
      const start = Number(query.get("start_cursor") ?? 0);
      const more = list.length > start + 100;
      return [200, { object: "list", results: structuredClone(list.slice(start, start + 100)), has_more: more, next_cursor: more ? String(start + 100) : null }];
    }
    if (kind === "blocks") {
      for (const list of this.children.values()) {
        const at = list.findIndex((b) => b.id === id);
        if (at === -1) continue;
        const block = list[at]!;
        if (method === "DELETE") {
          list.splice(at, 1);
          this.trashPagesIn(block);
        }
        if (method === "PATCH") {
          if ((body[block.type]?.rich_text ?? []).length > 100) return bad("rich_text.length should be <= 100");
          Object.assign(block[block.type], body[block.type]);
        }
        return [200, block];
      }
      return notFound;
    }
    return bad(`fake Notion has no ${method} ${path}`);
  }

  /** Deleting a block takes its subtree along, sub-pages included. */
  private trashPagesIn(block: Json): void {
    if (block.type === "child_page" && this.pages.has(block.id)) this.pages.get(block.id)!.in_trash = true;
    for (const child of this.children.get(block.id) ?? []) this.trashPagesIn(child);
  }

  /** Run `fn` against this workspace, returning its result and what it printed to stderr. */
  async run<T>(fn: () => Promise<T>): Promise<{ result: T; stderr: string }> {
    const originalFetch = globalThis.fetch;
    const originalWrite = process.stderr.write;
    let stderr = "";
    (process.stderr as any).write = (chunk: unknown) => { stderr += String(chunk); return true; };
    setTokenProvider(async () => ({ token: "ntn_test", source: AuthSource.ENV }));
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const path = url.pathname.replace(/^\/v1/, "");
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      this.calls.push({ method, path, body });
      const failure = this.fail(method, path, body);
      const [status, json] = failure ? [failure, { message: "told to fail" }] : this.handle(method, path, url.searchParams, body);
      return new Response(JSON.stringify(json), { status, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
      return { result: await fn(), stderr };
    } finally {
      globalThis.fetch = originalFetch;
      process.stderr.write = originalWrite;
      resetForTesting();
    }
  }
}
