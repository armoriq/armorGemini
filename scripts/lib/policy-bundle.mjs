// The org's armor.io/v2 policy, fetched from GET /policy/bundles/current and
// decided locally with the same evaluator the backend uses.

import { scryptSync } from "node:crypto";
import { readFileSync, writeFileSync, mkdirSync, renameSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { authHeaders } from "./config.mjs";

export const BUNDLE_AGENT = "armorgemini";
export const REVALIDATE_MS = 60_000;
export const RETRY_AFTER_FAILURE_MS = 15_000;
const RANK = { allow: 0, hold: 1, block: 2 };
const PATH_ARGS = ["absolute_path", "file_path", "path", "dir_path", "notebook_path"];
const PATH_LIST_ARGS = ["paths"];

const bundleFile = (config) => path.join(config.dataDir, "policy-bundle.json");
const fingerprints = new Map();
function keyOf(config) {
  const id = `${config.backendEndpoint}\n${config.apiKey}`;
  if (!fingerprints.has(id)) {
    fingerprints.set(id, scryptSync(config.apiKey, `armorgemini-bundle-v1:${config.backendEndpoint}`, 16).toString("hex"));
  }
  return fingerprints.get(id);
}

function readCache(config) {
  try {
    const saved = JSON.parse(readFileSync(bundleFile(config), "utf8"));
    if (saved?.key !== keyOf(config)) return null;
    const now = Date.now();
    return {
      ...saved,
      confirmedAt: typeof saved.confirmedAt === "number" && saved.confirmedAt <= now ? saved.confirmedAt : null,
      failedAt: typeof saved.failedAt === "number" && saved.failedAt <= now ? saved.failedAt : null
    };
  } catch {
    return null;
  }
}

function writeCache(config, entry) {
  try {
    mkdirSync(config.dataDir, { recursive: true, mode: 0o700 });
    const file = bundleFile(config);
    const temp = `${file}.${process.pid}.tmp`;
    writeFileSync(temp, JSON.stringify(entry), { mode: 0o600 });
    renameSync(temp, file);
  } catch {
    // A cache that cannot be written only costs a refetch on the next call.
  }
}

function bundleAgent(body) {
  if (!Array.isArray(body?.agents)) throw new Error("policy bundle has no agents list");
  const agent = body.agents.find((a) => a?.agentId === BUNDLE_AGENT || a?.name === BUNDLE_AGENT);
  if (!agent) throw new Error(`policy bundle has no ${BUNDLE_AGENT} entry`);
  const entries = Array.isArray(agent.policies) ? agent.policies : agent.policy ? [{ ...agent.policy, status: "active" }] : [];
  const broken = entries.find((p) => p?.status === "active" && !p.document);
  if (broken) throw new Error(`policy "${broken.name}" arrived without its document`);
  return agent;
}

async function fetchBundle(config, prior) {
  const url = new URL(`${config.backendEndpoint}/policy/bundles/current`);
  url.searchParams.set("agent", BUNDLE_AGENT);
  const headers = authHeaders(config);
  if (prior?.etag && prior.confirmedAt) headers["If-None-Match"] = prior.etag;
  const res = await fetch(url, { headers, signal: AbortSignal.timeout(config.timeoutMs) });
  if (res.status === 304 && prior?.confirmedAt) return { ...prior, confirmedAt: Date.now(), failedAt: null };
  if (res.status === 401 || res.status === 403) return { unauthorized: true };
  if (res.status !== 200) throw new Error(`policy bundle answered HTTP ${res.status}`);
  const agent = bundleAgent(await res.json());
  return { key: keyOf(config), etag: res.headers?.get?.("etag") ?? "", agent, confirmedAt: Date.now(), failedAt: null };
}

/**
 * The bundle entry for this key: the cached one while it is under
 * REVALIDATE_MS old, else a fresh or ETag-confirmed one. Every hook is a new
 * process, so the cache, and the time of the last failed fetch, live on disk.
 */
export async function currentBundle(config) {
  const cached = readCache(config);
  const usable = cached?.confirmedAt ? cached : null;
  if (usable && Date.now() - usable.confirmedAt < REVALIDATE_MS) return { entry: usable };
  if (cached?.failedAt && Date.now() - cached.failedAt < RETRY_AFTER_FAILURE_MS) {
    return usable ? { entry: usable, stale: true } : { error: cached.error || "policy bundle fetch failed" };
  }
  try {
    const entry = await fetchBundle(config, usable);
    if (entry.unauthorized) return { unauthorized: true };
    writeCache(config, entry);
    return { entry };
  } catch (error) {
    const message = String(error?.message || error);
    writeCache(config, { ...(cached ?? { key: keyOf(config), confirmedAt: null }), failedAt: Date.now(), error: message });
    return usable ? { entry: usable, stale: true } : { error: message };
  }
}

function activeLayers(agent) {
  const entries = Array.isArray(agent?.policies)
    ? agent.policies
    : agent?.policy
      ? [{ ...agent.policy, targetType: "agent", status: "active" }]
      : [];
  const pick = (target) => entries.find((e) => e?.targetType === target && e.status === "active" && e.document);
  return { floor: pick("org"), own: pick("agent") };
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

function pathArgs(args) {
  const single = PATH_ARGS.map((name) => args[name]);
  const lists = PATH_LIST_ARGS.flatMap((name) => (Array.isArray(args[name]) ? args[name] : []));
  return [...new Set([...single, ...lists].filter((value) => typeof value === "string" && value.length > 0))];
}

function callInputs(toolName, toolInput, cwd) {
  const args = toolInput && typeof toolInput === "object" && !Array.isArray(toolInput) ? toolInput : {};
  const base = { tool: toolName, arguments: args, schemaHash: null, capabilities: [], timestamp: new Date().toISOString() };
  const files = pathArgs(args).flatMap((file) => fileFacts(file, cwd));
  return [base, ...files.map((derived) => ({ ...base, derived, capabilities: ["files"] }))];
}

function ruleOf(evaluation) {
  const p = evaluation.provenance;
  return p?.statementId ? `${p.ruleKey}#${p.variant}` : "tools.default";
}

function decidingEntry(evaluation, floor, own) {
  const byId = [floor, own].find((e) => e && e.policyId === evaluation.provenance?.policyId);
  if (byId) return byId;
  if (floor && evaluation.floorVerdict === evaluation.verdict) return floor;
  return own ?? floor;
}

function verdictOf(evaluate, toolName, toolInput, cwd, floor, own) {
  const bound = { ...(floor ? { floor: floor.document } : {}), ...(own ? { agent: own.document } : {}) };
  const evaluations = callInputs(toolName, toolInput, cwd).map((input) => evaluate(input, bound));
  const valid = (e) => typeof e?.verdict === "string" && Object.hasOwn(RANK, e.verdict);
  if (!evaluations.every(valid)) throw new Error("policy evaluator returned no valid verdict");
  return evaluations.reduce((worst, next) => (RANK[next.verdict] > RANK[worst.verdict] ? next : worst));
}

/**
 * The org policy's decision for one tool call:
 * { decision: "allow" | "deny", reason, fatal?, policyName?, ruleId? }.
 * A hold is a deny, since Gemini CLI has no approval flow. Never throws.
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
  let evaluation;
  try {
    evaluation = verdictOf(evaluate, toolName, toolInput, typeof cwd === "string" ? cwd : undefined, floor, own);
  } catch (error) {
    return {
      decision: "deny",
      reason: `ArmorIQ policy bundle could not be evaluated (${error?.message || error}). Fail-closed policy applies.`
    };
  }
  const deciding = decidingEntry(evaluation, floor, own);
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
