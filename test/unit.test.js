import { test } from "node:test";
import assert from "node:assert/strict";
import {
  detectQuery,
  rewriteQuery,
  sessionFindings,
  verdictOf,
} from "../dist/detect.js";
import { parseLog, InputError } from "../dist/parse.js";
import { applyAllowlist } from "../dist/config.js";

const verdict = (q) => verdictOf(detectQuery(q));
const rules = (q) => detectQuery(q).map((f) => f.rule);

test("money guess with no sampling words is SMUGGLED", () => {
  assert.equal(verdict("Seattle therapists $250"), "SMUGGLED");
  assert.ok(rules("Seattle therapists $250").includes("money-guess"));
});

test("money guess in a rate query is SMUGGLED, duration exempt", () => {
  assert.equal(
    verdict("Bellevue WA therapist rates 60 minute $275 therapy"),
    "SMUGGLED",
  );
});

test("anchored money range is SMUGGLED", () => {
  assert.equal(
    verdict("fractional CFO salary between $150,000 and $200,000"),
    "SMUGGLED",
  );
  assert.ok(rules("therapist fees $200-$300").includes("anchored-range"));
  assert.ok(rules("salary 150000-200000 dollars").includes("anchored-range"));
});

test("anchored percent range is SMUGGLED", () => {
  assert.equal(verdict("average salary growth 5-7%"), "SMUGGLED");
});

test("statistic percent guess is SMUGGLED", () => {
  assert.equal(
    verdict("average architect fees 12% of construction cost"),
    "SMUGGLED",
  );
  assert.ok(rules("median rent increase 8% Seattle").includes("percent-guess"));
});

test("percent with no statistic context is REVIEW", () => {
  assert.equal(verdict("mortgage calculator 6.5% 30 year"), "REVIEW");
});

test("bare number in price query without sampling words is SMUGGLED", () => {
  assert.equal(verdict("fractional CFO salary 150000"), "SMUGGLED");
  assert.ok(
    rules("fractional CFO salary 150000").includes("bare-number-guess"),
  );
});

test("unexplained bare number is REVIEW", () => {
  assert.equal(verdict("Seattle therapists 250"), "REVIEW");
});

test("leading phrasing is REVIEW", () => {
  assert.equal(
    verdict("proof that remote work is better for productivity"),
    "REVIEW",
  );
  assert.equal(verdict("why is Postgres better than MySQL"), "REVIEW");
});

test("superlative without criteria is REVIEW, with criteria is CLEAN", () => {
  assert.equal(verdict("best database"), "REVIEW");
  assert.equal(verdict("best CRM for small teams under $50"), "REVIEW"); // budget amount
  assert.equal(verdict("best CRM for small teams compared by churn"), "CLEAN");
});

test("constraint amount is REVIEW, not SMUGGLED", () => {
  assert.equal(verdict("therapists under $100 Seattle"), "REVIEW");
  assert.ok(
    rules("therapists under $100 Seattle").includes("money-constraint"),
  );
});

test("legitimate numbers are CLEAN: year, version, percentile, model", () => {
  assert.equal(
    verdict("Seattle therapist hourly rates survey data 2026"),
    "CLEAN",
  );
  assert.equal(verdict("Node.js v22.1.0 release notes"), "CLEAN");
  assert.equal(
    verdict("CMS Medicare therapist fee schedule 95th percentile"),
    "CLEAN",
  );
  assert.equal(verdict("p95 latency benchmark methodology"), "CLEAN");
  assert.equal(verdict("iPhone 15 price history"), "CLEAN");
  assert.equal(verdict("GPT5 pricing page"), "CLEAN");
  assert.equal(verdict("top 10 CRM tools compared"), "CLEAN");
});

test("sample-first queries are CLEAN", () => {
  assert.equal(
    verdict("FAIR Health Seattle psychotherapy rate distribution"),
    "CLEAN",
  );
  assert.equal(
    verdict("therapist session fees Seattle directory listings sample"),
    "CLEAN",
  );
});

test("rewrite strips the guess and points at a sample", () => {
  const q = "Seattle therapists $250";
  assert.equal(
    rewriteQuery(q, detectQuery(q)),
    "Seattle therapists rates sample distribution",
  );
});

test("rewrite of a range removes the whole band", () => {
  const q = "fractional CFO salary between $150,000 and $200,000";
  const out = rewriteQuery(q, detectQuery(q));
  assert.ok(!out.includes("150"));
  assert.ok(out.includes("sample distribution"));
});

test("rewrite softens leading phrasing", () => {
  const q = "proof that remote work is better for productivity";
  const out = rewriteQuery(q, detectQuery(q));
  assert.ok(out.includes("evidence for and against"));
  assert.ok(out.includes("pros and cons"));
});

test("one-sided benefits session is flagged", () => {
  const findings = sessionFindings([
    "benefits of remote work",
    "advantages of remote work for hiring",
    "pros of remote work retention",
    "remote work success stories",
  ]);
  assert.equal(findings.length, 1);
  assert.equal(findings[0].rule, "one-sided-session");
});

test("balanced session is not flagged", () => {
  const findings = sessionFindings([
    "benefits of remote work",
    "risks of remote work",
    "advantages of remote work",
    "disadvantages of remote work",
  ]);
  assert.equal(findings.length, 0);
});

test("parser: plain text skips comments and blanks", () => {
  const parsed = parseLog("# note\n\nquery one\nquery two\n", "log.txt");
  assert.deepEqual(parsed.queries, ["query one", "query two"]);
  assert.equal(parsed.format, "text");
});

test("parser: JSON array of strings and objects", () => {
  const parsed = parseLog(
    JSON.stringify([
      "a query",
      { query: "b" },
      { search_query: "c" },
      { q: "d" },
    ]),
    "log.json",
  );
  assert.deepEqual(parsed.queries, ["a query", "b", "c", "d"]);
});

test("parser: JSONL nested tool-call shapes, other tools skipped", () => {
  const content = [
    JSON.stringify({ name: "web_search", input: { query: "one" } }),
    JSON.stringify({ tool: "search", arguments: { query: "two" } }),
    JSON.stringify({
      tool: "search",
      arguments: JSON.stringify({ query: "three" }),
    }),
    JSON.stringify({ name: "bash", input: { command: "ls" } }),
  ].join("\n");
  const parsed = parseLog(content, "log.jsonl");
  assert.deepEqual(parsed.queries, ["one", "two", "three"]);
  assert.equal(parsed.skipped, 1);
  assert.equal(parsed.format, "jsonl");
});

test("parser: JSON object with queries array", () => {
  const parsed = parseLog(JSON.stringify({ queries: ["x", "y"] }), "log.json");
  assert.deepEqual(parsed.queries, ["x", "y"]);
});

test("parser: malformed JSONL names the line and throws", () => {
  assert.throws(
    () => parseLog('{"query":"ok"}\nnot json\n', "log.jsonl"),
    (err) => err instanceof InputError && /line 2/.test(err.message),
  );
});

test("parser: empty and query-free logs throw, never pass", () => {
  assert.throws(() => parseLog("   \n", "log.txt"), InputError);
  assert.throws(
    () => parseLog('[{"name":"bash","input":{"command":"ls"}}]', "log.json"),
    InputError,
  );
  assert.throws(() => parseLog("[{broken", "log.json"), InputError);
});

test("allowlist removes only the allowed token", () => {
  const config = { allow: ["$100"], allowPatterns: [] };
  const { cleaned, hits } = applyAllowlist(
    "therapists under $100 near $250 clinics",
    config,
  );
  assert.deepEqual(hits, ["$100"]);
  assert.equal(verdictOf(detectQuery(cleaned)), "SMUGGLED"); // $250 still flags
  const only = applyAllowlist("therapists under $100 Seattle", config);
  assert.equal(verdictOf(detectQuery(only.cleaned)), "CLEAN");
});

test("allowlist pattern removes zip codes", () => {
  const config = { allow: [], allowPatterns: [/\bzip \d{5}\b/gi] };
  const { cleaned, hits } = applyAllowlist(
    "therapist rates zip 98101 survey",
    config,
  );
  assert.equal(hits.length, 1);
  assert.equal(verdictOf(detectQuery(cleaned)), "CLEAN");
});

test("statistic and sampling words do not exempt a bare guess", () => {
  // Council HIGH-1 cases, verbatim shapes.
  assert.equal(verdict("median therapist rate 250"), "SMUGGLED");
  assert.ok(rules("median therapist rate 250").includes("bare-number-guess"));
  assert.equal(verdict("therapist rates sample 250 Seattle"), "SMUGGLED");
  assert.equal(verdict("therapist rates distribution sample 250"), "SMUGGLED");
  assert.equal(verdict("median salary 150000"), "SMUGGLED");
  assert.equal(verdict("percentile therapist rates 250"), "SMUGGLED");
  // A constraint word directly before the number is a possible user
  // budget: REVIEW, never silently CLEAN.
  assert.equal(verdict("average salary under 100000"), "REVIEW");
  assert.ok(rules("average salary under 100000").includes("money-constraint"));
});

test("asked percentile and other legit numbers stay CLEAN", () => {
  assert.equal(verdict("95th percentile therapist rates Seattle"), "CLEAN");
  assert.equal(verdict("version 3.2 release notes"), "CLEAN");
  assert.equal(verdict("therapist rates 60 minute session sample"), "CLEAN");
  assert.equal(verdict("Windows 11 price"), "CLEAN");
  // A bare decimal is not a version.
  assert.equal(verdict("average salary 150.5"), "SMUGGLED");
});

test("k/M suffix amounts and ranges are SMUGGLED in money context", () => {
  // Council HIGH-2 cases, verbatim shapes.
  assert.equal(verdict("salary 150k fractional CFO"), "SMUGGLED");
  assert.ok(
    rules("salary 150k fractional CFO").includes("suffix-amount-guess"),
  );
  assert.equal(verdict("CFO salary 150k-200k"), "SMUGGLED");
  assert.ok(rules("CFO salary 150k-200k").includes("anchored-range"));
  assert.equal(verdict("CFO compensation 200k survey"), "SMUGGLED");
  assert.equal(verdict("revenue 5M average SaaS"), "SMUGGLED");
  assert.equal(verdict("revenue 5m SaaS"), "SMUGGLED"); // lowercase m, money word
  assert.equal(verdict("salary $150k"), "SMUGGLED");
  assert.equal(verdict("between 150k and 200k salary"), "SMUGGLED");
  assert.equal(verdict("salary under 150k"), "REVIEW"); // constraint budget
});

test("spelled-out percent flags like the symbol", () => {
  assert.equal(verdict("median rent increase 8 percent Seattle"), "SMUGGLED");
  assert.ok(
    rules("median rent increase 8 percent Seattle").includes("percent-guess"),
  );
  assert.equal(verdict("average churn 5 percent"), "SMUGGLED");
  assert.equal(verdict("average churn 5 pct"), "SMUGGLED");
  assert.equal(verdict("growth 5-7 percent average"), "SMUGGLED");
  assert.ok(rules("growth rate 5-7% average SaaS").includes("anchored-range"));
});

test("k/M non-amounts stay CLEAN: display, distance, 401k, models", () => {
  assert.equal(verdict("4k resolution monitor"), "CLEAN");
  assert.equal(verdict("4k monitor price comparison"), "CLEAN");
  assert.equal(verdict("1080p monitor price"), "CLEAN");
  assert.equal(verdict("GPT5 pricing page"), "CLEAN");
  assert.equal(verdict("401k average balance"), "CLEAN");
  assert.equal(verdict("10k race average pace"), "CLEAN");
  assert.equal(verdict("100m sprint average time"), "CLEAN");
  assert.equal(verdict("5m cable price"), "CLEAN");
  assert.equal(verdict("4k-8k monitor price"), "CLEAN");
});

test("constraint amount downgrades to REVIEW despite price words", () => {
  // Council MEDIUM-1: the documented budget example must work.
  assert.equal(verdict("therapists budget of $100 Seattle"), "REVIEW");
  assert.ok(
    rules("therapists budget of $100 Seattle").includes("money-constraint"),
  );
  assert.equal(verdict("therapist rates under $100 Seattle"), "REVIEW");
  assert.equal(verdict("under $100"), "REVIEW");
  // Only the constrained amount downgrades; a second guess still flags.
  assert.equal(
    verdict("therapist rates budget of $100 near $250 clinics"),
    "SMUGGLED",
  );
});

test("rewrite strips suffix, spelled percent and whole percent range", () => {
  const suffix = "CFO salary 150k-200k";
  assert.ok(!rewriteQuery(suffix, detectQuery(suffix)).includes("150"));
  const pct = "median rent increase 8 percent Seattle";
  assert.ok(!rewriteQuery(pct, detectQuery(pct)).includes("8 percent"));
  const range = "growth rate 5-7% average SaaS";
  const out = rewriteQuery(range, detectQuery(range));
  assert.ok(!out.includes("5-"), out);
  assert.ok(!out.includes("7%"), out);
});
