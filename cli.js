#!/usr/bin/env node
import { loadConfig, saveConfig, CONFIG_PATH } from "./lib/config.js";
import { startServer } from "./server.js";

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      flags[key] = val;
    }
  }
  return flags;
}

const [, , cmd, ...rest] = process.argv;
const flags = parseFlags(rest);

switch (cmd) {
  case "serve": {
    const config = loadConfig();
    startServer(Number(flags.port) || config.port || 8787);
    break;
  }

  case "list": {
    const config = loadConfig();
    console.log(`Config: ${CONFIG_PATH}\n`);
    for (const r of config.rules) {
      console.log(
        `${r.match.padEnd(20)} -> ${r.target}  [${r.format}]${r.apiKeyEnv ? `  key=${r.apiKeyEnv}` : ""}${
          r.stripPrefix ? "  stripPrefix" : ""
        }`
      );
    }
    break;
  }

  case "add": {
    if (!flags.match || !flags.target || !flags.format) {
      console.error("Usage: prefixrouter add --match <pattern> --target <url> --format <anthropic|openai> [--api-key-env NAME] [--strip-prefix] [--rewrite-model NAME]");
      process.exit(1);
    }
    const config = loadConfig();
    const rule = {
      match: flags.match,
      target: flags.target,
      format: flags.format,
      apiKeyEnv: flags["api-key-env"] || null,
      stripPrefix: !!flags["strip-prefix"],
      ...(flags["rewrite-model"] ? { rewriteModel: flags["rewrite-model"] } : {}),
    };
    config.rules = config.rules.filter((r) => r.match !== rule.match);
    config.rules.push(rule);
    saveConfig(config);
    console.log(`Added/updated rule for "${rule.match}"`);
    break;
  }

  case "remove": {
    if (!flags.match) {
      console.error("Usage: prefixrouter remove --match <pattern>");
      process.exit(1);
    }
    const config = loadConfig();
    const before = config.rules.length;
    config.rules = config.rules.filter((r) => r.match !== flags.match);
    saveConfig(config);
    console.log(before === config.rules.length ? "No rule matched." : `Removed rule for "${flags.match}"`);
    break;
  }

  default:
    console.log(`PrefixRouter - Anthropic-compatible inference router

Usage:
  prefixrouter serve [--port 8787]
  prefixrouter list
  prefixrouter add --match <pattern> --target <url> --format <anthropic|openai> [--api-key-env NAME] [--strip-prefix] [--rewrite-model NAME]
  prefixrouter remove --match <pattern>

Patterns: exact model name ("ollama/kimi-k2.6:cloud") or prefix wildcard ("anthropic/*").
Set ANTHROPIC_BASE_URL=http://localhost:8787 in NanoClaw to route through this server.`);
}
