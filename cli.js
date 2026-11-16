#!/usr/bin/env node
// Load .env (retry/breaker/backoff tuning etc.) before anything reads
// process.env -- ponytail: Node 22's built-in loader, no dotenv dependency.
// Static imports run before any top-level code in this file (ESM hoisting),
// so lib/config.js and server.js are imported dynamically, after loadEnvFile,
// to guarantee .env is in process.env before their module-init code reads it.
try {
  process.loadEnvFile();
} catch {
  // no .env file -- fine, everything has a built-in default
}

const { loadConfig, loadEditable, checkConfig, CONFIG_PATH, resolveBindHost } = await import("./lib/config.js");
const { startServer } = await import("./server.js");
const { statsTable } = await import("./lib/stats.js");
const { addPrice, listPrices, addSubscription, listSubscriptions } = await import("./lib/db.js");

function parseFlags(argv) {
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] && argv[i].startsWith("--")) {
      const key = argv[i].slice(2);
      const val = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : true;
      flags[key] = val;
    }
  }
  return flags;
}

const [, , cmd, sub, ...rest] = process.argv;
const isEndpointCmd = cmd === "endpoint" || cmd === "config" || cmd === "price" || cmd === "subscription" || cmd === "token" || cmd === "ledger";
const flags = parseFlags(isEndpointCmd ? rest : [sub, ...rest]);

switch (cmd) {
  case "serve": {
    const config = loadConfig();
    startServer(Number(flags.port) || config.port || 8787, resolveBindHost({ flag: flags.host, config }));
    break;
  }

  case "ledger": {
    const { verifySealed, ledgerSettings } = await import("./lib/ledger.js");
    if (sub === "verify") {
      const dir = flags.dir || ledgerSettings(loadConfig())?.dir;
      if (!dir) { console.error("usage: prefixrouter ledger verify [--dir <ledger dir>]  (or configure ledger.dir)"); process.exit(1); }
      const { checked, problems } = verifySealed(dir);
      console.log(`checked ${checked} sealed segment(s); ${problems.length} problem(s)`);
      for (const p of problems) console.log("  " + p);
      process.exit(problems.length ? 1 : 0);
    } else {
      console.error("usage: prefixrouter ledger verify [--dir <ledger dir>]");
      process.exit(1);
    }
    break;
  }

  case "onecli-setup": {
    const { onecliSetup, readSecret, OneCliError } = await import("./lib/onecli.js");
    if (!flags.url || !flags.agent || !flags["env-out"] || !flags["ca-out"] || typeof flags.proxy !== "string") {
      console.error("usage: prefixrouter onecli-setup --url <OneCLI URL> --agent <identifier> [--name <label>] --proxy <host:port> --env-out <file> --ca-out <file>\n  The OneCLI personal API key is read from the terminal (silently) or from stdin; it is never an argument and never stored.");
      process.exit(1);
    }
    try {
      const apiKey = await readSecret("OneCLI API key (Overview page): ");
      const r = await onecliSetup({ url: flags.url, apiKey, identifier: flags.agent, name: flags.name, proxy: flags.proxy, envFile: flags["env-out"], caFile: flags["ca-out"] });
      console.log(`OneCLI agent "${flags.agent}" ${r.created ? "created" : "already existed"}. Wrote ${r.envFile} (mode 0600) and ${r.caFile}. The API key was not stored.`);
    } catch (e) {
      if (!(e instanceof OneCliError)) throw e;
      console.error(`onecli-setup failed: ${e.message}`);
      process.exit(1);
    }
    break;
  }

  case "token": {
    const { addToken, revokeToken, listTokens, tokensPath } = await import("./lib/auth.js");
    const file = tokensPath(loadConfig());
    if (sub === "add") {
      addToken({ file, id: flags.id, tenantId: flags.tenant, deploymentId: flags.deployment, hostId: flags.host, note: flags.note, outFile: flags.out });
      console.log(`Token "${flags.id}" created for tenant "${flags.tenant}", deployment "${flags.deployment}". Token written to ${flags.out} (mode 0600); only its hash is stored in ${file}.`);
    } else if (sub === "revoke") {
      revokeToken({ file, id: flags.id });
      console.log(`Token "${flags.id}" revoked.`);
    } else if (sub === "list") {
      console.table(listTokens(file));
    } else {
      console.error("usage: prefixrouter token add --id <id> --tenant <t> --deployment <d> [--host <h>] [--note <text>] --out <file>\n       prefixrouter token revoke --id <id>\n       prefixrouter token list");
      process.exit(1);
    }
    break;
  }

  case "stats": {
    console.log(statsTable({ days: Number(flags.days) || 7, by: flags.by }));
    break;
  }

  case "context": {
    const { contextReport } = await import("./lib/contextReport.js");
    console.log(contextReport({ days: Number(flags.days) || 7, session: flags.session, model: flags.model, requests: Number(flags.requests) || 0 }));
    break;
  }

  case "burn": {
    const { burnReport } = await import("./lib/stats.js");
    const r = burnReport({ days: Number(flags.days) || 14 });
    console.log(r.text);
    process.exitCode = r.over ? 1 : 0; // nonzero when over budget, so cron/monitors can alert
    break;
  }

  case "subscriptions": {
    const rows = listSubscriptions();
    const cols = ["id", "provider", "start", "end", "fee", "credit"];
    const line = (c) => `| ${c.join(" | ")} |`;
    console.log([line(cols), line(cols.map(() => "---")), ...rows.map((r) => line(cols.map((c) => r[c] ?? "")))].join("\n"));
    break;
  }

  case "subscription": {
    if (sub !== "add") { console.error("usage: prefixrouter subscription add --provider P --from YYYY-MM-DD [--to YYYY-MM-DD] --fee USD_PER_MONTH --credit USD_TOKEN_CREDIT_PER_MONTH"); process.exit(1); }
    const num = (v) => (v === undefined || v === true ? undefined : Number(v));
    try {
      const r = addSubscription({ provider: flags.provider, from: flags.from, to: flags.to, fee: num(flags.fee), credit: num(flags.credit) });
      console.log(`subscription added${r.closedOpenEnded ? ` (ended ${r.closedOpenEnded} open-ended record)` : ""}`);
    } catch (err) { console.error(err.message); process.exit(1); }
    break;
  }

  case "prices": {
    const rows = listPrices();
    const cols = ["id", "provider", "providerModel", "model", "start", "end", "input", "cacheRead", "cacheWrite", "output", "peakInput", "peakCacheRead", "peakCacheWrite", "peakOutput", "peakDays", "peakHours"];
    const line = (c) => `| ${c.join(" | ")} |`;
    console.log([line(cols), line(cols.map(() => "---")), ...rows.map((r) => line(cols.map((c) => r[c] ?? "")))].join("\n"));
    break;
  }

  case "price": {
    if (sub !== "add") { console.error("usage: prefixrouter price add --provider P --name UPSTREAM_MODEL --from YYYY-MM-DD [--to YYYY-MM-DD] [--model FRIENDLY] --input N --cache-read N --cache-write N --output N"); process.exit(1); }
    const num = (v) => (v === undefined || v === true ? undefined : Number(v));
    try {
      const r = addPrice({ provider: flags.provider, name: flags.name, model: flags.model, from: flags.from, to: flags.to,
        input: num(flags.input), cacheRead: num(flags["cache-read"]), cacheWrite: num(flags["cache-write"]), output: num(flags.output),
        peak: { input: num(flags["peak-input"]), cacheRead: num(flags["peak-cache-read"]), cacheWrite: num(flags["peak-cache-write"]), output: num(flags["peak-output"]),
          days: flags["peak-days"], hours: flags["peak-hours"] } });
      console.log(`price added for provider_model ${r.providerModelId}${r.closedOpenEnded ? ` (ended ${r.closedOpenEnded} open-ended record)` : ""}`);
    } catch (err) { console.error(err.message); process.exit(1); }
    break;
  }

  case "list": {
    const config = loadConfig();
    console.log(`Config: ${CONFIG_PATH}`);
    if (config.layers) console.log(`Layers (lowest priority first): ${config.layers.join(", ")}`);
    console.log("\nEndpoints:");
    for (const [name, e] of Object.entries(config.endpoints || {})) {
      console.log(
        `  ${name.padEnd(12)} -> ${e.target}  [${e.shapes.join(",")}]${e.apiKeyEnv ? `  key=${e.apiKeyEnv}` : ""}`
      );
    }
    console.log("\nRules (checked in this order, first match wins):");
    config.rules.forEach((r, i) => {
      console.log(
        `  ${i + 1}. ${r.match.padEnd(20)} -> ${r.endpoint}${r.stripPrefix ? "  stripPrefix" : ""}${
          r.replacePrefix !== undefined ? `  replacePrefix=${r.replacePrefix}` : ""
        }${r.rewriteModel ? `  rewriteModel=${r.rewriteModel}` : ""}`
      );
    });
    break;
  }

  case "config": {
    if (sub !== "check") { console.error("usage: prefixrouter config check"); process.exit(1); }
    const r = checkConfig();
    console.log(`Config: ${CONFIG_PATH}`);
    for (const l of r.layers) console.log(`  layer ${l.file}: ${!l.exists ? "missing" : l.valid === false ? "INVALID" : `${l.endpoints} endpoint(s), ${l.rules} rule(s)`}`);
    for (const w of r.warnings) console.log(`warning: ${w}`);
    for (const e of r.errors) console.log(`error: ${e}`);
    if (!r.errors.length) console.log(`OK: ${Object.keys(r.merged.endpoints).length} endpoint(s), ${r.merged.rules.length} rule(s) after merging`);
    process.exit(r.errors.length ? 1 : 0);
    break;
  }

  case "endpoint": {
    const { config, save: saveConfig, target } = loadEditable();
    if (sub === "add") {
      if (!flags.name || !flags.target || !flags.shapes) {
        console.error("Usage: prefixrouter endpoint add --name <name> --target <url> --shapes <anthropic|openai|anthropic,openai> [--api-key-env NAME] [--api-key KEY]");
        process.exit(1);
      }
      config.endpoints = config.endpoints || {};
      config.endpoints[flags.name] = {
        target: flags.target,
        shapes: flags.shapes.split(",").map((s) => s.trim()),
        ...(flags["api-key-env"] ? { apiKeyEnv: flags["api-key-env"] } : {}),
        ...(flags["api-key"] ? { apiKey: flags["api-key"] } : {}),
      };
      saveConfig(config);
      console.log(`Added/updated endpoint "${flags.name}" in ${target}`);
    } else if (sub === "remove") {
      if (!flags.name) {
        console.error("Usage: prefixrouter endpoint remove --name <name>");
        process.exit(1);
      }
      const existed = flags.name in (config.endpoints || {});
      delete config.endpoints?.[flags.name];
      saveConfig(config);
      console.log(existed ? `Removed endpoint "${flags.name}"` : "No endpoint by that name.");
    } else {
      console.error("Usage: prefixrouter endpoint <add|remove> ...");
      process.exit(1);
    }
    break;
  }

  case "add": {
    if (!flags.match || !flags.endpoint) {
      console.error("Usage: prefixrouter add --match <pattern> --endpoint <name> [--strip-prefix | --replace-prefix STR | --rewrite-model NAME]");
      process.exit(1);
    }
    const { config, save: saveConfig, merged } = loadEditable();
    if (!(merged || config).endpoints?.[flags.endpoint]) {
      console.error(`No endpoint named "${flags.endpoint}". Create it first with "prefixrouter endpoint add".`);
      process.exit(1);
    }
    const rule = {
      match: flags.match,
      endpoint: flags.endpoint,
      stripPrefix: !!flags["strip-prefix"],
      ...(flags["replace-prefix"] !== undefined ? { replacePrefix: flags["replace-prefix"] } : {}),
      ...(flags["rewrite-model"] ? { rewriteModel: flags["rewrite-model"] } : {}),
    };
    const existingIndex = config.rules.findIndex((r) => r.match === rule.match);
    if (existingIndex === -1) {
      config.rules.push(rule); // new rules are lowest priority by default; reorder in config.json if needed
    } else {
      config.rules[existingIndex] = rule;
    }
    saveConfig(config);
    console.log(`Added/updated rule for "${rule.match}"`);
    break;
  }

  case "remove": {
    if (!flags.match) {
      console.error("Usage: prefixrouter remove --match <pattern>");
      process.exit(1);
    }
    const { config, save: saveConfig } = loadEditable();
    const before = config.rules.length;
    config.rules = config.rules.filter((r) => r.match !== flags.match);
    saveConfig(config);
    console.log(before === config.rules.length ? "No rule matched." : `Removed rule for "${flags.match}"`);
    break;
  }

  default:
    console.log(`PrefixRouter - Anthropic-compatible inference router

Usage:
  prefixrouter serve [--port 8787] [--host <address>]   (host: default all interfaces; also PREFIXROUTER_HOST or config "host")
  prefixrouter list
  prefixrouter stats [--days 7] [--by day,simple,endpoint]   (Markdown table to stdout)
  prefixrouter burn [--days 14]   (daily plan-credit use vs monthly credit / 30; exits 1 when over budget)
  prefixrouter subscriptions   |   subscription add --provider P --from YYYY-MM-DD [--to D] --fee N --credit N
  prefixrouter prices   |   price add --provider P --name UPSTREAM_MODEL --from YYYY-MM-DD [--to D] [--model FRIENDLY] --input N --cache-read N --cache-write N --output N
      [--peak-input N --peak-cache-read N --peak-cache-write N --peak-output N --peak-days 1-5 --peak-hours 12-18]   (peak window in UTC, ISO weekdays, hours start-inclusive/end-exclusive)
  prefixrouter endpoint add --name <name> --target <url> --shapes <anthropic|openai|anthropic,openai> [--api-key-env NAME] [--api-key KEY]
  prefixrouter endpoint remove --name <name>
  prefixrouter add --match <pattern> --endpoint <name> [--strip-prefix | --replace-prefix STR | --rewrite-model NAME]
  prefixrouter remove --match <pattern>
  prefixrouter config check   (validate the config and any layers; exit 1 on errors)
  prefixrouter onecli-setup --url <OneCLI URL> --agent <id> --proxy <host:port> --env-out <file> --ca-out <file>
                              (one-shot: fetch this client's OneCLI access token + CA with the personal API key,
                               read from the terminal or stdin and never stored)
  With "layers" in the config, endpoint/add/remove edit only the last layer (the user's file).

Patterns: exact model name ("ollama/kimi-k2.6:cloud") or prefix wildcard ("anthropic/*").
Rules are matched in config order (top to bottom); the first match wins, so put
more specific rules above broader ones. Reorder rules by editing config.json directly.

Model name sent upstream (pick at most one, else the model is passed through unchanged):
  --strip-prefix          "foo/bar" -> "bar"
  --replace-prefix STR    "foo/bar" -> "STRbar"
  --rewrite-model NAME    always send exactly "NAME"

Requests arrive Anthropic-shaped. An endpoint's --shapes lists which shapes it
accepts natively; if "anthropic" is among them the request is forwarded as-is,
otherwise it's converted to "openai" (the only other shape supported).
Set ANTHROPIC_BASE_URL=http://localhost:8787 in NanoClaw to route through this server.`);
}
