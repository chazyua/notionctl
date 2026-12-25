import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { dirname, resolve } from "node:path";

// Resolve the compiled bin entry relative to this test's dist location.
// dist/test/commands/dispatch.test.js → repo root is 3 dirs up.
const __dirname = dirname(fileURLToPath(import.meta.url));
const BIN = resolve(__dirname, "..", "..", "..", "bin", "notionctl.js");

interface RunResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

function runCli(args: string[], env: NodeJS.ProcessEnv = {}): Promise<RunResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn("node", [BIN, ...args], {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (c) => { stdout += c.toString(); });
    child.stderr.on("data", (c) => { stderr += c.toString(); });
    child.on("error", rejectPromise);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

describe("dispatch --help and --version flags", () => {
  it("notionctl --version prints version at position 0", async () => {
    const { code, stdout } = await runCli(["--version"]);
    assert.equal(code, 0);
    assert.match(stdout, /^notionctl \d/);
  });

  it("notionctl -v prints version at position 0", async () => {
    const { code, stdout } = await runCli(["-v"]);
    assert.equal(code, 0);
    assert.match(stdout, /^notionctl \d/);
  });

  it("notionctl --help prints help at position 0", async () => {
    const { code, stdout } = await runCli(["--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /notionctl/);
    assert.match(stdout, /Usage:/);
  });

  it("notionctl page --help prints help at position 1", async () => {
    const { code, stdout } = await runCli(["page", "--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /Usage:/);
  });

  it("notionctl page get --help prints help (post-verb strip)", async () => {
    const { code, stdout } = await runCli(["page", "get", "--help"]);
    assert.equal(code, 0);
    assert.match(stdout, /Usage:/);
  });

  it("buried -v does NOT hijack version — error surfaces from command layer", async () => {
    // `-v` appears as the value of --format here; the bounded head window
    // must NOT treat it as a global version flag. The command layer should
    // reach resolvePageId() and fail because 'abc' is not a valid id.
    const { code, stdout, stderr } = await runCli(["page", "get", "abc", "--format", "-v"]);
    assert.notEqual(code, 0, "expected failure, not version print");
    assert.doesNotMatch(stdout, /^notionctl \d/);
    assert.match(stderr + stdout, /Could not parse Notion ID/);
  });

  it("buried --help on `page find-replace` is still honored (docs discovery)", async () => {
    // Users expect help to appear any time --help follows a verb; we strip
    // it during dispatch. This is the intended UX, not a security concern.
    const { code, stdout } = await runCli([
      "page", "find-replace", "--help",
    ]);
    assert.equal(code, 0);
    assert.match(stdout, /Usage:/);
  });

  for (const args of [
    ["page", "get", "11111111111111111111111111111111", "--help"],
    ["db", "row", "get", "11111111111111111111111111111111", "--help"],
    ["api", "GET", "/users/me", "--help"],
    ["page", "find-replace", "11111111111111111111111111111111", "--find", "X", "--help"],
  ]) {
    it(`--help is honored past the head window: ${args.join(" ")}`, async () => {
      // A two-slot window dropped every help request further along, and these
      // died on "Flag --help requires a value" instead of printing anything.
      const { code, stdout } = await runCli(args);
      assert.equal(code, 0, stdout);
      assert.match(stdout, /Usage:/);
    });
  }

  it("--help as a flag's value does NOT hijack the command", async () => {
    // The case the window was added for: -h here is the value of --find.
    const { code, stdout } = await runCli([
      "page", "find-replace", "11111111111111111111111111111111",
      "--find", "-h", "--replace", "X",
    ], { NOTION_TOKEN: "ntn_notarealtokenatallxxxxxxxxxxxxxxxxxxxxxxxxxxxx" });
    assert.notEqual(code, 0, "expected the command to run and fail, not print help");
    assert.doesNotMatch(stdout, /Usage:/);
  });

  it("bare `notionctl page` (no verb) prints help, not 'Unknown verb: undefined'", async () => {
    const { code, stdout, stderr } = await runCli(["page"]);
    assert.equal(code, 0);
    assert.match(stdout, /Usage:/);
    assert.doesNotMatch(stderr, /Unknown verb: undefined/);
  });
});

describe("mistakes stop the command before anything is sent", () => {
  const ID = "1".repeat(32);
  const env = { NOTION_TOKEN: "ntn_notarealtoken", XDG_CONFIG_HOME: "/nonexistent-nctl" };
  const cases: Array<[string, string[], RegExp]> = [
    ["a mistyped flag", ["db", "query", ID, "--filters", "Status=Done"], /Unknown flag for 'db query': --filters/],
    ["a flag of another command", ["page", "create", "--parent", ID, "--title", "x", "--file", "notes.md"], /Unknown flag for 'page create': --file/],
    ["an unquoted comment", ["comment", "add", ID, "--text", "hello", "world"], /Unexpected argument: world/],
    ["several files", ["file", "upload", "a.png", "b.png"], /one file at a time, got 2/],
    ["an empty --parent for a file", ["file", "upload", "package.json", "--parent", ""], /Could not parse Notion ID/],
    ["an unknown verb", ["page", "fetch", ID], /Unknown page verb: fetch[^]*notionctl --help/],
    ["a mistyped flag of db row", ["db", "row", "update", ID, "--props", "Name=x"], /Unknown flag for 'db row update': --props[^]*--prop-json/],
    ["a flag before the command and text after --", ["--yes", "page", "get", "--", "--yes"], /Could not parse Notion ID or URL: --yes/],
  ];
  for (const [name, args, message] of cases) {
    it(name, async () => {
      const { code, stdout, stderr } = await runCli(args, env);
      assert.equal(code, 2, stdout);
      assert.match(stderr, message);
    });
  }

  it("global flags may come first, and the last --profile wins", async () => {
    const { stdout } = await runCli(["--format", "json", "--profile", "one", "auth", "list", "--profile", "two"], env);
    assert.doesNotThrow(() => JSON.parse(stdout), stdout);
    const { stderr } = await runCli(["--profile", "one", "user", "me", "--profile", "bad/name"], env);
    assert.match(stderr, /bad\/name/);
  });

  it("an empty NOTION_PROFILE means the default profile", async () => {
    const { code, stdout } = await runCli(["auth", "set", "--dry-run"], { ...env, NOTION_PROFILE: "" });
    assert.equal(code, 0);
    assert.match(JSON.parse(stdout).path, /[\\/]config\.json$/);
  });
});
