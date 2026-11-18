import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const DEFAULT_CONFIG_PATH = path.join(ROOT, "config.default.json");

// Read fresh each call (not cached at import time) so PREFIXROUTER_CONFIG can
// be changed at runtime -- tests rely on this to point at a scratch file.
function configPath() {
  return process.env.PREFIXROUTER_CONFIG || path.join(ROOT, "config.json");
}

// ---- Layers (Hive) ---------------------------------------------------------
// The primary config file may name extra files in "layers", lowest priority
// first (e.g. a shared host file, then a per-user file). A layer may contain
// ONLY "endpoints" and "rules"; everything else (port, host, auth, ledger,
// dumpLastBody, layers) belongs to the primary file and cannot be set from a
// layer. Endpoints merge by name, field by field (the higher layer wins).
// Rules are concatenated with the highest layer FIRST, so a higher layer's
// rule that matches is used before any lower one: no replace logic needed.
// A missing layer file counts as empty. A layer that fails to parse or
// validate is reported once and its last good content is kept (or it is
// skipped if it was never good), so a bad edit cannot take inference down.
// Files are re-read on every call, as the primary always has been.
const LAYER_KEYS = new Set(["endpoints", "rules"]);
const SHAPES = new Set(["anthropic", "openai"]);
const lastGood = new Map();
const reported = new Set();

function report(msg) {
  if (!reported.has(msg)) { reported.add(msg); console.error(`config: ${msg}`); }
}

export function layerPaths(primary, primaryPath) {
  const l = primary.layers;
  if (l === undefined) return [];
  if (!Array.isArray(l) || l.some((x) => typeof x !== "string" || !x.trim())) {
    throw new Error('"layers" must be an array of file paths');
  }
  return l.map((p) => path.resolve(path.dirname(primaryPath), p));
}

// Settings read by /cache-status when a caller sends the request it plans (lib/cachePlan.js).
function cachePlanProblems(o, where) {
  const out = [];
  for (const k of ["priceCliffTokens", "coldCutUnits"]) {
    if (o[k] !== undefined && !(Number.isInteger(o[k]) && o[k] > 0)) out.push(`${where}: "${k}" must be a positive integer`);
  }
  if (o.cliffMargin !== undefined && !(typeof o.cliffMargin === "number" && o.cliffMargin > 0 && o.cliffMargin <= 1)) {
    out.push(`${where}: "cliffMargin" must be a number above 0 and at most 1`);
  }
  return out;
}

// Structural problems in one parsed config object. `layer` = it is a layer
// (restricted keys); `shared` = a layer other than the last, which others can
// read, so it must not hold a literal key.
export function configProblems(obj, { layer = false, shared = false } = {}) {
  const out = [];
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return ["must be a JSON object"];
  if (layer) {
    for (const k of Object.keys(obj)) {
      if (!LAYER_KEYS.has(k)) out.push(`"${k}" is not allowed in a layer (only endpoints and rules); it belongs to the platform config`);
    }
  }
  if (obj.endpoints !== undefined) {
    if (!obj.endpoints || typeof obj.endpoints !== "object" || Array.isArray(obj.endpoints)) out.push('"endpoints" must be an object');
    else for (const [name, e] of Object.entries(obj.endpoints)) {
      if (!e || typeof e !== "object" || Array.isArray(e)) { out.push(`endpoint "${name}" must be an object`); continue; }
      if (shared && e.apiKey !== undefined) out.push(`endpoint "${name}": a literal apiKey is not allowed in a shared layer (use apiKeyEnv or the credential proxy)`);
      out.push(...cachePlanProblems(e, `endpoint "${name}"`));
    }
  }
  if (obj.rules !== undefined) {
    if (!Array.isArray(obj.rules)) out.push('"rules" must be an array');
    else obj.rules.forEach((r, i) => {
      if (!r || typeof r !== "object" || typeof r.match !== "string" || typeof r.endpoint !== "string") out.push(`rule ${i + 1} needs string "match" and "endpoint"`);
      else out.push(...cachePlanProblems(r, `rule ${i + 1}`));
    });
  }
  return out;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8"));
}

function effectiveLayer(file, shared) {
  if (!fs.existsSync(file)) return { endpoints: {}, rules: [] };
  try {
    const obj = readJson(file);
    const problems = configProblems(obj, { layer: true, shared });
    if (problems.length) throw new Error(problems.join("; "));
    lastGood.set(file, obj);
    return obj;
  } catch (err) {
    report(`layer ${file} ignored (${err.message})${lastGood.has(file) ? "; using its last good content" : ""}`);
    return lastGood.get(file) || { endpoints: {}, rules: [] };
  }
}

export function mergeLayers(primary, layers) {
  const endpoints = { ...(primary.endpoints || {}) };
  for (const l of layers) {
    for (const [name, e] of Object.entries(l.endpoints || {})) endpoints[name] = { ...(endpoints[name] || {}), ...e };
  }
  const rules = [];
  for (const l of [...layers].reverse()) rules.push(...(l.rules || []));
  rules.push(...(primary.rules || []));
  return { ...primary, endpoints, rules };
}

export function loadConfig() {
  const p = configPath();
  if (!fs.existsSync(p)) {
    fs.copyFileSync(DEFAULT_CONFIG_PATH, p);
  }
  const primary = readJson(p);
  const files = layerPaths(primary, p);
  if (!files.length) return primary;
  const layers = files.map((f, i) => effectiveLayer(f, i < files.length - 1));
  return mergeLayers(primary, layers);
}

// What `prefixrouter config check` reports. Strict: nothing is forgiven or
// served from a last-good copy. Returns { errors, warnings, layers }.
export function checkConfig() {
  const p = configPath();
  const errors = [];
  const warnings = [];
  const info = [];
  let primary;
  try { primary = readJson(p); } catch (err) { return { errors: [`${p}: ${err.message}`], warnings, layers: info }; }
  for (const e of configProblems(primary)) errors.push(`${p}: ${e}`);
  let files = [];
  try { files = layerPaths(primary, p); } catch (err) { errors.push(`${p}: ${err.message}`); }
  const layers = [];
  files.forEach((f, i) => {
    if (!fs.existsSync(f)) { warnings.push(`${f}: layer file does not exist (treated as empty)`); info.push({ file: f, exists: false }); return; }
    let obj;
    try { obj = readJson(f); } catch (err) { errors.push(`${f}: ${err.message}`); info.push({ file: f, exists: true, valid: false }); return; }
    const problems = configProblems(obj, { layer: true, shared: i < files.length - 1 });
    for (const e of problems) errors.push(`${f}: ${e}`);
    info.push({ file: f, exists: true, valid: !problems.length, endpoints: Object.keys(obj.endpoints || {}).length, rules: (obj.rules || []).length });
    if (!problems.length) {
      layers.push(obj);
      const seen = new Set();
      for (const r of obj.rules || []) {
        if (seen.has(r.match)) warnings.push(`${f}: rule "${r.match}" appears twice; the later one can never match`);
        seen.add(r.match);
      }
    }
  });
  if (errors.length) return { errors, warnings, layers: info };
  const merged = mergeLayers(primary, layers);
  for (const [name, e] of Object.entries(merged.endpoints)) {
    try { new URL(e.target); } catch { errors.push(`endpoint "${name}": target is not a valid URL`); }
    if (!Array.isArray(e.shapes) || !e.shapes.length || e.shapes.some((s) => !SHAPES.has(s))) errors.push(`endpoint "${name}": shapes must be a non-empty list of "anthropic"/"openai"`);
  }
  for (const r of merged.rules) {
    if (!merged.endpoints[r.endpoint]) errors.push(`rule "${r.match}": endpoint "${r.endpoint}" is not defined`);
  }
  return { errors, warnings, layers: info, merged };
}

// The file the CLI's editing commands (add, remove, endpoint add/remove) may
// change: the primary file normally; with layers, the LAST layer (the user's),
// never the shared ones.
export function editableTarget() {
  const p = configPath();
  const primary = readJson(p);
  const files = layerPaths(primary, p);
  return files.length ? files[files.length - 1] : p;
}

export function saveConfig(config) {
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + "\n");
}

// Load/save the document the editing commands change (see editableTarget).
export function loadEditable() {
  const target = editableTarget();
  if (target === configPath()) return { target, config: loadConfig(), save: saveConfig, merged: null };
  let doc = { endpoints: {}, rules: [] };
  if (fs.existsSync(target)) doc = readJson(target);
  doc.endpoints = doc.endpoints || {};
  doc.rules = doc.rules || [];
  return {
    target,
    config: doc,
    merged: loadConfig(),
    save: (c) => fs.writeFileSync(target, JSON.stringify(c, null, 2) + "\n"),
  };
}

export const CONFIG_PATH = configPath();

// Which address `serve` binds to. Precedence: --host flag, PREFIXROUTER_HOST,
// config.json "host". Unset means all interfaces, the long-standing default
// (containers and other machines reach the router that way). Set "127.0.0.1"
// (or a specific interface address) to keep it off other networks.
export function resolveBindHost({ flag, env = process.env, config = {} } = {}) {
  const pick = [flag, env.PREFIXROUTER_HOST, config.host].find((v) => typeof v === "string" && v.trim() !== "");
  return pick ? pick.trim() : undefined;
}
