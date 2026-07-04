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

export function loadConfig() {
  const p = configPath();
  if (!fs.existsSync(p)) {
    fs.copyFileSync(DEFAULT_CONFIG_PATH, p);
  }
  const raw = fs.readFileSync(p, "utf8");
  return JSON.parse(raw);
}

export function saveConfig(config) {
  fs.writeFileSync(configPath(), JSON.stringify(config, null, 2) + "\n");
}

export const CONFIG_PATH = configPath();
