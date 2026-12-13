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
