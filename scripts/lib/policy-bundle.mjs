// The org's armor.io/v2 policy, fetched from GET /policy/bundles/current and
// decided locally with the same evaluator the backend uses.

import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { authHeaders } from "./config.mjs";

export const BUNDLE_AGENT = "armorgemini";
export const REVALIDATE_MS = 60_000;
const RANK = { allow: 0, hold: 1, block: 2 };
const PATH_ARGS = ["absolute_path", "file_path", "path", "dir_path", "notebook_path"];

const bundleFile = (config) => path.join(config.dataDir, "policy-bundle.json");
const keyOf = (config) => `${config.backendEndpoint} ${config.apiKey.slice(-8)}`;

function readCache(config) {
  try {
    const saved = JSON.parse(readFileSync(bundleFile(config), "utf8"));
    return saved?.key === keyOf(config) && !(saved.confirmedAt > Date.now()) ? saved : null;
  } catch {
    return null;
  }
}

function writeCache(config, entry) {
  try {
    mkdirSync(config.dataDir, { recursive: true });
    writeFileSync(bundleFile(config), JSON.stringify(entry), { mode: 0o600 });
  } catch {
    // A cache that cannot be written only costs a refetch on the next call.
  }
}

async function fetchBundle(config, prior) {
  const url = new URL(`${config.backendEndpoint}/policy/bundles/current`);
  url.searchParams.set("agent", BUNDLE_AGENT);
  const headers = authHeaders(config);
  if (prior?.etag) headers["If-None-Match"] = prior.etag;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(config.timeoutMs) });
  if (res.status === 304 && prior) return { ...prior, confirmedAt: Date.now() };
  if (res.status === 401) return { unauthorized: true };
  if (res.status === 403 || res.status === 404) {
    return { key: keyOf(config), etag: "", agent: null, confirmedAt: Date.now() };
  }
  if (res.status !== 200) throw new Error(`policy bundle answered HTTP ${res.status}`);
  const body = await res.json();
  const agent = (body?.agents ?? []).find((a) => a?.agentId === BUNDLE_AGENT || a?.name === BUNDLE_AGENT) ?? null;
  return { key: keyOf(config), etag: res.headers?.get?.("etag") ?? "", agent, confirmedAt: Date.now() };
}

/**
 * The bundle entry for this key: the cached one while it is under
 * REVALIDATE_MS old, else a fresh or ETag-confirmed one. Every hook is a new
 * process, so the cache lives on disk.
 */
export async function currentBundle(config) {
  const cached = readCache(config);
  if (cached && Date.now() - cached.confirmedAt < REVALIDATE_MS) return { entry: cached };
  try {
    const entry = await fetchBundle(config, cached);
    if (entry.unauthorized) return { unauthorized: true };
    writeCache(config, entry);
    return { entry };
  } catch (error) {
    return cached ? { entry: cached, stale: true } : { error: String(error?.message || error) };
  }
}

function activeLayers(agent) {
  const entries = Array.isArray(agent?.policies)
    ? agent.policies
    : agent?.policy
      ? [{ ...agent.policy, targetType: "agent", status: "active" }]
      : [];
  const pick = (target) => entries.find((e) => e?.targetType === target && e.status === "active" && e.document);
  const floor = pick("org");
  const own = pick("agent");
  return { floor, own };
}

function fileFacts(file, cwd) {
  const home = homedir();
  const expanded = file === "~" || file.startsWith("~/") ? home + file.slice(1) : file;
  const absolute = path.isAbsolute(expanded) ? path.normalize(expanded) : cwd ? path.resolve(cwd, expanded) : null;
  if (!absolute) return [{ path: path.normalize(file) }];
  const relative = cwd ? path.relative(cwd, absolute) : null;
  const inside = relative !== null && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
  const names = new Set([absolute]);
  if (inside && relative) names.add(relative);
  if (absolute === home || absolute.startsWith(home + path.sep)) names.add(`~${absolute.slice(home.length)}`);
  return [...names].map((name) => ({ path: name, ...(relative === null ? {} : { withinWorkspace: inside }) }));
}

function callInputs(toolName, toolInput, cwd) {
  const args = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput) ? toolInput : {};
  const base = { tool: toolName, arguments: args, schemaHash: null, capabilities: [], timestamp: new Date().toISOString() };
  const file = PATH_ARGS.map((name) => args[name]).find((value) => typeof value === "string" && value.length > 0);
  if (!file) return [base];
  return [base, ...fileFacts(file, cwd).map((derived) => ({ ...base, derived, capabilities: ["files"] }))];
}

function ruleOf(evaluation) {
  const p = evaluation.provenance;
  return p?.statementId ? `${p.ruleKey}#${p.variant}` : "tools.default";
}

/**
 * The org policy's decision for one tool call:
 * { decision: "allow" | "deny", reason, fatal?, policyName?, ruleId? }.
 * A hold is a deny, since Gemini CLI has no approval flow.
 */
export async function decideBundle(config, { toolName, toolInput, cwd }, deps = {}) {
  const loaded = await currentBundle(config);
  if (loaded.unauthorized) {
    return { decision: "deny", fatal: true, reason: "ArmorIQ API key invalid or lacks permission" };
  }
  if (loaded.error) {
    return {
      decision: "deny",
      reason: `ArmorIQ policy bundle could not be loaded (${loaded.error}). Fail-closed policy applies.`
    };
  }
  const agent = loaded.entry.agent;
  if (agent?.inactive) return { decision: "deny", reason: "ArmorGemini is marked inactive in this organization" };
  const { floor, own } = activeLayers(agent);
  if (!floor && !own) return { decision: "allow", reason: "no org policy applies" };

  let evaluate = deps.evaluate;
  if (!evaluate) {
    try {
      ({ evaluate } = await import("@armoriq/policy-ir"));
    } catch {
      return {
        decision: "deny",
        reason: "ArmorGemini is missing @armoriq/policy-ir. Re-run the installer. Fail-closed policy applies."
      };
    }
  }
  const bound = { ...(floor ? { floor: floor.document } : {}), ...(own ? { agent: own.document } : {}) };
  const evaluation = callInputs(toolName, toolInput, cwd)
    .map((input) => evaluate(input, bound))
    .reduce((worst, next) => (RANK[next.verdict] > RANK[worst.verdict] ? next : worst));
  const deciding = [floor, own].find((e) => e && e.policyId === evaluation.provenance?.policyId) ?? floor ?? own;
  const ruleId = ruleOf(evaluation);
  if (evaluation.verdict === "allow") {
    return { decision: "allow", reason: "allowed by org policy", policyName: deciding?.name, ruleId };
  }
  const why = evaluation.reason || evaluation.message || `${evaluation.verdict}:${ruleId}`;
  return {
    decision: "deny",
    reason:
      evaluation.verdict === "hold"
        ? `${toolName} needs approval under policy "${deciding?.name}" (${why}). Gemini CLI cannot wait for approval, so it is denied.`
        : `${toolName} blocked by policy "${deciding?.name}": ${why}`,
    policyName: deciding?.name,
    ruleId
  };
}
