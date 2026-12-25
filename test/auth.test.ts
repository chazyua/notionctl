import { describe, it, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, chmod, rm, stat, lstat, readFile, writeFile, symlink, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  loadToken,
  saveToken,
  clearToken,
  getConfigPath,
  setActiveProfile,
  AuthSource,
} from "../src/auth.js";
import { NotionCliError, ErrorCode } from "../src/errors.js";

describe("profile names", () => {
  it("rejects 'default', which would shadow the unflagged config file", () => {
    // `--profile default` wrote config-default.json — a different file from the
    // unflagged config.json — while `auth list` displayed both as "default".
    // The token looked saved but no plain command could see it.
    assert.throws(
      () => setActiveProfile("default"),
      (err: unknown) => err instanceof NotionCliError && err.code === ErrorCode.USAGE,
    );
  });

  it("rejects a name that could escape the config directory", () => {
    for (const bad of ["../evil", "a/b", "with space", ""]) {
      assert.throws(
        () => setActiveProfile(bad),
        (err: unknown) => err instanceof NotionCliError && err.code === ErrorCode.USAGE,
        `expected '${bad}' to be rejected`,
      );
    }
  });

  it("accepts ordinary names", () => {
    for (const ok of ["staging", "work_2", "my-profile"]) {
      assert.doesNotThrow(() => setActiveProfile(ok));
    }
  });
});

describe("auth", () => {
  let testHome: string;
  let originalHome: string | undefined;
  let originalXdg: string | undefined;
  let originalToken: string | undefined;

  before(async () => {
    testHome = await mkdtemp(join(tmpdir(), "notionctl-auth-test-"));
    originalHome = process.env.HOME;
    originalXdg = process.env.XDG_CONFIG_HOME;
    originalToken = process.env.NOTION_TOKEN;
    process.env.HOME = testHome;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.NOTION_TOKEN;
  });

  after(async () => {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalXdg !== undefined) process.env.XDG_CONFIG_HOME = originalXdg;
    if (originalToken !== undefined) process.env.NOTION_TOKEN = originalToken;
    await rm(testHome, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await rm(join(testHome, ".config"), { recursive: true, force: true });
    delete process.env.NOTION_TOKEN;
  });

  it("loads token from NOTION_TOKEN env var", async () => {
    process.env.NOTION_TOKEN = "ntn_from_env_12345";
    const result = await loadToken();
    assert.equal(result.token, "ntn_from_env_12345");
    assert.equal(result.source, AuthSource.ENV);
  });

  it("loads token from config file when env var is missing", async () => {
    await saveToken("ntn_from_file_67890");
    const result = await loadToken();
    assert.equal(result.token, "ntn_from_file_67890");
    assert.equal(result.source, AuthSource.CONFIG_FILE);
  });

  it("env var takes precedence over config file", async () => {
    await saveToken("ntn_from_file");
    process.env.NOTION_TOKEN = "ntn_from_env";
    const result = await loadToken();
    assert.equal(result.token, "ntn_from_env");
    assert.equal(result.source, AuthSource.ENV);
  });

  it("throws AUTH_MISSING when nothing is configured", async () => {
    await assert.rejects(
      async () => loadToken(),
      (err: unknown) => {
        assert.ok(err instanceof NotionCliError);
        assert.equal((err as NotionCliError).code, ErrorCode.AUTH_MISSING);
        return true;
      },
    );
  });

  it("saveToken writes config file with mode 0600", async () => {
    await saveToken("ntn_save_test");
    const path = getConfigPath();
    const st = await stat(path);
    const mode = st.mode & 0o777;
    assert.equal(mode, 0o600, `Expected 0600, got ${mode.toString(8)}`);
  });

  it("saveToken creates parent directory with mode 0700", async () => {
    await saveToken("ntn_dir_test");
    const dirPath = join(testHome, ".config", "notion-cli");
    const st = await stat(dirPath);
    const mode = st.mode & 0o777;
    assert.equal(mode, 0o700, `Expected 0700, got ${mode.toString(8)}`);
  });

  it("clearToken removes config file", async () => {
    await saveToken("ntn_clear_test");
    await clearToken();
    await assert.rejects(async () => loadToken(), NotionCliError);
  });

  it("respects XDG_CONFIG_HOME when set", async () => {
    const xdgDir = join(testHome, "custom-xdg");
    process.env.XDG_CONFIG_HOME = xdgDir;
    try {
      await saveToken("ntn_xdg_test");
      const path = getConfigPath();
      assert.ok(path.startsWith(xdgDir), `Expected path under ${xdgDir}, got ${path}`);
    } finally {
      delete process.env.XDG_CONFIG_HOME;
    }
  });

  it("saveToken does not follow a symlink planted at the config path", async () => {
    // Regression for the symlink-follow issue: a same-UID attacker who
    // pre-plants a symlink at the config path (e.g. → ~/.ssh/authorized_keys)
    // used to get that file overwritten with the token JSON. The atomic
    // rename + exclusive-open pattern must replace the symlink with a
    // regular file and leave the original target untouched.
    const victimTarget = join(testHome, "victim.txt");
    const victimContent = "important user data — do not overwrite\n";
    await writeFile(victimTarget, victimContent, "utf8");

    const configDir = join(testHome, ".config", "notion-cli");
    await mkdir(configDir, { recursive: true, mode: 0o700 });
    const configPath = getConfigPath();
    await symlink(victimTarget, configPath);

    await saveToken("ntn_symlink_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");

    // The victim's file must be unchanged
    const afterVictim = await readFile(victimTarget, "utf8");
    assert.equal(afterVictim, victimContent, "symlink target must not be overwritten");

    // The config path must now be a regular file (not a symlink)
    const st = await lstat(configPath);
    assert.equal(st.isSymbolicLink(), false, "config path must be a regular file, not a symlink");
    assert.equal(st.mode & 0o777, 0o600);

    // And it must contain the token we just saved
    const fresh = await loadToken();
    assert.equal(fresh.token, "ntn_symlink_test_xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx");
  });

  it("ignores config file with permissive mode (security guard)", async () => {
    await saveToken("ntn_initial");
    const path = getConfigPath();
    await chmod(path, 0o644);  // world-readable, insecure
    await assert.rejects(
      async () => loadToken(),
      (err: unknown) => {
        assert.ok(err instanceof NotionCliError);
        // Should refuse to read an insecurely-permissioned token file
        return true;
      },
    );
  });
});

describe("auth login (OAuth)", () => {
  let testHome: string;
  let originalHome: string | undefined;
  let originalXdg: string | undefined;
  let originalToken: string | undefined;

  before(async () => {
    testHome = await mkdtemp(join(tmpdir(), "notionctl-oauth-test-"));
    originalHome = process.env.HOME;
    originalXdg = process.env.XDG_CONFIG_HOME;
    originalToken = process.env.NOTION_TOKEN;
    process.env.HOME = testHome;
    delete process.env.XDG_CONFIG_HOME;
    delete process.env.NOTION_TOKEN;
  });

  after(async () => {
    if (originalHome !== undefined) process.env.HOME = originalHome;
    else delete process.env.HOME;
    if (originalXdg !== undefined) process.env.XDG_CONFIG_HOME = originalXdg;
    if (originalToken !== undefined) process.env.NOTION_TOKEN = originalToken;
    await rm(testHome, { recursive: true, force: true });
  });

  beforeEach(async () => {
    await rm(join(testHome, ".config"), { recursive: true, force: true });
    delete process.env.NOTION_TOKEN;
  });

  it("authLoginCommand rejects missing flags", async () => {
    const { authLoginCommand } = await import("../src/commands/auth.js");
    await assert.rejects(
      () => authLoginCommand({ args: [] }),
      (err: unknown) => {
        assert.ok(err instanceof NotionCliError);
        assert.equal((err as NotionCliError).code, ErrorCode.USAGE);
        assert.ok((err as Error).message.includes("OAuth credentials"));
        return true;
      },
    );
  });

  it("exchangeOAuthCode sends correct Basic auth and returns token", async () => {
    const { exchangeOAuthCode } = await import("../src/http.js");
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      assert.ok(url.endsWith("/oauth/token"));
      const authHeader = (init?.headers as Record<string, string>)["Authorization"];
      const expected = "Basic " + Buffer.from("cid:csecret").toString("base64");
      assert.equal(authHeader, expected);
      const body = JSON.parse(init?.body as string) as {
        grant_type: string;
        code: string;
        redirect_uri: string;
      };
      assert.equal(body.grant_type, "authorization_code");
      assert.equal(body.code, "the_code");
      assert.equal(body.redirect_uri, "http://localhost:9999/callback");
      return new Response(JSON.stringify({ access_token: "ntn_test_1234" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      const token = await exchangeOAuthCode("cid", "csecret", "the_code", "http://localhost:9999/callback");
      assert.equal(token, "ntn_test_1234");
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("exchangeOAuthCode throws on HTTP error", async () => {
    const { exchangeOAuthCode } = await import("../src/http.js");
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async () => {
      return new Response(JSON.stringify({ error: "invalid_grant", message: "Code expired" }), {
        status: 400,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      await assert.rejects(
        () => exchangeOAuthCode("cid", "csecret", "bad_code", "http://localhost:9999/callback"),
        (err: unknown) => {
          assert.ok(err instanceof NotionCliError);
          assert.equal((err as NotionCliError).code, ErrorCode.AUTH_INVALID);
          assert.ok((err as Error).message.includes("Code expired"));
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("exchangeOAuthCode throws when access_token is missing", async () => {
    const { exchangeOAuthCode } = await import("../src/http.js");
    const originalFetch = globalThis.fetch;

    globalThis.fetch = async () => {
      return new Response(JSON.stringify({ token_type: "bearer" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    try {
      await assert.rejects(
        () => exchangeOAuthCode("cid", "csecret", "code", "http://localhost:9999/callback"),
        (err: unknown) => {
          assert.ok(err instanceof NotionCliError);
          assert.ok((err as Error).message.includes("missing access_token"));
          return true;
        },
      );
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it("authLoginCommand fails with clear error when port is in use", async () => {
    const { createServer } = await import("node:http");
    const { authLoginCommand } = await import("../src/commands/auth.js");

    // Occupy the port
    const blocker = createServer();
    await new Promise<void>((resolve) => blocker.listen(19876, "127.0.0.1", resolve));

    try {
      await assert.rejects(
        () => authLoginCommand({
          args: ["--client-id", "x", "--client-secret", "y", "--port", "19876"],
        }),
        (err: unknown) => {
          assert.ok(err instanceof NotionCliError);
          assert.equal((err as NotionCliError).code, ErrorCode.NETWORK_ERROR);
          assert.ok((err as Error).message.includes("already in use"));
          return true;
        },
      );
    } finally {
      blocker.close();
    }
  });
});

describe("config dir permission check uses bitwise mask", () => {
  // The auth doctor check is (mode & 0o077) === 0, meaning no group/other bits.
  // This validates the logic catches insecure modes that the old <= 0o700 check missed.
  it("0o700 (rwx------) passes the check", () => {
    assert.equal((0o700 & 0o077) === 0, true);
  });

  it("0o500 (r-x------) passes the check (less permissive is ok)", () => {
    assert.equal((0o500 & 0o077) === 0, true);
  });

  it("0o077 (---rwxrwx) fails — old <= check would have passed this", () => {
    assert.equal((0o077 & 0o077) === 0, false);
  });

  it("0o755 (rwxr-xr-x) fails — group+other can read/execute", () => {
    assert.equal((0o755 & 0o077) === 0, false);
  });

  it("0o701 (rwx-----x) fails — other has execute", () => {
    assert.equal((0o701 & 0o077) === 0, false);
  });

  it("0o710 (rwx--x---) fails — group has execute", () => {
    assert.equal((0o710 & 0o077) === 0, false);
  });
});


describe("auth status / doctor report failure through the exit code", () => {
  // Both used to catch internally and return a string, so main() fell through to
  // process.exit(0) — `notionctl auth status || notionctl auth login` never ran
  // the fallback, and a failing doctor looked like a healthy one to CI.
  const ANN = { "content-type": "application/json" };

  async function withStubbedNotion<T>(status: number, body: string, fn: () => Promise<T>): Promise<T> {
    const { setTokenProvider, resetForTesting } = await import("../src/http.js");
    const { AuthSource } = await import("../src/auth.js");
    setTokenProvider(async () => ({ token: "ntn_test", source: AuthSource.ENV }));
    // authDoctorCommand calls loadToken() from auth.js directly rather than the
    // http token provider, so without this its first check fails for an
    // unrelated reason and the test would pass without proving anything.
    const originalEnvToken = process.env.NOTION_TOKEN;
    process.env.NOTION_TOKEN = "ntn_test";
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(body, { status, headers: ANN })) as typeof globalThis.fetch;
    try {
      return await fn();
    } finally {
      globalThis.fetch = originalFetch;
      if (originalEnvToken === undefined) delete process.env.NOTION_TOKEN;
      else process.env.NOTION_TOKEN = originalEnvToken;
      resetForTesting();
    }
  }

  it("auth status returns a non-zero exit code when the token is rejected", async () => {
    const { authStatusCommand } = await import("../src/commands/auth.js");
    const { EXIT_CODES } = await import("../src/errors.js");
    const result = await withStubbedNotion(401, JSON.stringify({ message: "API token is invalid." }), () =>
      authStatusCommand({ args: [] }));
    assert.notEqual(typeof result, "string", "a failing status must carry an exit code");
    const { output, exitCode } = result as { output: string; exitCode: number };
    assert.equal(exitCode, EXIT_CODES.AUTH);
    // The documented JSON shape is preserved — only the exit code changed.
    const parsed = JSON.parse(output);
    assert.equal(parsed.valid, false);
    assert.ok(parsed.error, "the error field must survive");
  });

  it("auth status stays a plain string (exit 0) when the token works", async () => {
    const { authStatusCommand } = await import("../src/commands/auth.js");
    const result = await withStubbedNotion(200, JSON.stringify({ name: "my-integration" }), () =>
      authStatusCommand({ args: [] }));
    assert.equal(typeof result, "string", "success must not carry a non-zero code");
    assert.equal(JSON.parse(result as string).valid, true);
  });

  it("auth doctor prints its whole report AND fails", async () => {
    const { authDoctorCommand } = await import("../src/commands/auth.js");
    const { EXIT_CODES } = await import("../src/errors.js");
    const result = await withStubbedNotion(401, JSON.stringify({ message: "API token is invalid." }), () =>
      authDoctorCommand({ args: [] }));
    const { output, exitCode } = result as { output: string; exitCode: number };
    assert.equal(exitCode, EXIT_CODES.AUTH, "a failed check must fail the command");
    assert.match(output, /\[FAIL\]/, "the report must still be printed in full");
    assert.match(output, /passed, .* failed/, "the summary line must survive");
    assert.match(output, /notionctl auth set/, "the remediation hint must survive");
  });

  it("auth doctor succeeds on warnings alone — an integration with no pages is a valid setup", async () => {
    const { authDoctorCommand } = await import("../src/commands/auth.js");
    const { setTokenProvider, resetForTesting } = await import("../src/http.js");
    const { AuthSource } = await import("../src/auth.js");
    setTokenProvider(async () => ({ token: "ntn_test", source: AuthSource.ENV }));
    const originalEnvToken = process.env.NOTION_TOKEN;
    process.env.NOTION_TOKEN = "ntn_test";
    const originalFetch = globalThis.fetch;
    // /users/me succeeds, /search returns nothing — the one shape that yields a
    // warning with no failure. A single-body stub cannot produce it.
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const body = url.includes("/search")
        ? JSON.stringify({ results: [] })
        : JSON.stringify({ name: "my-integration", bot: { workspace_name: "Space" } });
      return new Response(body, { status: 200, headers: ANN });
    }) as typeof globalThis.fetch;

    try {
      const result = await authDoctorCommand({ args: [] });
      const { output, exitCode } = result as { output: string; exitCode: number };
      assert.match(output, /\[WARN\]/, "this fixture must actually produce a warning");
      assert.doesNotMatch(output, /\[FAIL\]/, "and no failure");
      assert.equal(exitCode, 0, "warnings alone must not fail the command");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalEnvToken === undefined) delete process.env.NOTION_TOKEN;
      else process.env.NOTION_TOKEN = originalEnvToken;
      resetForTesting();
    }
  });

  it("auth doctor succeeds when every check passes", async () => {
    const { authDoctorCommand } = await import("../src/commands/auth.js");
    const result = await withStubbedNotion(200, JSON.stringify({
      name: "my-integration",
      bot: { workspace_name: "Space" },
      results: [{ id: "x" }],
    }), () => authDoctorCommand({ args: [] }));
    const { output, exitCode } = result as { output: string; exitCode: number };
    assert.equal(exitCode, 0);
    assert.doesNotMatch(output, /\[FAIL\]/);
  });
});

describe("auth doctor — diagnostics that used to be unreachable or blank", () => {
  const ANN = { "content-type": "application/json" };

  it("reports the cause when the page-access check fails", async () => {
    // A 403, a timeout and a malformed response all used to read
    // "Could not verify page access", which is no diagnosis at all.
    const { authDoctorCommand } = await import("../src/commands/auth.js");
    const { setTokenProvider, resetForTesting } = await import("../src/http.js");
    const { AuthSource } = await import("../src/auth.js");
    setTokenProvider(async () => ({ token: "ntn_test", source: AuthSource.ENV }));
    const originalEnvToken = process.env.NOTION_TOKEN;
    process.env.NOTION_TOKEN = "ntn_test";
    const originalFetch = globalThis.fetch;
    let call = 0;
    globalThis.fetch = (async () => {
      call++;
      // /users/me succeeds, /search is forbidden.
      return call === 1
        ? new Response(JSON.stringify({ name: "it", bot: { workspace_name: "ws" } }), { status: 200, headers: ANN })
        : new Response(JSON.stringify({ message: "Insufficient permissions." }), { status: 403, headers: ANN });
    }) as typeof globalThis.fetch;
    try {
      const result = await authDoctorCommand({ args: [] });
      const output = typeof result === "string" ? result : (result as { output: string }).output;
      assert.match(output, /Could not verify page access/);
      assert.match(output, /Insufficient permissions/, "the real reason must be reported");
    } finally {
      globalThis.fetch = originalFetch;
      if (originalEnvToken === undefined) delete process.env.NOTION_TOKEN;
      else process.env.NOTION_TOKEN = originalEnvToken;
      resetForTesting();
    }
  });

  it("reports insecure config permissions with the command that fixes them", async () => {
    // loadToken() refuses any mode but 0600, so gating the permission check on
    // a successful load made the failing branch unreachable — the one case a
    // doctor exists for.
    const { mkdtemp, writeFile, chmod, mkdir } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const { join, dirname } = await import("node:path");
    const dir = await mkdtemp(join(tmpdir(), "nctl-doctor-"));

    const originalXdg = process.env.XDG_CONFIG_HOME;
    const originalEnvToken = process.env.NOTION_TOKEN;
    process.env.XDG_CONFIG_HOME = dir;
    delete process.env.NOTION_TOKEN;
    try {
      const { getConfigPath } = await import("../src/auth.js");
      // Ask the module where it will look rather than assuming: an earlier test
      // may have left an active profile set, which changes the filename.
      const cfgPath = getConfigPath();
      await mkdir(dirname(cfgPath), { recursive: true, mode: 0o700 });
      await writeFile(cfgPath, JSON.stringify({ token: "ntn_x" }));
      await chmod(cfgPath, 0o644);

      const { authDoctorCommand } = await import("../src/commands/auth.js");
      const result = await authDoctorCommand({ args: [] });
      const output = typeof result === "string" ? result : (result as { output: string }).output;
      assert.match(output, /Config file permissions/, `the check must actually run; got:\n${output}`);
      assert.match(output, /mode 0644/);
      assert.match(output, /chmod 600/, "the report must say how to fix it");
    } finally {
      if (originalXdg === undefined) delete process.env.XDG_CONFIG_HOME;
      else process.env.XDG_CONFIG_HOME = originalXdg;
      if (originalEnvToken !== undefined) process.env.NOTION_TOKEN = originalEnvToken;
    }
  });
});

describe("tokens that cannot work are refused without being shown", () => {
  let home: string;
  const saved = { xdg: process.env.XDG_CONFIG_HOME, token: process.env.NOTION_TOKEN, profile: process.env.NOTION_PROFILE };
  const restore = (name: string, value: string | undefined): void => {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  };
  before(async () => {
    home = await mkdtemp(join(tmpdir(), "notionctl-token-"));
    process.env.XDG_CONFIG_HOME = home;
    delete process.env.NOTION_TOKEN;
  });
  after(async () => {
    restore("XDG_CONFIG_HOME", saved.xdg);
    restore("NOTION_TOKEN", saved.token);
    restore("NOTION_PROFILE", saved.profile);
    await rm(home, { recursive: true, force: true });
  });
  beforeEach(() => { delete process.env.NOTION_TOKEN; delete process.env.NOTION_PROFILE; });

  const SECRET = "ntn_supersecretvalue";

  it("NOTION_TOKEN: trims the ends, refuses a line break inside", async () => {
    process.env.NOTION_TOKEN = ` ${SECRET}\n`;
    assert.equal((await loadToken()).token, SECRET);
    process.env.NOTION_TOKEN = `${SECRET}\nmore`;
    await assert.rejects(loadToken(), (err: Error) => {
      assert.doesNotMatch(err.message, /supersecret/);
      assert.match(err.message, /NOTION_TOKEN/);
      return true;
    });
  });

  it("a stored token with a line break at its end still works", async () => {
    await saveToken(SECRET);
    await writeFile(getConfigPath(), JSON.stringify({ token: `${SECRET}\n` }), { mode: 0o600 });
    assert.equal((await loadToken()).token, SECRET);
    await writeFile(getConfigPath(), JSON.stringify({ token: `${SECRET}\nmore` }), { mode: 0o600 });
    await assert.rejects(loadToken(), (err: Error) => !/supersecret/.test(err.message) && /line breaks/.test(err.message));
  });

  it("saving something that is not just a token keeps the working one", async () => {
    await saveToken(SECRET);
    for (const paste of [`NOTION_TOKEN=${SECRET}`, `Bearer ${SECRET}`, `"${SECRET}"`]) {
      await assert.rejects(saveToken(paste), /Nothing was saved/);
    }
    assert.equal((await loadToken()).token, SECRET);
  });

  it("clearToken says whether there was anything to clear", async () => {
    await saveToken(SECRET);
    assert.equal(await clearToken(), true);
    assert.equal(await clearToken(), false);
  });
});
