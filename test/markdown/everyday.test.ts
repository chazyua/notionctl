/**
 * Markdown people and other tools really write, and what it has to become.
 * Each block is shown as `type: text`, with *bold*-style marks as B/I/S/C.
 */
import { describe, it, afterEach } from "node:test";
import assert from "node:assert/strict";
import { markdownToBlocks, blocksToMarkdown } from "../../src/markdown/index.js";
import { setMarkdownWarnHandler } from "../../src/markdown/write.js";
import { setTokenizerWarnHandler } from "../../src/markdown/tokenizer.js";
import { para, text } from "../fake-notion.js";

/* eslint-disable @typescript-eslint/no-explicit-any */
const runs = (list: any[]): string => (list ?? []).map((r) => {
  const a = r.annotations ?? {};
  const marks = [a.bold && "B", a.italic && "I", a.strikethrough && "S", a.code && "C"].filter(Boolean).join("");
  const link = r.text?.link?.url;
  return marks || link ? `[${r.plain_text}]${marks}${link ? `<${link}>` : ""}` : r.plain_text;
}).join("");
const show = (blocks: any[], depth = 0): string[] => blocks.flatMap((b) => {
  const data = b[b.type];
  const label = data.cells ? data.cells.map(runs).join(" | ") : runs(data.rich_text);
  return [`${"  ".repeat(depth)}${b.type}${label ? `: ${label}` : ""}`, ...show(data.children ?? [], depth + 1)];
});
const read = (md: string): string[] => show(markdownToBlocks(md));

describe("characters that only look like emphasis", () => {
  const literal = [
    "Match files with src/**/*.ts and lib/**/*.js",
    "We use 2 ** 8 = 256 values",
    "The _next/ folder and node_modules",
    "Takes *args and **kwargs",
    "https://example.com/_static/app.js",
    "Size is 2*3",
    "Prices from $5 * $10",
    "a ~~b",
    "snake_case_name and other_name",
    "*.md, *.txt",
    "costs ~5 USD, see ~/Dev/projects and foo~bar",
    "a ~~~~ b ~ c",
    "2*(a+b)*3",
    "x*[0]*y",
    "O(n*(n+1)) and m*(k-1)",
  ];
  for (const line of literal) it(line, () => assert.deepEqual(read(line), [`paragraph: ${line}`]));

  it("one stray marker does not format the rest of the line", () => {
    assert.deepEqual(read("Grid is 2*3, see **notes** and *this*"), ["paragraph: Grid is 2*3, see [notes]B and [this]I"]);
  });
});

describe("emphasis and links", () => {
  const cases: Array<[string, string]> = [
    ["__bold__ and _it_", "[bold]B and [it]I"],
    ["これは*重要*です", "これは[重要]Iです"],
    ["and *(optional)* or *\"quoted\"*", "and [(optional)]I or [\"quoted\"]I"],
    ["Run [`npm test`](https://e.com/ci)", "Run [npm test]C<https://e.com/ci>"],
    ["[**the docs**](https://e.com)", "[the docs]B<https://e.com>"],
    ["[![Build](https://e.com/b.svg)](https://e.com/ci) ok", "[Build]<https://e.com/ci> ok"],
    ["[here](http://<host>:8080)", "here"],
    ["a** **b", "a[ ]Bb"],
    ["~~gone~~ ~5", "[gone]S ~5"],
    ["Title [](#title)", "Title "],
  ];
  for (const [md, expected] of cases) it(md, () => assert.deepEqual(read(md), [`paragraph: ${expected}`]));
});

describe("tables", () => {
  const table = ["table", "  table_row: Name | Value", "  table_row: a | 1"];
  for (const [name, md] of [
    ["short separator", "|Name|Value|\n|--|--|\n|a|1|"],
    ["one dash", "| Name | Value |\n| - | - |\n| a | 1 |"],
    ["aligned", "| Name | Value |\n|:-:|--:|\n| a | 1 |"],
    ["no outer pipes", "Name | Value\n--- | ---\na | 1"],
  ] as const) it(name, () => assert.deepEqual(read(md), table));

  it("directly under a paragraph", () => {
    assert.deepEqual(read("Intro:\n| Name | Value |\n| --- | --- |\n| a | 1 |"), ["paragraph: Intro:", ...table]);
  });
  it("a stray backtick stays in its own cell", () => {
    assert.deepEqual(read("| Name | Value |\n| --- | --- |\n| a` | 1 |").at(-1), "  table_row: a` | 1");
  });
  it("a sentence with a pipe is not a table", () => {
    assert.deepEqual(read("this | that\n\nnext"), ["paragraph: this | that", "paragraph: next"]);
    assert.deepEqual(read("a | b | c\n--- | ---").some((line) => line.startsWith("table")), false, "a separator for another number of columns");
  });
});

describe("lists, dividers and toggles", () => {
  it("1) numbers", () => assert.deepEqual(read("1) one\n2) two"), ["numbered_list_item: one", "numbered_list_item: two"]));
  it("a wrapped sentence that breaks before a number and a bracket", () => {
    assert.deepEqual(read("added in migration\n0035) on each\n\n- see issue\n  42) for more"), [
      "paragraph: added in migration\n0035) on each", "bulleted_list_item: see issue 42) for more",
    ]);
    assert.deepEqual(read("Steps:\n1) one\n2) two"), ["paragraph: Steps:", "numbered_list_item: one", "numbered_list_item: two"]);
  });
  it("<details> mentioned in a list item does not swallow what follows", () => {
    assert.deepEqual(read("- item\n  <details> tags are supported.\n- next\n\n## Section").slice(-2), ["bulleted_list_item: next", "heading_2: Section"]);
  });
  it("* [ ] and + [x] to-dos", () => assert.deepEqual(read("* [ ] a\n+ [x] b"), ["to_do: a", "to_do: b"]));
  it("spaced dividers", () => assert.deepEqual(read("* * *\n\n- - -"), ["divider", "divider"]));
  it("a spaced divider ends the list above it", () => assert.deepEqual(read("- a\n* * *\n- b"), ["bulleted_list_item: a", "divider", "bulleted_list_item: b"]));
  it("a bullet that says --- stays a bullet", () => assert.deepEqual(read("- ---"), ["bulleted_list_item: ---"]));
  it("<details open>", () => {
    assert.deepEqual(read("<details open><summary>S</summary>\n\nbody\n\n</details>"), ["toggle: S", "  paragraph: body"]);
  });
  it("a toggle in a list item keeps its own list, and code its indentation", () => {
    const md = "1. a\n\n  <details><summary>More</summary>\n\n  - hidden\n\n  ```python\n  if x:\n\n    y()\n  ```\n\n  </details>\n2. b";
    assert.deepEqual(read(md), [
      "numbered_list_item: a", "  toggle: More", "    bulleted_list_item: hidden", "    code: if x:\n\n  y()",
      "numbered_list_item: b",
    ]);
  });
  it("an unknown [!word] is a quote with its text intact", () => {
    assert.deepEqual(read("> [!INFO] Title\n> body"), ["quote: [!INFO] Title\nbody"]);
  });
  it(">[!NOTE] without a space is a callout", () => assert.deepEqual(read(">[!NOTE]\n>hi"), ["callout: hi"]));
});

describe("code blocks", () => {
  for (const [info, language] of [
    ["tsx", "typescript"], ["jsonc", "json"], ["console", "shell"], ['js title="a.js"', "javascript"],
    ["python {3}", "python"], ["visual basic", "visual basic"], ["nonsense", "plain text"],
  ]) {
    it(info!, () => assert.equal((markdownToBlocks("```" + info + "\nx\n```")[0] as any).code.language, language));
  }
  it("over 2000 characters", () => {
    const block = markdownToBlocks("```\n" + "x".repeat(5000) + "\n```")[0] as any;
    assert.deepEqual(block.code.rich_text.map((r: any) => r.text.content.length), [2000, 2000, 1000]);
  });
});

describe("more formatting changes than one block may hold", () => {
  const md = Array.from({ length: 130 }, (_, i) => `**b${i}** p`).join(" ");
  it("a paragraph continues in the next", () => {
    const blocks = markdownToBlocks(md) as any[];
    assert.deepEqual(blocks.map((b) => b.paragraph.rich_text.length), [100, 100, 60]);
  });
  it("a list item keeps all its text and says what it lost", () => {
    const warnings: string[] = [];
    setTokenizerWarnHandler((m) => warnings.push(m));
    try {
      const [item] = markdownToBlocks(`- ${md}`) as any[];
      assert.ok(item.bulleted_list_item.rich_text.length <= 100);
      assert.ok(item.bulleted_list_item.rich_text.map((r: any) => r.plain_text).join("").endsWith("b129 p"));
      assert.match(warnings.join(), /Notion allows 100/);
    } finally {
      setTokenizerWarnHandler(null);
    }
  });
});

describe("what `page get` writes comes back the same", () => {
  afterEach(() => setMarkdownWarnHandler(null));
  const same = (name: string, blocks: any[]): void => void it(name, () => {
    const withKids = (list: any[]): any[] => list.map((b) => {
      const { children = [], ...data } = b[b.type];
      return { ...b, id: "x", has_children: children.length > 0, [b.type]: data, _children: withKids(children) };
    });
    assert.deepEqual(read(blocksToMarkdown(withKids(blocks) as any)), show(blocks));
  });
  same("heading_4, plain and toggleable", [
    { type: "heading_4", heading_4: { rich_text: [text("Deep")], is_toggleable: false } },
    { type: "heading_4", heading_4: { rich_text: [text("Open")], is_toggleable: true, children: [para("inside")] } },
  ]);
  same("table of contents and breadcrumb", [
    { type: "table_of_contents", table_of_contents: {} }, { type: "breadcrumb", breadcrumb: {} },
  ]);
  same("text with asterisks next to italics", [
    { type: "paragraph", paragraph: { rich_text: [text("2*3 and *.md, "), text("it", { italic: true }), text(" 4*5")] } },
  ]);

  it("audio from a URL", () => {
    const md = blocksToMarkdown([{ id: "x", type: "audio", audio: { type: "external", external: { url: "https://e.com/a.mp3" }, caption: [] } }] as any);
    const [block] = markdownToBlocks(md) as any[];
    assert.equal(block.type, "audio");
    assert.equal(block.audio.external.url, "https://e.com/a.mp3");
  });

  it("an image that is not on the web is reported, not dropped silently", () => {
    const warnings: string[] = [];
    setMarkdownWarnHandler((m) => warnings.push(m));
    assert.deepEqual(read("![Diagram](./img/d.png)"), []);
    assert.match(warnings.join(), /'\.\/img\/d\.png' was left out/);
  });
});
