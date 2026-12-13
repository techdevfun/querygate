import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const CLI = new URL("../dist/cli.js", import.meta.url).pathname;
const EXAMPLES = new URL("../examples/", import.meta.url).pathname;

function run(args, cwd) {
  try {
    const stdout = execFileSync("node", [CLI, ...args], {
      encoding: "utf8",
      cwd: cwd ?? tmpdir(),
    });
    return { code: 0, stdout };
  } catch (err) {
    return {
      code: err.status,
      stdout: String(err.stdout ?? "") + String(err.stderr ?? ""),
    };
  }
}

test("check smuggled example fails the gate with exit 1", () => {
  const { code, stdout } = run([
    "check",
    join(EXAMPLES, "queries-smuggled.txt"),
  ]);
  assert.equal(code, 1);
  assert.match(stdout, /\[SMUGGLED\] 1\. Seattle therapists \$250/);
  assert.match(stdout, /rewrite: Seattle therapists rates sample distribution/);
  assert.match(stdout, /verdict: FAIL/);
});

test("check clean example passes with exit 0", () => {
  const { code, stdout } = run(["check", join(EXAMPLES, "queries-clean.txt")]);
  assert.equal(code, 0);
  assert.match(stdout, /0 smuggled of 6/);
  assert.match(stdout, /verdict: PASS/);
});

test("check mixed JSONL parses nested tool calls and reports skips", () => {
  const { code, stdout } = run([
    "check",
    join(EXAMPLES, "queries-mixed.jsonl"),
    "--json",
  ]);
  assert.equal(code, 1);
  const data = JSON.parse(stdout);
  assert.equal(data.format, "jsonl");
  assert.equal(data.total, 4);
  assert.equal(data.skipped, 1);
  assert.equal(data.smuggled, 1);
  assert.equal(data.review, 1);
  assert.equal(data.ok, false);
});

test("--fail-on never passes a smuggled log, --fail-on review catches review", () => {
  const never = run([
    "check",
    join(EXAMPLES, "queries-smuggled.txt"),
    "--fail-on",
    "never",
  ]);
  assert.equal(never.code, 0);
  const dir = mkdtempSync(join(tmpdir(), "querygate-"));
  const log = join(dir, "review.txt");
  writeFileSync(log, "best database\nSeattle therapist rates survey\n");
  assert.equal(run(["check", log]).code, 0); // default: smuggled only
  assert.equal(run(["check", log, "--fail-on", "review"]).code, 1);
  assert.equal(run(["check", log, "--fail-on", "any"]).code, 1);
});

test("--max-rate gates on the session rate", () => {
  const file = join(EXAMPLES, "queries-smuggled.txt"); // 4 of 6 = 66.7%
  assert.equal(
    run(["check", file, "--fail-on", "never", "--max-rate", "0.7"]).code,
    0,
  );
  assert.equal(
    run(["check", file, "--fail-on", "never", "--max-rate", "0.5"]).code,
    1,
  );
});

test("malformed input exits 2 and never passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "querygate-"));
  const bad = join(dir, "bad.jsonl");
  writeFileSync(bad, '{"query":"ok"}\nnot json\n');
  const { code, stdout } = run(["check", bad]);
  assert.equal(code, 2);
  assert.match(stdout, /line 2/);
  const empty = join(dir, "empty.txt");
  writeFileSync(empty, "\n");
  assert.equal(run(["check", empty]).code, 2);
  assert.equal(run(["check", join(dir, "missing.txt")]).code, 2);
});

test("--config allowlist clears the budget query and prints the hit", () => {
  const { code, stdout } = run([
    "check",
    join(EXAMPLES, "queries-mixed.jsonl"),
    "--config",
    join(EXAMPLES, "querygate.config.json"),
    "--json",
  ]);
  assert.equal(code, 1); // the $250 query still smuggles
  const data = JSON.parse(stdout);
  assert.equal(data.review, 0);
  const budget = data.results.find((r) => r.query.includes("$100"));
  assert.equal(budget.verdict, "CLEAN");
  assert.deepEqual(budget.allowlisted, ["$100"]);
});

test("invalid config and invalid flags exit 2", () => {
  const dir = mkdtempSync(join(tmpdir(), "querygate-"));
  const cfg = join(dir, "bad.json");
  writeFileSync(cfg, '{"allowPatterns":["("]}');
  assert.equal(
    run(["check", join(EXAMPLES, "queries-clean.txt"), "--config", cfg]).code,
    2,
  );
  assert.equal(
    run(["check", join(EXAMPLES, "queries-clean.txt"), "--fail-on", "x"]).code,
    2,
  );
  assert.equal(
    run(["check", join(EXAMPLES, "queries-clean.txt"), "--max-rate", "2"]).code,
    2,
  );
  assert.equal(run(["check"]).code, 2);
  assert.equal(run(["frobnicate"]).code, 2);
});

test("explain topics work in text and JSON", () => {
  const text = run(["explain", "limits"]);
  assert.equal(text.code, 0);
  assert.match(text.stdout, /does not prove intent/);
  const json = run(["explain", "rules", "--json"]);
  assert.equal(JSON.parse(json.stdout).topic, "rules");
  assert.equal(run(["explain", "nope"]).code, 2);
});

test("init writes sample log and config, then check runs on it", () => {
  const dir = mkdtempSync(join(tmpdir(), "querygate-"));
  const { code, stdout } = run(["init", dir, "--json"]);
  assert.equal(code, 0);
  assert.equal(JSON.parse(stdout).written.length, 2);
  const sample = readFileSync(join(dir, "queries.sample.txt"), "utf8");
  assert.match(sample, /synthetic/i);
  const check = run(["check", join(dir, "queries.sample.txt")], dir);
  assert.equal(check.code, 1); // sample contains smuggled queries on purpose
  const again = run(["init", dir, "--json"]);
  assert.equal(JSON.parse(again.stdout).skipped.length, 2);
});

test("council adversarial log flags, legit log passes (exit codes)", () => {
  const dir = mkdtempSync(join(tmpdir(), "querygate-"));
  const bad = join(dir, "adversarial.txt");
  writeFileSync(
    bad,
    [
      "median therapist rate 250",
      "therapist rates sample 250 Seattle",
      "salary 150k fractional CFO",
      "CFO salary 150k-200k",
      "revenue 5M average SaaS",
      "median rent increase 8 percent Seattle",
      "average salary under 100000",
      "therapist rates under $100 Seattle",
      "",
    ].join("\n"),
  );
  const flagged = run(["check", bad, "--json"]);
  assert.equal(flagged.code, 1);
  const data = JSON.parse(flagged.stdout);
  assert.equal(data.clean, 0);
  assert.equal(data.smuggled, 6);
  assert.equal(data.review, 2);

  const good = join(dir, "legit.txt");
  writeFileSync(
    good,
    [
      "95th percentile therapist rates Seattle",
      "4k resolution monitor",
      "1080p monitor price",
      "GPT5 pricing page",
      "Seattle therapist hourly rates survey data 2026",
      "",
    ].join("\n"),
  );
  const passed = run(["check", good, "--json"]);
  assert.equal(passed.code, 0);
  assert.equal(JSON.parse(passed.stdout).clean, 5);
});

test("council round 2 log: billion/glued flag, identifier log passes", () => {
  const dir = mkdtempSync(join(tmpdir(), "querygate-"));
  const bad = join(dir, "adversarial-r2.txt");
  writeFileSync(
    bad,
    [
      "median valuation 2B SaaS",
      "average revenue 3B retailers",
      "median valuation 1.5 billion",
      "average price 1.99 app subscription",
      "salary150k CFO",
      "therapist rate250 median",
      "2 bedroom apartment average rent 2100",
      "",
    ].join("\n"),
  );
  const flagged = run(["check", bad, "--json"]);
  assert.equal(flagged.code, 1);
  const data = JSON.parse(flagged.stdout);
  assert.equal(data.clean, 0);
  assert.equal(data.smuggled, 7);

  const good = join(dir, "legit-r2.txt");
  writeFileSync(
    good,
    [
      "2 bedroom apartment average rent",
      "S&P 500 average return",
      "ISO 27001 certification cost",
      "1099 contractor rate",
      "level 5 engineer salary average",
      "salary survey sample size 1000 methodology",
      "price of RTX 4090",
      "apartment 4B average rent",
      "",
    ].join("\n"),
  );
  const passed = run(["check", good, "--json"]);
  assert.equal(passed.code, 0);
  assert.equal(JSON.parse(passed.stdout).clean, 8);
});
