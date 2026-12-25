/** Database commands against an in-memory Notion. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { writeFile, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  dbCreateCommand, dbQueryCommand, dbRowCreateCommand, dbRowUpdateCommand, dbSchemaCommand, dbUpdateCommand, parseSimpleFilter,
} from "../../src/commands/db.js";
import { NotionCliError, ErrorCode } from "../../src/errors.js";
import { FakeNotion, DB, DS, PARENT } from "../fake-notion.js";

const SCHEMA = {
  Name: { id: "title", type: "title" },
  title: { id: "t%3Ax", type: "rich_text" },
  Status: { id: "st", type: "status" },
  Tags: { id: "tg", type: "multi_select" },
  Links: { id: "ln", type: "relation" },
} as const;
const fake = (): FakeNotion => {
  const n = new FakeNotion();
  n.schema = structuredClone(SCHEMA);
  return n;
};
const is = (code: string, message: RegExp) => (err: NotionCliError): boolean => {
  assert.equal(err.code, code);
  assert.match(err.message, message);
  return true;
};

describe("db query filters", () => {
  const schema = SCHEMA as unknown as Parameters<typeof parseSimpleFilter>[1];

  for (const expr of ["Status=", "Name=", "title=", "Tags=", "Status=\"\""]) {
    it(`refuses ${expr} rather than returning every row`, () => {
      assert.throws(() => parseSimpleFilter(expr, schema), is(ErrorCode.USAGE, /needs a value/));
    });
  }

  it("takes a quoted value for its content", () => {
    assert.deepEqual(parseSimpleFilter('Status="In progress"', schema), { property: "Status", status: { equals: "In progress" } });
  });

  it("keeps apostrophes in a multi_select filter", () => {
    assert.deepEqual(parseSimpleFilter("Tags=Bob's, Ann's", schema), {
      and: ["Bob's", "Ann's"].map((contains) => ({ property: "Tags", multi_select: { contains } })),
    });
  });

  it("refuses an empty --filter-json", async () => {
    await assert.rejects(fake().run(() => dbQueryCommand({ args: [DB, "--filter-json", ""] })), is(ErrorCode.USAGE, /not valid JSON/));
  });
});

describe("db commands take a data source id", () => {
  it("db schema and db query read it directly", async () => {
    const n = fake();
    const { result } = await n.run(() => dbSchemaCommand({ args: [DS, "--format", "json"] }));
    assert.deepEqual(Object.keys(JSON.parse(result)), Object.keys(SCHEMA));
    await n.run(() => dbQueryCommand({ args: [DS] }));
    assert.ok(n.calls.some((c) => c.path === `/data_sources/${DS}/query`));
  });

  it("db update sends the title to the database it belongs to", async () => {
    const n = fake();
    await n.run(() => dbUpdateCommand({ args: [DS, "--title", "New"] }));
    assert.deepEqual(n.writes(), [`PATCH /databases/${DB}`]);
  });
});

describe("db query output", () => {
  it("lists every relation, and quotes items that would read back differently", async () => {
    const n = fake();
    const all = Array.from({ length: 27 }, (_, i) => ({ id: `r${i}` }));
    const row = n.addPage("77777777-7777-7777-7777-777777777777", { type: "data_source_id", database_id: DB }, "");
    row.properties = {
      Links: { id: "ln", type: "relation", relation: all.slice(0, 25), has_more: true, full: all },
      Tags: { id: "tg", type: "multi_select", multi_select: [{ name: "'90s" }, { name: "[WIP]" }, { name: "a, b" }, { name: "Bob's" }] },
    };
    n.rows = [row];
    const { result } = await n.run(() => dbQueryCommand({ args: [DB, "--format", "csv"] }));
    assert.ok(result.includes("page:r26"));
    assert.ok(result.includes(`"""'90s"", ""[WIP]"", ""a, b"", Bob's"`), result);
  });
});

describe("db update checks the columns it is asked to change", () => {
  it("refuses --add-prop for a column that exists", async () => {
    const n = fake();
    await assert.rejects(n.run(() => dbUpdateCommand({ args: [DB, "--add-prop", "Status=number"] })), is(ErrorCode.INVALID_PROPERTY, /'Status' already exists/));
    assert.deepEqual(n.writes(), []);
  });

  for (const args of [["--remove-prop", "Stats", "--yes"], ["--rename-prop", "Stats=State"]]) {
    it(`refuses ${args[0]} for a column that does not, before changing the title`, async () => {
      const n = fake();
      await assert.rejects(n.run(() => dbUpdateCommand({ args: [DB, "--title", "New", ...args] })), is(ErrorCode.INVALID_PROPERTY, /no column 'Stats'/));
      assert.deepEqual(n.writes(), []);
    });
  }
});

it("db update renames a text column called 'title', not the title column", async () => {
  const n = fake();
  await n.run(() => dbUpdateCommand({ args: [DB, "--rename-prop", "title=Subtitle"] }));
  assert.deepEqual(n.calls.at(-1)!.body.properties, { "t%3Ax": { name: "Subtitle" } });
});

it("a database link with a row open in it still means the database", async () => {
  const link = `https://www.notion.so/ws/${DB.replace(/-/g, "")}?v=${"3".repeat(32)}&p=${"6".repeat(32)}&pm=s`;
  const n = fake();
  await n.run(() => dbSchemaCommand({ args: [link] }));
  await n.run(() => dbQueryCommand({ args: [link] }));
  await n.run(() => dbUpdateCommand({ args: [link, "--title", "T"] }));
  await n.run(() => dbRowCreateCommand({ args: [link, "--prop", "Name=x"] }));
  assert.ok(n.calls.every((c) => !c.path.includes("6666")), "the row was not touched");
});

describe("db row create / update", () => {
  it("writes a text column named 'title' without renaming the row", async () => {
    const n = fake();
    const { result } = await n.run(() => dbRowCreateCommand({ args: [DB, "--prop", "Name=Ann", "--prop", "title=Dr"] }));
    const { parent, properties } = n.calls.find((c) => c.method === "POST")!.body;
    assert.deepEqual(parent, { type: "data_source_id", data_source_id: DS });
    assert.equal(properties.Name.title[0].text.content, "Ann");
    assert.equal(properties["t%3Ax"].rich_text[0].text.content, "Dr");

    await n.run(() => dbRowUpdateCommand({ args: [JSON.parse(result).id, "--prop", "title=Prof"] }));
    assert.deepEqual(Object.keys(n.calls.at(-1)!.body.properties), ["t%3Ax"]);
  });

  it("reads the columns of the data source the row is in, not the first one", async () => {
    const OTHER = "88888888-8888-8888-8888-888888888888";
    const ROW = "66666666-6666-6666-6666-666666666666";
    const n = fake();
    n.addPage(ROW, { type: "data_source_id", data_source_id: OTHER, database_id: DB }, "Row");
    const handle = n.handle.bind(n);
    n.handle = (method, path, query, body) => (path === `/data_sources/${OTHER}`
      ? [200, { id: OTHER, properties: { Score: { id: "sc", type: "number" } } }]
      : handle(method, path, query, body));
    await n.run(() => dbRowUpdateCommand({ args: [ROW, "--prop", "Score=5"] }));
    assert.deepEqual(n.calls.at(-1)!.body.properties, { Score: { number: 5 } });
  });

  it("refuses an empty --prop-json or --schema-json", async () => {
    const n = fake();
    await assert.rejects(n.run(() => dbRowCreateCommand({ args: [DB, "--prop", "Name=x", "--prop-json", ""] })), is(ErrorCode.USAGE, /--prop-json/));
    await assert.rejects(n.run(() => dbCreateCommand({ args: ["--parent", PARENT, "--title", "x", "--schema-json", ""] })), is(ErrorCode.USAGE, /--schema-json/));
    assert.deepEqual(n.writes(), []);
  });

  it("creates a row whose body needs several requests", async () => {
    const dir = await mkdtemp(join(tmpdir(), "nctl-row-"));
    try {
      const path = join(dir, "body.md");
      await writeFile(path, ["| A |", "| --- |", ...Array.from({ length: 140 }, (_, i) => `| ${i} |`)].join("\n"));
      const n = fake();
      const { result } = await n.run(() => dbRowCreateCommand({ args: [DB, "--prop", "Name=Big", "--from", path] }));
      assert.equal(n.outline(JSON.parse(result).id).length, 142);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("refuses an empty --from instead of creating a row without its content", async () => {
    const n = fake();
    await assert.rejects(n.run(() => dbRowCreateCommand({ args: [DB, "--prop", "Name=x", "--from", ""] })), is(ErrorCode.USAGE, /not found/));
    assert.deepEqual(n.writes(), []);
  });
});

