/** What page commands leave on the page, checked against an in-memory Notion. */
import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, stat, symlink, writeFile, lstat } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  pageAppendCommand, pageCreateCommand, pageDeleteCommand, pageDuplicateCommand, pageFindReplaceCommand,
  pageGetCommand, pageMoveCommand, pageOpenCommand, pageSyncCommand, pageUpdateCommand,
} from "../../src/commands/page.js";
import { dbRowGetCommand } from "../../src/commands/db.js";
import { blockAppendCommand, blockChildrenCommand, blockDeleteCommand, blockGetCommand, blockUpdateCommand } from "../../src/commands/block.js";
import { appendBlocksChunked } from "../../src/http.js";
import { NotionCliError, ErrorCode } from "../../src/errors.js";
import { markdownToBlocks, setMarkdownWarnHandler } from "../../src/markdown/write.js";
import { FakeNotion, PAGE, PARENT, DB, DS, para, text } from "../fake-notion.js";

const SUB = "55555555-5555-5555-5555-555555555555";
const ROW = "66666666-6666-6666-6666-666666666666";

const originalCwd = process.cwd();
let dir = "";
before(async () => {
  dir = await mkdtemp(join(tmpdir(), "nctl-page-"));
  process.chdir(dir);
});
after(async () => {
  process.chdir(originalCwd);
  await rm(dir, { recursive: true, force: true });
});

const file = async (name: string, content: string): Promise<string> => {
  await writeFile(name, content);
  return name;
};

/** A page with a sub-page inside a toggle, and one at the top level. */
function withSubPages(): FakeNotion {
  const n = new FakeNotion();
  n.addPage(SUB, { type: "page_id", page_id: PAGE }, "Nested sub-page");
  n.children.set(PAGE, []);
  n["append"](PAGE, [
    para("old text"),
    { type: "toggle", toggle: { rich_text: [text("Projects")], children: [
      para("old inside"),
      { type: "child_page", id: SUB, child_page: { title: "Nested sub-page" } },
    ] } },
    { type: "synced_block", synced_block: { synced_from: null, children: [para("shared")] } },
  ]);
  return n;
}

/** A database row whose content starts with a heading. */
function withRow(properties: Record<string, unknown> = {}): FakeNotion {
  const n = new FakeNotion();
  const row = n.addPage(ROW, { type: "data_source_id", data_source_id: DS, database_id: DB }, "", [
    { type: "heading_1", heading_1: { rich_text: [text("Agenda")] } }, para("first item"),
  ]);
  row.properties = { Name: { id: "title", type: "title", title: [text("Weekly sync")] }, ...properties };
  return n;
}
const nameOf = (n: FakeNotion, id = ROW, key = "Name"): string =>
  n.pages.get(id)!.properties[key].title.map((r: any) => r.plain_text ?? r.text.content).join("");

describe("page update / page sync — what a replace keeps", () => {
  it("keeps a sub-page nested in a toggle, and synced blocks", async () => {
    const n = withSubPages();
    await file("new.md", "new text");
    const { result, stderr } = await n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "new.md"] }));
    assert.equal(n.pages.get(SUB)!.in_trash, false, "the nested sub-page must not be trashed");
    assert.deepEqual(n.outline(), [
      "toggle: Projects", "  child_page: Nested sub-page",
      "synced_block", "  paragraph: shared",
      "paragraph: new text",
    ]);
    assert.equal(JSON.parse(result).deletedBlocks, 2, "only what was deleted is counted");
    assert.match(stderr, /keeps 2 block\(s\) \(Nested sub-page\).*along with the 1 toggle/);
  });

  it("adds no further copy of a block it keeps around a sub-page, however often it is synced", async () => {
    const child = { type: "child_page", id: SUB, child_page: { title: "Sub" } };
    const around = (type: string, data: object = {}, children: object[] = [para("inside"), child]) =>
      ({ type, [type]: { rich_text: [text("Projects", { bold: true })], ...data, children } });
    const containers = [
      around("toggle"),
      around("heading_2", { is_toggleable: true }),
      around("bulleted_list_item"),
      around("to_do", { checked: true }),
      around("callout", { icon: { type: "emoji", emoji: "🚀" }, color: "blue_background" }),
      around("callout", { icon: { type: "file", file: { url: "https://files.example/x.png" } }, color: "gray_background" }),
      around("quote"),
      around("paragraph"),
      around("toggle", {}, [around("toggle")]),
      around("quote", {}, [around("paragraph")]),
      around("quote", {}, [around("toggle", {}, [around("quote")])]),
      { type: "column_list", column_list: { children: [
        { type: "column", column: { children: [around("toggle")] } },
        { type: "column", column: { children: [para("right")] } },
      ] } },
    ];
    for (const container of containers) {
      const n = new FakeNotion();
      n.addPage(SUB, { type: "page_id", page_id: PAGE }, "Sub");
      n["append"](PAGE, [para("intro"), container]);
      const round = async (edit: string): Promise<string[]> => {
        const { result } = await n.run(() => pageGetCommand({ args: [PAGE, "--format", "md"] }));
        await file("round.md", result.replace(/\n*(edit \d\n)?$/, `\n\n${edit}\n`));
        await n.run(() => pageSyncCommand({ args: ["round.md"] }));
        return n.outline().map((line) => line.replace(/edit \d/, "edit"));
      };
      const first = await round("edit 1");
      await round("edit 2");
      assert.deepEqual(await round("edit 3"), first, container.type);
      assert.ok(first.some((line) => line.includes("inside")), "the text next to the sub-page is still there");
      assert.equal(n.pages.get(SUB)!.in_trash, false);
    }
  });

  it("writes a changed heading for a block it keeps, and an unrelated empty one", async () => {
    const n = withSubPages();
    await file("p.md", "<details>\n<summary>Projects 2027</summary>\n\n</details>\n\n<details>\n<summary>Projects</summary>\n\n</details>\n\n<details>\n<summary>Projects</summary>\n\n</details>\n");
    const { result } = await n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] }));
    assert.deepEqual(n.outline().filter((line) => line.startsWith("toggle")), ["toggle: Projects", "toggle: Projects 2027", "toggle: Projects"]);
    assert.equal(JSON.parse(result).appendedBlocks, 2, "only what was written is counted");
  });

  it("keeps block types it does not know, and a sub-page after the first 100 blocks of a toggle", async () => {
    const n = new FakeNotion();
    n.addPage(SUB, { type: "page_id", page_id: PAGE }, "Sub");
    const odd = ["unsupported", "new_thing"].map((type) => ({ type, [type]: {} }));
    n["append"](PAGE, [...odd, { type: "toggle", toggle: { rich_text: [text("Long")], children: [
      ...Array.from({ length: 120 }, (_, i) => para(`old ${i}`)), { type: "child_page", id: SUB, child_page: { title: "Sub" } }, odd[1]!,
    ] } }]);
    await file("p.md", "new");
    await n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] }));
    assert.equal(n.pages.get(SUB)!.in_trash, false);
    assert.deepEqual(n.outline(), ["unsupported", "new_thing", "toggle: Long", "  child_page: Sub", "  new_thing", "paragraph: new"]);
  });

  it("replaces every block of a page with more than 100", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, Array.from({ length: 150 }, (_, i) => para(`old ${i}`)));
    await file("p.md", "new");
    const { result } = await n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] }));
    assert.deepEqual(n.outline(), ["paragraph: new"]);
    assert.equal(JSON.parse(result).deletedBlocks, 150);
  });

  it("refuses an empty --from, whatever else is asked for", async () => {
    const n = new FakeNotion();
    await assert.rejects(n.run(() => pageUpdateCommand({ args: [PAGE, "--title", "T", "--from", ""] })));
    assert.deepEqual(n.writes(), []);
  });

  it("warns about a kept block once, not again for what stays", async () => {
    const n = withSubPages();
    const warnings: string[] = [];
    const previous = setMarkdownWarnHandler((message) => warnings.push(message));
    try {
      const { result } = await n.run(() => pageGetCommand({ args: [PAGE, "--format", "md"] }));
      await file("p.md", result);
      await n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] }));
      assert.equal(warnings.filter((message) => message.includes("synced_block")).length, 1);
      markdownToBlocks("![x](local.png)");
      assert.ok(warnings.at(-1)!.includes("local.png"), "warnings are on again afterwards");
    } finally {
      setMarkdownWarnHandler(previous);
    }
  });

  it("changes nothing, the title included, when it cannot look inside a block", async () => {
    const n = withSubPages();
    const toggle = n.children.get(PAGE)![1]!.id;
    n.fail = (_method, path) => (path === `/blocks/${toggle}/children` ? 403 : undefined);
    await file("p.md", "# New title\n\nfresh");
    await assert.rejects(n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] })));
    await file("s.md", `---\nnotion_id: ${PAGE}\n---\n\n# New title\n\nfresh\n`);
    await assert.rejects(n.run(() => pageSyncCommand({ args: ["s.md", "--force"] })));
    assert.deepEqual(n.writes(), []);
  });

  it("says what state the page is in when the removal is interrupted", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [para("one"), para("two"), para("three")]);
    let deletes = 0;
    n.fail = (method) => (method === "DELETE" && ++deletes === 2 ? 400 : undefined);
    await file("p.md", "fresh");
    await assert.rejects(n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] })), (err: NotionCliError) => {
      assert.match(err.message, /new content is on the page, but 2 of 3 old block\(s\) are still there/);
      return true;
    });
  });

  it("leaves the page alone when the new content is refused", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [para("precious")]);
    n.fail = (method, path) => (method === "PATCH" && path.endsWith("/children") ? 400 : undefined);
    await file("p.md", "fresh");
    await assert.rejects(n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] })), /original content is untouched/);
    assert.deepEqual(n.outline(), ["paragraph: precious"]);
  });

  it("warns about colour and underline, which Markdown cannot carry", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [{ type: "paragraph", paragraph: { color: "red_background", rich_text: [text("hot")] } }]);
    await file("p.md", "fresh");
    const { stderr } = await n.run(() => pageUpdateCommand({ args: [PAGE, "--from", "p.md"] }));
    assert.match(stderr, /lose text colour, highlight or underline in 1 block/);
  });
});

describe("page sync — the local file", () => {
  it("creates a page titled from the H1 of a CRLF file", async () => {
    const n = new FakeNotion();
    await file("crlf.md", "# Release notes\r\n\r\nBody\r\n");
    const { result } = await n.run(() => pageSyncCommand({ args: ["crlf.md", "--parent", PARENT] }));
    assert.ok(JSON.parse(result).createdId);
    assert.equal(n.calls.find((c) => c.method === "POST")!.body.properties.title[0].text.content, "Release notes");
    const written = await readFile("crlf.md", "utf8");
    assert.ok(written.endsWith("# Release notes\r\n\r\nBody\r\n"), "the body keeps its line endings");
    assert.equal(written.replace(/\r\n/g, "").includes("\n"), false, "no bare line feeds are mixed in");
  });

  it("reports no changes right after syncing a file that starts with blank lines", async () => {
    const n = new FakeNotion();
    await file("blank.md", "\n\n# Title\n\nBody\n");
    await n.run(() => pageSyncCommand({ args: ["blank.md", "--parent", PARENT] }));
    const { result } = await n.run(() => pageSyncCommand({ args: ["blank.md", "--dry-run"] }));
    assert.equal(JSON.parse(result).state, "UNCHANGED");
  });

  it("changes nothing in the front-matter but its own keys", async () => {
    const n = new FakeNotion();
    const own = "---\n# keep me\nversion: 1.10\nzip: 01234\ntags: [a,  b]\n---\n\n";
    await file("fm.md", `${own}Hello\n`);
    await n.run(() => pageSyncCommand({ args: ["fm.md", "--parent", PARENT] }));
    const first = await readFile("fm.md", "utf8");
    assert.ok(first.startsWith("---\n# keep me\nversion: 1.10\nzip: 01234\ntags: [a,  b]\nnotion_id: "), first);

    await writeFile("fm.md", first.replace("Hello", "Hello again"));
    await n.run(() => pageSyncCommand({ args: ["fm.md", "--force"] }));
    const second = await readFile("fm.md", "utf8");
    assert.equal(second.match(/notion_hash/g)!.length, 1, "the keys are updated in place, not repeated");
    assert.ok(second.startsWith("---\n# keep me\nversion: 1.10\nzip: 01234\ntags: [a,  b]\nnotion_id: "), second);
  });

  it("writes through a symlink and keeps the file's permissions", async () => {
    const n = new FakeNotion();
    await file("real.md", "Hello\n");
    await chmod("real.md", 0o600);
    await symlink("real.md", "link.md");
    await n.run(() => pageSyncCommand({ args: ["link.md", "--parent", PARENT] }));
    assert.ok((await lstat("link.md")).isSymbolicLink());
    assert.match(await readFile("real.md", "utf8"), /notion_id: /);
    if (process.platform !== "win32") assert.equal((await stat("real.md")).mode & 0o777, 0o600);
  });

  it("keeps the new page's id when a later request fails, and drops the old hash", async () => {
    const n = new FakeNotion();
    await file("long.md", Array.from({ length: 150 }, (_, i) => `Paragraph ${i}`).join("\n\n"));
    n.fail = (method, path) => (method === "PATCH" && path.endsWith("/children") ? 400 : undefined);
    await assert.rejects(n.run(() => pageSyncCommand({ args: ["long.md", "--parent", PARENT] })));
    const written = await readFile("long.md", "utf8");
    assert.match(written, /notion_id: /);
    assert.doesNotMatch(written, /notion_hash/);
  });
});

describe("database rows as Markdown files", () => {
  it("db row get output can be synced: it carries the hash and timestamp", async () => {
    const n = withRow();
    const { result } = await n.run(() => dbRowGetCommand({ args: [ROW, "--format", "md"] }));
    await file("row.md", result);
    const { result: again } = await n.run(() => pageSyncCommand({ args: ["row.md", "--dry-run"] }));
    assert.equal(JSON.parse(again).state, "UNCHANGED");
  });

  for (const command of ["sync", "update"] as const) {
    it(`page ${command} does not rename the row to its first heading`, async () => {
      const n = withRow();
      const { result } = await n.run(() => dbRowGetCommand({ args: [ROW, "--format", "md"] }));
      await file("row.md", result.replace("first item", "second item"));
      await n.run(() => command === "sync"
        ? pageSyncCommand({ args: ["row.md"] })
        : pageUpdateCommand({ args: [ROW, "--from", "row.md"] }));
      assert.equal(nameOf(n), "Weekly sync");
      assert.deepEqual(n.outline(ROW), ["heading_1: Agenda", "paragraph: second item"]);
    });
  }

  it("a plain file still names the row after its H1", async () => {
    const n = withRow();
    await file("plain.md", "# New name\n\nBody");
    await n.run(() => pageUpdateCommand({ args: [ROW, "--from", "plain.md"] }));
    assert.equal(nameOf(n), "New name");
  });

  it("shows every entry of a relation Notion returned only in part", async () => {
    const all = Array.from({ length: 28 }, (_, i) => ({ id: `rel-${i}` }));
    const n = withRow({ Links: { id: "ab%3Ac", type: "relation", relation: all.slice(0, 25), has_more: true, full: all } });
    for (const command of [pageGetCommand, dbRowGetCommand]) {
      n.pages.get(ROW)!.properties.Links = { id: "ab%3Ac", type: "relation", relation: all.slice(0, 25), has_more: true, full: all };
      const { result } = await n.run(() => command({ args: [ROW, "--format", "md"] }));
      assert.ok(result.includes("page:rel-27"), command.name);
    }
    assert.ok(n.calls.some((c) => c.path === `/pages/${ROW}/properties/ab%3Ac`), "the property id is encoded once");
    n.pages.get(ROW)!.properties.Links = { id: "ab%3Ac", type: "relation", relation: all.slice(0, 25), has_more: true, full: all };
    await n.run(() => pageDuplicateCommand({ args: [ROW] }));
    assert.equal(n.calls.find((c) => c.method === "POST")!.body.properties.Links.relation.length, 28, "page duplicate");
  });

  it("keeps the content of a toggleable H4", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [{ type: "heading_4", heading_4: { rich_text: [text("Details")], is_toggleable: true, children: [para("inside")] } }]);
    const { result } = await n.run(() => pageGetCommand({ args: [PAGE, "--format", "md"] }));
    assert.match(result, /inside/);
  });
});

describe("documents larger than one request", () => {
  const table = (rows: number): string =>
    ["| A | B |", "| --- | --- |", ...Array.from({ length: rows }, (_, i) => `| ${i} | x |`)].join("\n");

  it("page create writes a 250-row table in full", async () => {
    const n = new FakeNotion();
    await file("t.md", `Intro\n\n${table(250)}\n\nOutro`);
    const { result } = await n.run(() => pageCreateCommand({ args: ["--parent", PARENT, "--title", "T", "--from", "t.md"] }));
    const lines = n.outline(JSON.parse(result).id);
    assert.equal(lines.filter((l) => l.startsWith("  table_row")).length, 251);
    assert.equal(lines.at(-2), "  table_row: 249x");
    assert.equal(lines.at(-1), "paragraph: Outro");
  });

  it("page sync creates a page from a file too large for one request", async () => {
    const n = new FakeNotion();
    await file("big.md", `# Big\n\n${table(250)}\n`);
    const { result } = await n.run(() => pageSyncCommand({ args: ["big.md", "--parent", PARENT] }));
    assert.equal(n.outline(JSON.parse(result).createdId).length, 252);
    assert.match(await readFile("big.md", "utf8"), /notion_hash/);
  });

  it("one block over the request size limit", async () => {
    const n = new FakeNotion();
    await n.run(() => appendBlocksChunked(PAGE, [para("top", Array.from({ length: 100 }, () => para("日".repeat(2000))))]));
    assert.equal(n.outline().length, 101);
    for (const { body } of n.calls) if (body) assert.ok(Buffer.byteLength(JSON.stringify(body)) < 500_000);
  });

  it("writes blocks nested deeper than one request allows, in order", async () => {
    const n = new FakeNotion();
    await n.run(() => appendBlocksChunked(PAGE, [
      para("a", [para("b", [para("c", [para("d", [para("e")]), para("f")]), para("g")])]), para("h"),
    ]));
    assert.deepEqual(n.outline(), [
      "paragraph: a", "  paragraph: b", "    paragraph: c", "      paragraph: d", "        paragraph: e",
      "      paragraph: f", "    paragraph: g", "paragraph: h",
    ]);
  });

  it("columns, and tables inside them, below the level one request allows", async () => {
    const row = (cell: string) => ({ type: "table_row", table_row: { cells: [[text(cell)]] } });
    const table = { type: "table", table: { table_width: 1, children: [row("r1"), row("r2")] } };
    const columns = { type: "column_list", column_list: { children: [
      { type: "column", column: { children: [table, para("after table")] } },
      { type: "column", column: { children: [para("right")] } },
    ] } };
    const n = new FakeNotion();
    await n.run(() => appendBlocksChunked(PAGE, [columns, { type: "toggle", toggle: { rich_text: [text("t")], children: [para("first"), columns] } }]));
    const layout = [
      "column_list", "  column", "    table", "      table_row: r1", "      table_row: r2", "    paragraph: after table",
      "  column", "    paragraph: right",
    ];
    assert.deepEqual(n.outline(), [...layout, "toggle: t", "  paragraph: first", ...layout.map((line) => `  ${line}`)]);
  });

  it("a list item with 130 children, and more than 1000 blocks in all", async () => {
    const n = new FakeNotion();
    const item = ["- top", ...Array.from({ length: 130 }, (_, i) => `  - child ${i}`)];
    await file("wide.md", Array.from({ length: 10 }, () => item.join("\n")).join("\n"));
    await n.run(() => pageAppendCommand({ args: [PAGE, "--from", "wide.md"] }));
    const lines = n.outline();
    assert.equal(lines.length, 1310);
    assert.equal(lines[131], "bulleted_list_item: top");
    assert.equal(lines[130], "  bulleted_list_item: child 129");
  });

  it("one block that alone holds more than 1000", async () => {
    const n = new FakeNotion();
    const top = para("top", Array.from({ length: 12 }, (_, i) =>
      para(`mid ${i}`, Array.from({ length: 101 }, (_, k) => para(`leaf ${i}.${k}`)))));
    await n.run(() => appendBlocksChunked(PAGE, [top, para("after")]));
    const lines = n.outline().map((l) => l.trim().replace("paragraph: ", ""));
    const expected = ["top", ...Array.from({ length: 12 }, (_, i) =>
      [`mid ${i}`, ...Array.from({ length: 101 }, (_, k) => `leaf ${i}.${k}`)]).flat(), "after"];
    assert.deepEqual(lines, expected);
  });

  it("says how much was written when a later request fails", async () => {
    const n = new FakeNotion();
    let writes = 0;
    n.fail = (method) => (method === "PATCH" && ++writes === 2 ? 400 : undefined);
    await file("long.md", Array.from({ length: 150 }, (_, i) => `P${i}`).join("\n\n"));
    await assert.rejects(n.run(() => pageAppendCommand({ args: [PAGE, "--from", "long.md"] })), /100 of 150 top-level blocks were already written/);
  });
});

describe("page duplicate", () => {
  it("copies columns, tables, mentions and nesting", async () => {
    const n = new FakeNotion();
    const mention = {
      type: "mention", plain_text: "@Ann", href: null, annotations: {},
      mention: { type: "user", user: { object: "user", id: "u1", name: "Ann", person: { email: "a@b.co" } } },
    };
    n["append"](PAGE, [
      { type: "column_list", column_list: { children: [
        { type: "column", column: { children: [para("left", [para("deep", [para("deeper")])])] } },
        { type: "column", column: { children: [] } },
      ] } },
      { type: "table", table: { table_width: 1, merged_cells: [], children: [{ type: "table_row", table_row: { cells: [[mention]] } }] } },
      { type: "paragraph", paragraph: { rich_text: [mention] } },
      { type: "table_of_contents", table_of_contents: {} },
      { type: "link_to_page", link_to_page: { type: "page_id", page_id: PARENT } },
      { type: "code", code: { language: "json", rich_text: [text("x".repeat(5000))] } },
    ]);
    const { result } = await n.run(() => pageDuplicateCommand({ args: [PAGE] }));
    assert.deepEqual(n.outline(JSON.parse(result).id), n.outline(PAGE));
  });

  it("copies a row's writable properties, a text column named 'title' included", async () => {
    const n = withRow({
      title: { id: "t%3Ax", type: "rich_text", rich_text: [text("Dr")] },
      Owner: { id: "own", type: "people", people: [{ object: "user", id: "u1", name: "Ann" }] },
      Total: { id: "tot", type: "formula", formula: { type: "number", number: 4 } },
    });
    await n.run(() => pageDuplicateCommand({ args: [ROW] }));
    const { properties } = n.calls.find((c) => c.method === "POST" && c.path === "/pages")!.body;
    assert.equal(properties.Name.title[0].text.content, "Weekly sync (copy)");
    assert.equal(properties["t%3Ax"].rich_text[0].text.content, "Dr");
    assert.deepEqual(properties.Owner, { people: [{ id: "u1" }] });
    assert.equal("Total" in properties, false);
  });

  it("copies a row's files, relation, status and long text in the shape Notion accepts", async () => {
    const link = { type: "external", name: "a", external: { url: "https://x.y/a" } };
    const n = withRow({
      Files: { id: "f", type: "files", files: [link, { type: "file", name: "b", file: { url: "https://s3/b" } }] },
      Links: { id: "l", type: "relation", relation: [{ id: "r1" }], has_more: false },
      Status: { id: "s", type: "status", status: { id: "x", name: "Done" } },
      Long: { id: "g", type: "rich_text", rich_text: [text("x".repeat(3000))] },
    });
    const { stderr } = await n.run(() => pageDuplicateCommand({ args: [ROW] }));
    const { properties } = n.calls.find((c) => c.method === "POST" && c.path === "/pages")!.body;
    assert.deepEqual(properties.Files, { files: [link] });
    assert.match(stderr, /skipped 1 uploaded file/);
    assert.deepEqual(properties.Links, { relation: [{ id: "r1" }] });
    assert.equal(properties.Status.status.name, "Done");
    assert.deepEqual(properties.Long.rich_text.map((r: any) => r.text.content.length), [2000, 1000]);
  });

  it("finds the page around a sub-page that sits in a toggle", async () => {
    const n = withSubPages();
    const toggle = n.children.get(PAGE)![1]!;
    toggle.parent = { type: "page_id", page_id: PAGE };
    n.pages.get(SUB)!.parent = { type: "block_id", block_id: toggle.id };
    await n.run(() => pageDuplicateCommand({ args: [SUB] }));
    assert.deepEqual(n.calls.find((c) => c.method === "POST")!.body.parent, { page_id: PAGE });
  });
});

describe("page move, find-replace and block links", () => {
  it("moves into a database by its data source", async () => {
    const n = new FakeNotion();
    const { result } = await n.run(() => pageMoveCommand({ args: [PAGE, "--to", DB, "--dry-run"] }));
    assert.deepEqual(JSON.parse(result).body.parent, { type: "data_source_id", data_source_id: DS });
  });

  it("replaces 60 matches in one block and keeps a mention writable", async () => {
    const n = new FakeNotion();
    const mention = { type: "mention", plain_text: "@Ann", mention: { type: "user", user: { id: "u1", name: "Ann" } } };
    n["append"](PAGE, [{ type: "paragraph", paragraph: { rich_text: [text("cat dog ".repeat(60)), mention] } }]);
    const { result } = await n.run(() => pageFindReplaceCommand({ args: [PAGE, "--find", "cat", "--replace", "owl"] }));
    assert.equal(JSON.parse(result).matchCount, 60);
    const sent = n.calls.find((c) => c.method === "PATCH")!.body.paragraph.rich_text;
    assert.equal(sent.length, 2);
    assert.deepEqual(sent[1].mention, { type: "user", user: { id: "u1" } });
  });

  it("find-replace sends back every mention Notion accepts, and the text of the others", async () => {
    const n = new FakeNotion();
    const kinds = [
      { type: "custom_emoji", custom_emoji: { id: "e1", name: "parrot", url: "https://x.y/p.gif" } },
      { type: "template_mention", template_mention: { type: "template_mention_date", template_mention_date: "today" } },
      { type: "date", date: { start: "2026-01-02", end: null } },
      { type: "link_mention", link_mention: { href: "https://x.y", title: "X" } },
    ];
    const runs = kinds.map((mention) => ({ type: "mention", mention, plain_text: mention.type, href: mention.link_mention ? "https://x.y" : null }));
    n["append"](PAGE, [{ type: "paragraph", paragraph: { rich_text: [text("cat"), ...runs] } }]);
    await n.run(() => pageFindReplaceCommand({ args: [PAGE, "--find", "cat", "--replace", "owl"] }));
    const sent = n.calls.find((c) => c.method === "PATCH")!.body.paragraph.rich_text.slice(1);
    assert.deepEqual(sent.map((r: any) => r.mention ?? r.text), [
      { type: "custom_emoji", custom_emoji: { id: "e1" } }, kinds[1], kinds[2],
      { content: "link_mention", link: { url: "https://x.y" } },
    ]);
  });

  it("page duplicate writes a template's @today as text, which is all a copy can hold", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [{ type: "paragraph", paragraph: { rich_text: [
      { type: "mention", plain_text: "@Today", mention: { type: "template_mention", template_mention: { type: "template_mention_date", template_mention_date: "today" } } },
    ] } }]);
    const { result } = await n.run(() => pageDuplicateCommand({ args: [PAGE] }));
    assert.deepEqual(n.outline(JSON.parse(result).id), ["paragraph: @Today"]);
  });

  it("find-replace --dry-run counts the title and text and writes nothing", async () => {
    const n = new FakeNotion();
    n.pages.get(PAGE)!.properties.title.title = [text("cat")];
    n["append"](PAGE, [para("cat"), { type: "heading_4", heading_4: { rich_text: [text("cat")] } }]);
    const args = [PAGE, "--find", "cat", "--replace", "owl"];
    const { result } = await n.run(() => pageFindReplaceCommand({ args: [...args, "--dry-run"] }));
    assert.equal(JSON.parse(result).matchCount, 3);
    assert.deepEqual(n.writes(), []);
    await n.run(() => pageFindReplaceCommand({ args }));
    assert.deepEqual(n.outline(), ["paragraph: owl", "heading_4: owl"]);
  });

  it("find-replace splits text that grows over 2000 characters", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [para("cat")]);
    await n.run(() => pageFindReplaceCommand({ args: [PAGE, "--find", "cat", "--replace", "x".repeat(2500)] }));
    assert.deepEqual(n.calls.at(-1)!.body.paragraph.rich_text.map((r: any) => r.text.content.length), [2000, 500]);
  });

  it("page delete and page update with a preview link leave the page behind it alone", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [para("precious")]);
    n.addPage(SUB, { type: "page_id", page_id: PAGE }, "Previewed", [para("old")]);
    const link = `https://www.notion.so/ws/Outer-${PAGE.replace(/-/g, "")}?p=${SUB.replace(/-/g, "")}&pm=s`;
    await file("p.md", "new");
    await n.run(() => pageUpdateCommand({ args: [link, "--from", "p.md"] }));
    assert.deepEqual([n.outline(PAGE), n.outline(SUB)], [["paragraph: precious"], ["paragraph: new"]]);
    await n.run(() => pageDeleteCommand({ args: [link, "--yes"] }));
    assert.deepEqual([PAGE, SUB].map((id) => n.pages.get(id)!.in_trash), [false, true]);
  });

  it("a copied block link means the block in every block command", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [para("one"), para("two")]);
    const block = n.children.get(PAGE)![0]!.id;
    const link = `https://app.notion.com/p/Page-${PAGE.replace(/-/g, "")}#${block.replace(/-/g, "")}`;
    await file("p.md", "new");
    await n.run(() => blockGetCommand({ args: [link] }));
    await n.run(() => blockChildrenCommand({ args: [link] }));
    await n.run(() => blockUpdateCommand({ args: [link, "--prop-json", '{"paragraph":{}}'] }));
    await n.run(() => blockAppendCommand({ args: [link, "--from", "p.md"] }));
    assert.deepEqual(new Set(n.calls.map((c) => c.path.split("/")[2])), new Set([block]));
    await n.run(() => blockAppendCommand({ args: [PAGE, "--from", "p.md", "--after", link] }));
    assert.deepEqual(n.outline(), ["paragraph: one", "  paragraph: new", "paragraph: new", "paragraph: two"]);
  });

  it("says what had been changed when find-replace stops part-way", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [para("cat"), para("cat")]);
    let writes = 0;
    n.fail = (method) => (method === "PATCH" && ++writes === 2 ? 400 : undefined);
    await assert.rejects(n.run(() => pageFindReplaceCommand({ args: [PAGE, "--find", "cat", "--replace", "owl"] })), /1 block\(s\) were already changed/);
  });

  it("block delete with a copied block link deletes the block, not the page", async () => {
    const n = new FakeNotion();
    n["append"](PAGE, [para("goes"), para("stays")]);
    const block = n.children.get(PAGE)![0]!.id as string;
    const link = `https://app.notion.com/p/My-Page-${PAGE.replace(/-/g, "")}?pvs=4#${block.replace(/-/g, "")}`;
    await n.run(() => blockDeleteCommand({ args: [link, "--yes"] }));
    assert.deepEqual(n.writes(), [`DELETE /blocks/${block}`]);
    assert.deepEqual(n.outline(), ["paragraph: stays"]);
  });

  it("explains a parent it cannot reach", async () => {
    const n = new FakeNotion();
    await file("p.md", "text");
    for (const attempt of [
      () => pageCreateCommand({ args: ["--parent", SUB, "--title", "T", "--from", "p.md"] }),
      () => pageSyncCommand({ args: ["p.md", "--parent", SUB] }),
      () => pageAppendCommand({ args: [SUB, "--from", "p.md"] }),
    ]) {
      await assert.rejects(n.run(attempt), (err: NotionCliError) =>
        err.code === ErrorCode.NOT_FOUND && err.message.includes(SUB) && /Connections/.test(err.suggestions.join(" ")));
    }
  });

  it("page open opens Notion's own addresses and no others", { skip: process.platform === "win32" }, async () => {
    const PATH = process.env.PATH;
    for (const opener of ["open", "xdg-open"]) await writeFile(opener, "#!/bin/sh\n", { mode: 0o755 });
    process.env.PATH = dir;
    try {
      const n = new FakeNotion();
      const open = (url: string) => {
        n.pages.get(PAGE)!.url = url;
        return n.run(() => pageOpenCommand({ args: [PAGE] }));
      };
      for (const url of ["https://app.notion.com/p/x-1", "https://www.notion.so/x-1", "https://notion.so/x"]) {
        assert.equal((await open(url)).result, url);
      }
      for (const url of ["https://notion.com.evil.example/x", "https://evilnotion.so/x", "file:///etc/passwd", "https://notion.so/a\"b"]) {
        await assert.rejects(open(url), /Refusing to open/);
      }
    } finally {
      process.env.PATH = PATH;
    }
  });
});
