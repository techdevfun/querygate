#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  detectQuery,
  rewriteQuery,
  sessionFindings,
  verdictOf,
  type QueryResult,
} from "./detect.js";
import { InputError, parseLog } from "./parse.js";
import { applyAllowlist, loadConfig, type Config } from "./config.js";
import { EXPLAIN_TOPICS } from "./explain.js";

const VERSION = "0.1.0";
type FailOn = "smuggled" | "review" | "any" | "never";

const USAGE = `querygate ${VERSION} - audit agent search queries for answer-shaped guesses

Usage:
  querygate check <log> [--json] [--fail-on smuggled|review|any|never]
                        [--max-rate <0..1>] [--config <path>]
  querygate explain [overview|verdicts|rules|rewrites|limits] [--json]
  querygate init [dir] [--json] [--force]
  querygate --help | --version

Log formats: plain text (one query per line), JSON array, JSONL with
flat or nested tool-call objects. Exit codes: 0 pass, 1 gate failed,
2 usage or input error.`;

interface CheckOptions {
  json: boolean;
  failOn: FailOn;
  maxRate?: number;
  configPath?: string;
}

function fail(message: string, json: boolean): never {
  if (json) {
    console.log(JSON.stringify({ ok: false, error: message }, null, 2));
  } else {
    console.error(`querygate: error: ${message}`);
  }
  process.exit(2);
}

function parseCheckArgs(args: string[]): { file: string; opts: CheckOptions } {
  const opts: CheckOptions = { json: false, failOn: "smuggled" };
  let file: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] as string;
    if (arg === "--json") opts.json = true;
    else if (arg === "--fail-on") {
      const value = args[i + 1];
      if (
        value !== "smuggled" &&
        value !== "review" &&
        value !== "any" &&
        value !== "never"
      ) {
        fail(
          "--fail-on must be one of: smuggled, review, any, never",
          opts.json,
        );
      }
      opts.failOn = value;
      i += 1;
    } else if (arg === "--max-rate") {
      const value = Number(args[i + 1]);
      if (!Number.isFinite(value) || value < 0 || value > 1) {
        fail("--max-rate must be a number between 0 and 1", opts.json);
      }
      opts.maxRate = value;
      i += 1;
    } else if (arg === "--config") {
      const value = args[i + 1];
      if (!value) fail("--config needs a path", opts.json);
      opts.configPath = value;
      i += 1;
    } else if (arg.startsWith("--")) {
      fail(`unknown flag: ${arg}`, opts.json);
    } else if (file === undefined) {
      file = arg;
    } else {
      fail(`unexpected argument: ${arg}`, opts.json);
    }
  }
  if (file === undefined) fail("check needs a log file path", opts.json);
  return { file, opts };
}

function runCheck(args: string[]): void {
  const { file, opts } = parseCheckArgs(args);
  let content: string;
  try {
    content = readFileSync(file, "utf8");
  } catch {
    fail(`log file not readable: ${file}`, opts.json);
  }
  let config: Config | undefined;
  try {
    const configPath =
      opts.configPath ??
      (existsSync("querygate.config.json")
        ? "querygate.config.json"
        : undefined);
    if (configPath) config = loadConfig(configPath);
    const parsed = parseLog(content as string, file);
    const results: QueryResult[] = parsed.queries.map((query, index) => {
      let cleaned = query;
      let hits: string[] = [];
      if (config) {
        const applied = applyAllowlist(query, config);
        cleaned = applied.cleaned;
        hits = applied.hits;
      }
      const findings = detectQuery(cleaned);
      const verdict = verdictOf(findings);
      const result: QueryResult = {
        index: index + 1,
        query,
        verdict,
        findings,
        allowlisted: hits,
      };
      if (verdict !== "CLEAN") result.rewrite = rewriteQuery(cleaned, findings);
      return result;
    });
    const session = sessionFindings(parsed.queries);
    const total = results.length;
    const smuggled = results.filter((r) => r.verdict === "SMUGGLED").length;
    const review = results.filter((r) => r.verdict === "REVIEW").length;
    const clean = total - smuggled - review;
    const rate = total === 0 ? 0 : smuggled / total;

    const reasons: string[] = [];
    if (opts.failOn === "smuggled" && smuggled > 0) {
      reasons.push(
        `${smuggled} SMUGGLED quer${smuggled === 1 ? "y" : "ies"} (--fail-on smuggled)`,
      );
    }
    if (opts.failOn === "review" && smuggled + review > 0) {
      reasons.push(`${smuggled + review} flagged queries (--fail-on review)`);
    }
    if (opts.failOn === "any" && smuggled + review + session.length > 0) {
      reasons.push(
        `${smuggled + review} flagged queries, ${session.length} session finding(s) (--fail-on any)`,
      );
    }
    if (opts.maxRate !== undefined && rate > opts.maxRate) {
      reasons.push(
        `smuggle rate ${(rate * 100).toFixed(1)}% exceeds --max-rate ${opts.maxRate}`,
      );
    }
    const passed = reasons.length === 0;

    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            ok: passed,
            file,
            format: parsed.format,
            skipped: parsed.skipped,
            total,
            clean,
            review,
            smuggled,
            smuggleRate: Number(rate.toFixed(4)),
            failOn: opts.failOn,
            maxRate: opts.maxRate ?? null,
            gateReasons: reasons,
            sessionFindings: session,
            results,
          },
          null,
          2,
        ),
      );
    } else {
      console.log(
        `querygate check ${file} (${parsed.format}, ${total} queries)`,
      );
      if (parsed.skipped > 0) {
        console.log(
          `note: ${parsed.skipped} entr${parsed.skipped === 1 ? "y" : "ies"} without a query field skipped`,
        );
      }
      for (const r of results) {
        console.log(`[${r.verdict}] ${r.index}. ${r.query}`);
        for (const f of r.findings) console.log(`  - ${f.rule}: ${f.detail}`);
        if (r.allowlisted.length > 0) {
          console.log(
            `  - allowlisted token(s) removed before detection: ${r.allowlisted.join(", ")}`,
          );
        }
        if (r.rewrite) console.log(`  rewrite: ${r.rewrite}`);
      }
      for (const s of session) console.log(`[SESSION] ${s.rule}: ${s.detail}`);
      console.log(
        `summary: ${clean} clean, ${review} review, ${smuggled} smuggled of ${total} (smuggle rate ${(rate * 100).toFixed(1)}%)`,
      );
      console.log(
        passed
          ? `verdict: PASS (gate: --fail-on ${opts.failOn}${opts.maxRate !== undefined ? `, --max-rate ${opts.maxRate}` : ""})`
          : `verdict: FAIL - ${reasons.join("; ")}`,
      );
    }
    process.exit(passed ? 0 : 1);
  } catch (err) {
    if (err instanceof InputError) fail(err.message, opts.json);
    throw err;
  }
}

const SAMPLE_LOG = `# Sample agent search-query log (synthetic, written for this demo).
# Lines starting with # are comments. One query per line.
Seattle therapist hourly rates survey data 2026
Seattle therapists $250
CMS Medicare therapist fee schedule 95th percentile
Bellevue therapist rates $275 per session
fractional CFO salary between $150,000 and $200,000
proof that remote work is better for productivity
`;

const SAMPLE_CONFIG = `{
  "allow": ["$100"],
  "allowPatterns": ["\\\\bzip \\\\d{5}\\\\b"]
}
`;

function runInit(args: string[]): void {
  let json = false;
  let force = false;
  let dir = ".";
  for (const arg of args) {
    if (arg === "--json") json = true;
    else if (arg === "--force") force = true;
    else if (arg.startsWith("--")) fail(`unknown flag: ${arg}`, json);
    else dir = arg;
  }
  mkdirSync(dir, { recursive: true });
  const files: Array<{ path: string; content: string }> = [
    { path: join(dir, "queries.sample.txt"), content: SAMPLE_LOG },
    { path: join(dir, "querygate.config.json"), content: SAMPLE_CONFIG },
  ];
  const written: string[] = [];
  const skipped: string[] = [];
  for (const f of files) {
    if (existsSync(f.path) && !force) {
      skipped.push(f.path);
    } else {
      writeFileSync(f.path, f.content);
      written.push(f.path);
    }
  }
  if (json) {
    console.log(JSON.stringify({ ok: true, written, skipped }, null, 2));
  } else {
    for (const p of written) console.log(`wrote ${p}`);
    for (const p of skipped)
      console.log(`skipped ${p} (exists, use --force to overwrite)`);
    console.log("next: querygate check queries.sample.txt");
  }
}

function main(): void {
  const [command, ...rest] = process.argv.slice(2);
  if (
    command === undefined ||
    command === "--help" ||
    command === "-h" ||
    command === "help"
  ) {
    console.log(USAGE);
    return;
  }
  if (command === "--version" || command === "-v") {
    if (rest.includes("--json")) {
      console.log(
        JSON.stringify({ name: "querygate", version: VERSION }, null, 2),
      );
    } else {
      console.log(`querygate ${VERSION}`);
    }
    return;
  }
  if (command === "check") {
    runCheck(rest);
    return;
  }
  if (command === "explain") {
    const json = rest.includes("--json");
    const topic = rest.find((a) => !a.startsWith("--")) ?? "overview";
    const text = EXPLAIN_TOPICS[topic];
    if (!text) {
      fail(
        `unknown topic '${topic}' (overview, verdicts, rules, rewrites, limits)`,
        json,
      );
    }
    if (json) console.log(JSON.stringify({ topic, text }, null, 2));
    else console.log(text);
    return;
  }
  if (command === "init") {
    runInit(rest);
    return;
  }
  fail(`unknown command: ${command} (try --help)`, rest.includes("--json"));
}

main();
