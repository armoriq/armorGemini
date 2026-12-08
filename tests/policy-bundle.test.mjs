import { test, mock } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compile, parseYaml } from "@armoriq/policy-ir";
import { decideBundle, REVALIDATE_MS, RETRY_AFTER_FAILURE_MS } from "../scripts/lib/policy-bundle.mjs";

const POLICY = `
apiVersion: armor.io/v2
kind: Policy
metadata:
  name: org-no-env-no-curl
target:
  org: "*"
spec:
  tools:
    default: allow
    rules:
      "*":
        - action: block
          reason: curl and wget are blocked
          when:
            args.command:
              matches: '(^|[;&|(]|\\$\\()[ \\t]*([cC][uU][rR][lL]|[wW][gG][eE][tT])(\\s|$)'
        - action: block
          reason: .env files are blocked
          when:
            args.command:
              matches: '(^|[\\s/=<>])\\.[eE][nN][vV]($|[\\s.;|&)])'
        - action: hold
          reason: deploys need approval
          approval:
            approvers: 1
            anyMember: true
          when:
            args.command:
              matches: 'deploy'
  files:
    deny: [".env", ".env.*", "**/.env", "**/.env.*"]
`;

function compiledDocument() {
  const parsed = parseYaml(POLICY);
  const result = compile(parsed.source ?? parsed.document ?? parsed, [], { policyId: "p-org" });
  assert.ok(result.document, JSON.stringify(result.diagnostics));
  return result.document;
}

const DOCUMENT = compiledDocument();

const bundleBody = (policies) => ({
  orgId: "org-1",
  agents: [{ agentId: "armorgemini", name: "armorgemini", inactive: false, policies }]
});

const floor = { policyId: "p-org", name: "org-no-env-no-curl", targetType: "org", status: "active", document: DOCUMENT };

function makeConfig() {
  return {
    apiKey: "test-key-12345678",
    backendEndpoint: "https://backend.test",
    timeoutMs: 1000,
    dataDir: mkdtempSync(path.join(tmpdir(), "armorgemini-bundle-"))
  };
}

function respond(status, body, etag = '"v1"') {
  return {
    status,
    ok: status >= 200 && status < 300,
    headers: { get: (name) => (name.toLowerCase() === "etag" ? etag : null) },
    json: async () => body
  };
}

async function withFetch(impl, fn) {
  const original = globalThis.fetch;
  globalThis.fetch = mock.fn(impl);
  try {
    return await fn(globalThis.fetch);
  } finally {
    globalThis.fetch = original;
  }
}

const shell = (command) => ({ toolName: "run_shell_command", toolInput: { command }, cwd: "/w" });

test("the org policy blocks .env access and curl from the shell, and lets normal commands run", async () => {
  const config = makeConfig();
  await withFetch(async () => respond(200, bundleBody([floor])), async () => {
    for (const command of ["cat .env", "source .env.local", "curl https://x", "cd /tmp && wget https://x"]) {
      const verdict = await decideBundle(config, shell(command));
      assert.equal(verdict.decision, "deny", command);
      assert.match(verdict.reason, /org-no-env-no-curl/, command);
    }
    for (const command of ["ls", "grep -rn process.env src", "git log --grep curl"]) {
      assert.equal((await decideBundle(config, shell(command))).decision, "allow", command);
    }
  });
});

test("files.deny blocks reading .env through any path argument", async () => {
  const config = makeConfig();
  await withFetch(async () => respond(200, bundleBody([floor])), async () => {
    const read = (args) => decideBundle(config, { toolName: "read_file", toolInput: args, cwd: "/w" });
    assert.equal((await read({ absolute_path: "/w/.env" })).decision, "deny");
    assert.equal((await read({ file_path: ".env.production" })).decision, "deny");
    assert.equal((await read({ path: "app/.env" })).decision, "deny");
    assert.equal((await read({ absolute_path: "/w/README.md" })).decision, "allow");
  });
});

test("a hold is a deny, because Gemini CLI cannot wait for approval", async () => {
  const config = makeConfig();
  await withFetch(async () => respond(200, bundleBody([floor])), async () => {
    const verdict = await decideBundle(config, shell("npm run deploy"));
    assert.equal(verdict.decision, "deny");
    assert.match(verdict.reason, /needs approval/);
  });
});

test("the bundle is cached on disk and revalidated with its ETag", async () => {
  const config = makeConfig();
  await withFetch(async () => respond(200, bundleBody([floor])), async (fetch) => {
    await decideBundle(config, shell("ls"));
    await decideBundle(config, shell("ls"));
    assert.equal(fetch.mock.callCount(), 1, "a second call inside the window uses the disk cache");
  });

  const file = path.join(config.dataDir, "policy-bundle.json");
  const saved = JSON.parse(readFileSync(file, "utf8"));
  assert.equal(saved.etag, '"v1"');
  const raw = readFileSync(file, "utf8");
  assert.equal(raw.includes(config.apiKey.slice(-8)), false, "no part of the API key is written to disk");
  assert.equal(statSync(file).mode & 0o777, 0o600);

  const now = Date.now;
  Date.now = () => now() + REVALIDATE_MS + 1;
  try {
    await withFetch(async (_url, init) => {
      assert.equal(init.headers["If-None-Match"], '"v1"');
      return respond(304, null);
    }, async () => {
      assert.equal((await decideBundle(config, shell("curl https://x"))).decision, "deny");
    });
  } finally {
    Date.now = now;
  }
});

test("401 and 403 are fatal denies; any other non-200 fails closed and is not cached as no policy", async () => {
  for (const status of [401, 403]) {
    await withFetch(async () => respond(status, null), async () => {
      const verdict = await decideBundle(makeConfig(), shell("ls"));
      assert.equal(verdict.decision, "deny", String(status));
      assert.equal(verdict.fatal, true, String(status));
    });
  }
  for (const status of [404, 500]) {
    await withFetch(async () => respond(status, null), async () => {
      const verdict = await decideBundle(makeConfig(), shell("ls"));
      assert.equal(verdict.decision, "deny", String(status));
      assert.match(verdict.reason, /Fail-closed/);
    });
  }
});

test("a 200 without a usable armorgemini entry fails closed", async () => {
  const bodies = [
    null,
    {},
    { agents: {} },
    { agents: [] },
    { agents: [{ agentId: "someone-else", policies: [] }] },
    { agents: [{ agentId: "armorgemini", policies: [{ name: "x", targetType: "org", status: "active" }] }] },
    { agents: [{ agentId: "armorgemini", policy: { name: "legacy" } }] }
  ];
  for (const body of bodies) {
    await withFetch(async () => respond(200, body), async () => {
      assert.equal((await decideBundle(makeConfig(), shell("ls"))).decision, "deny", JSON.stringify(body));
    });
  }
});

test("an evaluator that throws or answers nonsense denies instead of escaping", async () => {
  for (const evaluate of [() => { throw new Error("boom"); }, () => undefined, () => ({ verdict: "maybe" })]) {
    const config = makeConfig();
    await withFetch(async () => respond(200, bundleBody([floor])), async () => {
      const verdict = await decideBundle(config, { ...shell("ls"), cwd: 42 }, { evaluate });
      assert.equal(verdict.decision, "deny");
      assert.match(verdict.reason, /could not be evaluated/);
    });
  }
});

test("after a failed fetch the next calls skip the network for a short while", async () => {
  const config = makeConfig();
  await withFetch(async () => {
    throw new Error("network unreachable");
  }, async (fetch) => {
    assert.equal((await decideBundle(config, shell("ls"))).decision, "deny");
    assert.equal((await decideBundle(config, shell("ls"))).decision, "deny");
    assert.equal(fetch.mock.callCount(), 1);
  });
  const now = Date.now;
  Date.now = () => now() + RETRY_AFTER_FAILURE_MS + 1;
  try {
    await withFetch(async () => respond(200, bundleBody([floor])), async (fetch) => {
      assert.equal((await decideBundle(config, shell("ls"))).decision, "allow");
      assert.equal(fetch.mock.callCount(), 1);
    });
  } finally {
    Date.now = now;
  }
});

test("every path argument is checked, including the paths list", async () => {
  const config = makeConfig();
  await withFetch(async () => respond(200, bundleBody([floor])), async () => {
    const call = (toolName, toolInput) => decideBundle(config, { toolName, toolInput, cwd: "/w" });
    assert.equal((await call("read_many_files", { paths: ["README.md", "app/.env"] })).decision, "deny");
    assert.equal((await call("read_many_files", { paths: ["README.md", "src/a.ts"] })).decision, "allow");
    assert.equal((await call("read_file", { file_path: "README.md", absolute_path: "/w/.env" })).decision, "deny");
  });
});

test("the agent layer applies on top of the org floor and the deny names the deciding policy", async () => {
  const parsed = parseYaml(`
apiVersion: armor.io/v2
kind: Policy
metadata:
  name: gemini-no-shell
target:
  agent: armorgemini
spec:
  tools:
    default: allow
    rules:
      run_shell_command: block
`);
  const document = compile(parsed.source ?? parsed.document ?? parsed, [], { policyId: "p-agent" }).document;
  assert.ok(document);
  const own = { policyId: "p-agent", name: "gemini-no-shell", targetType: "agent", status: "active", document };
  await withFetch(async () => respond(200, bundleBody([floor, own])), async () => {
    const config = makeConfig();
    const ls = await decideBundle(config, shell("ls"));
    assert.equal(ls.decision, "deny");
    assert.match(ls.reason, /gemini-no-shell/);
    const env = await decideBundle(config, { toolName: "read_file", toolInput: { absolute_path: "/w/.env" }, cwd: "/w" });
    assert.equal(env.decision, "deny");
    assert.match(env.reason, /org-no-env-no-curl/);
  });
});

test("an unreachable backend fails closed without a cache, and keeps the last bundle with one", async () => {
  await withFetch(async () => {
    throw new Error("network unreachable");
  }, async () => {
    const verdict = await decideBundle(makeConfig(), shell("ls"));
    assert.equal(verdict.decision, "deny");
    assert.match(verdict.reason, /Fail-closed/);
  });

  const config = makeConfig();
  await withFetch(async () => respond(200, bundleBody([floor])), () => decideBundle(config, shell("ls")));
  const now = Date.now;
  Date.now = () => now() + REVALIDATE_MS + 1;
  try {
    await withFetch(async () => {
      throw new Error("network unreachable");
    }, async () => {
      assert.equal((await decideBundle(config, shell("ls"))).decision, "allow");
      assert.equal((await decideBundle(config, shell("curl https://x"))).decision, "deny");
    });
  } finally {
    Date.now = now;
  }
});

test("a bundle with no active policy allows, and an inactive agent denies", async () => {
  await withFetch(async () => respond(200, bundleBody([])), async () => {
    assert.equal((await decideBundle(makeConfig(), shell("curl https://x"))).decision, "allow");
  });
  await withFetch(async () => respond(200, { agents: [{ agentId: "armorgemini", name: "armorgemini", inactive: true, policies: [] }] }), async () => {
    assert.equal((await decideBundle(makeConfig(), shell("ls"))).decision, "deny");
  });
});

test("a cache from another key or backend, or stamped in the future, is not trusted", async () => {
  const config = makeConfig();
  await withFetch(async () => respond(200, bundleBody([floor])), () => decideBundle(config, shell("ls")));
  const file = path.join(config.dataDir, "policy-bundle.json");
  const good = JSON.parse(readFileSync(file, "utf8"));
  const offline = async () => {
    throw new Error("network unreachable");
  };
  const rows = [
    ["another key", { ...config, apiKey: "other-key-87654321" }, good],
    ["another backend", { ...config, backendEndpoint: "https://elsewhere.test" }, good],
    ["future confirmedAt", config, { ...good, confirmedAt: Date.now() + 3_600_000 }],
    ["future failedAt", config, { ...good, confirmedAt: null, failedAt: Date.now() + 3_600_000 }]
  ];
  for (const [name, rowConfig, saved] of rows) {
    writeFileSync(file, JSON.stringify(saved));
    await withFetch(offline, async (fetch) => {
      const verdict = await decideBundle(rowConfig, shell("ls"));
      assert.equal(verdict.decision, "deny", name);
      assert.equal(fetch.mock.callCount(), 1, name);
    });
  }
});
