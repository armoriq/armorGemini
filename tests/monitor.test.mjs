import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { compile, parseYaml } from "@armoriq/policy-ir";
import { onBeforeAgent, onBeforeTool, onSessionStart } from "../scripts/lib/engine.mjs";

process.env.ARMORGEMINI_SKIP_CREDS_FILE = "1";

const NAMES = ["ARMORIQ_API_KEY", "ARMORGEMINI_API_KEY", "ARMORGEMINI_MODE", "ARMORGEMINI_INTENT_REQUIRED", "ARMORGEMINI_DATA_DIR"];
const SIGNED_IN = { ARMORIQ_API_KEY: "ak_test_monitor" };
const CALL = { session_id: "s1", cwd: "/tmp", tool_name: "run_shell_command", tool_input: { command: "ls" } };

function setup(t, env, fetch) {
  const dataDir = mkdtempSync(path.join(tmpdir(), "armorgemini-monitor-"));
  const saved = Object.fromEntries(NAMES.map((name) => [name, process.env[name]]));
  const realFetch = globalThis.fetch;
  for (const name of NAMES) delete process.env[name];
  Object.assign(process.env, { ARMORGEMINI_DATA_DIR: dataDir, ...env });
  globalThis.fetch = fetch ?? (async () => assert.fail("no request expected"));
  t.after(() => {
    globalThis.fetch = realFetch;
    for (const name of NAMES) {
      if (saved[name] === undefined) delete process.env[name];
      else process.env[name] = saved[name];
    }
    rmSync(dataDir, { recursive: true, force: true });
  });
  return dataDir;
}

const POLICY = parseYaml(`
apiVersion: armor.io/v2
kind: Policy
metadata:
  name: workspace-policy
target:
  org: "*"
spec:
  tools:
    default: allow
    rules:
      run_shell_command: block
`);
const document = compile(POLICY.source ?? POLICY.document ?? POLICY, [], { policyId: "p-org" }).document;
const policies = [{ policyId: "p-org", name: "workspace-policy", targetType: "org", status: "active", document }];
const blockingBundle = async () => ({
  ok: true,
  status: 200,
  headers: { get: () => '"v1"' },
  json: async () => ({ agents: [{ agentId: "armorgemini", name: "armorgemini", policies }] })
});

const down = async () => {
  throw new Error("ECONNREFUSED");
};

test("a call the org policy blocks runs in monitor with a note, and is denied in enforce", async (t) => {
  setup(t, SIGNED_IN, blockingBundle);
  const monitored = await onBeforeTool(CALL);
  assert.equal(monitored.decision, "allow");
  assert.match(monitored.systemMessage, /would block run_shell_command in enforce mode/);
  assert.equal("blocksInMonitor" in monitored, false);

  Object.assign(process.env, { ARMORGEMINI_MODE: "enforce", ARMORGEMINI_INTENT_REQUIRED: "false" });
  assert.equal((await onBeforeTool(CALL)).decision, "deny");
});

test("an unreachable backend and a missing plan do not block in monitor", async (t) => {
  setup(t, SIGNED_IN, down);
  assert.equal((await onBeforeTool(CALL)).decision, "allow");
  process.env.ARMORGEMINI_INTENT_REQUIRED = "true";
  const decision = await onBeforeTool(CALL);
  assert.equal(decision.decision, "allow");
  assert.match(decision.systemMessage, /no intent plan/);
});

test("monitor asks for no plan; enforce does", async (t) => {
  setup(t, SIGNED_IN);
  assert.deepEqual(await onBeforeAgent(CALL), {});
  assert.match((await onSessionStart(CALL)).systemMessage, /MONITORING/);
  process.env.ARMORGEMINI_MODE = "enforce";
  assert.match((await onBeforeAgent(CALL)).hookSpecificOutput.additionalContext, /register_intent_plan/);
  assert.match((await onSessionStart(CALL)).systemMessage, /ENFORCING/);
});

test("signed out, calls run in monitor; a mode that is not monitor denies", async (t) => {
  setup(t, {});
  assert.deepEqual(await onBeforeTool(CALL), { decision: "allow" });
  for (const mode of ["enforce", "typo"]) {
    process.env.ARMORGEMINI_MODE = mode;
    assert.equal((await onBeforeTool(CALL)).decision, "deny", mode);
  }
});

test("a rejected key still blocks in monitor", async (t) => {
  setup(t, SIGNED_IN, async () => new Response("{}", { status: 401 }));
  for (const required of ["false", "true"]) {
    process.env.ARMORGEMINI_INTENT_REQUIRED = required;
    const decision = await onBeforeTool(CALL);
    assert.equal(decision.decision, "deny", required);
    assert.match(decision.reason, /key invalid/);
    assert.equal("blocksInMonitor" in decision, false);
  }
});

test("a local policy file that cannot be read blocks in both modes, signed in or out", async (t) => {
  const dataDir = setup(t, SIGNED_IN);
  for (const content of ["{ not json", "{}", '{"policy":{"statements":"none"}}']) {
    writeFileSync(path.join(dataDir, "policy.json"), content);
    for (const mode of ["monitor", "enforce"]) {
      process.env.ARMORGEMINI_MODE = mode;
      const decision = await onBeforeTool(CALL);
      assert.equal(decision.decision, "deny", content);
      assert.match(decision.reason, /cannot read your local policy/);
    }
  }
  delete process.env.ARMORIQ_API_KEY;
  for (const mode of ["monitor", "enforce"]) {
    process.env.ARMORGEMINI_MODE = mode;
    assert.match((await onBeforeTool(CALL)).reason, /cannot read your local policy/);
  }
});

test("the local policy still blocks in monitor, signed in or out, with a missing plan", async (t) => {
  const dataDir = setup(t, { ...SIGNED_IN, ARMORGEMINI_INTENT_REQUIRED: "true" });
  const statement = {
    id: "deny-shell",
    effect: "forbid",
    principal: { type: "agent", id: "gemini-cli" },
    action: { type: "tool", eq: "Bash" },
    resource: { type: "workspace", scope: "current" },
    conditions: []
  };
  writeFileSync(
    path.join(dataDir, "policy.json"),
    JSON.stringify({
      savedAt: new Date().toISOString(),
      policy: { schemaVersion: "armor.policy.v1", kind: "PolicyProfile", metadata: { name: "local" }, defaults: { decision: "allow" }, statements: [statement] }
    })
  );
  assert.equal((await onBeforeTool(CALL)).decision, "deny");
  delete process.env.ARMORIQ_API_KEY;
  assert.equal((await onBeforeTool(CALL)).decision, "deny");
  assert.equal((await onBeforeTool({ ...CALL, tool_name: "read_file" })).decision, "allow");
});
