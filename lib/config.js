import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const CONFIG_PATH =
  process.env.PREFIXROUTER_CONFIG ||
  path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "config.json");

export function loadConfig() {
  const raw = fs.readFileSync(CONFIG_PATH, "utf8");
  return JSON.parse(raw);
}

export function saveConfig(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + "\n");
}

export { CONFIG_PATH };
