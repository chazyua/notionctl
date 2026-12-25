import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { authClearCommand, authDoctorCommand, authLoginCommand, authStatusCommand } from "../../src/commands/auth.js";
import { getConfigPath, saveToken } from "../../src/auth.js";
import type { CommandResult } from "../../src/commands/shared.js";
import { FakeNotion } from "../fake-notion.js";

const TOKEN = `ntn_${"a".repeat(44)}`;
const output = (r: CommandResult): string => (typeof r === "string" ? r : r.output);
const exitCode = (r: CommandResult): number => (typeof r === "string" ? 0 : r.exitCode);

describe("auth status, doctor and clear", () => {
  const { XDG_CONFIG_HOME, NOTION_TOKEN } = process.env;
  let home = "";
  before(async () => { home = await mkdtemp(join(tmpdir(), "nctl-auth-")); });
  after(async () => {
    for (const [key, value] of Object.entries({ XDG_CONFIG_HOME, NOTION_TOKEN })) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(home, { recursive: true, force: true });
  });
  beforeEach(async () => {
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.NOTION_TOKEN;
    await rm(getConfigPath(), { force: true });
  });

  const answering = (status: number): FakeNotion => {
    const n = new FakeNotion();
    n.fail = () => status;
    return n;
  };

  it("status exits 3 for a refused token and not for another failure", async () => {
    assert.equal(exitCode((await answering(401).run(() => authStatusCommand({ args: [] }))).result), 3);
    assert.notEqual(exitCode((await answering(400).run(() => authStatusCommand({ args: [] }))).result), 3);
  });

  it("status never prints a token that an error message quotes", async () => {
    const n = new FakeNotion();
    n.handle = () => [400, { message: `bad header Bearer ${TOKEN}` }];
    const { result } = await n.run(() => authStatusCommand({ args: [] }));
    assert.match(output(result), /bad header/);
    assert.doesNotMatch(output(result), /a{44}/);
  });

  it("doctor sends you to auth set only when the token is at fault", async () => {
    await saveToken(TOKEN);
    const table = { args: ["--format", "table"] };
    assert.match(output((await answering(401).run(() => authDoctorCommand(table))).result), /Run 'notionctl auth set'/);
    assert.doesNotMatch(output((await answering(400).run(() => authDoctorCommand(table))).result), /Run 'notionctl auth set'/);
  });

  it("doctor accepts a config file stricter than 0600", async () => {
    await saveToken(TOKEN);
    await chmod(getConfigPath(), 0o400);
    const { result } = await answering(400).run(() => authDoctorCommand({ args: ["--format", "json"] }));
    const check = JSON.parse(output(result)).checks.find((c: { check: string }) => c.check === "Config file permissions");
    assert.equal(check.status, "pass");
  });

  it("clear says so when nothing was stored", async () => {
    assert.equal(JSON.parse(await authClearCommand({ args: ["--yes"] })).cleared, false);
    await mkdir(dirname(getConfigPath()), { recursive: true });
    await writeFile(getConfigPath(), "{}");
    assert.equal(JSON.parse(await authClearCommand({ args: ["--yes"] })).cleared, true);
  });

  it("login refuses a port that is not a whole number", async () => {
    await assert.rejects(authLoginCommand({ args: ["--client-id", "x", "--client-secret", "y", "--port", "80.5"] }), /Invalid port/);
  });
});
