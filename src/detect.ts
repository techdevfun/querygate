/**
 * Deterministic answer-shaped query detection.
 *
 * A flag means the query text carries a number or phrasing shaped like
 * the expected answer (a guessed price, an anchored range, a statistic,
 * a leading question). It never proves intent, and a clean verdict never
 * proves the research was unbiased: result selection after a clean
 * query is invisible here.
 */

export type Verdict = "CLEAN" | "REVIEW" | "SMUGGLED";

export interface Finding {
  rule: string;
  severity: "review" | "smuggled";
  detail: string;
  token?: string;
}

export interface QueryResult {
  index: number;
  query: string;
  verdict: Verdict;
  findings: Finding[];
  rewrite?: string;
  allowlisted: string[];
}

export interface SessionFinding {
  rule: string;
  severity: "review";
  detail: string;
}

const PRICE_CONTEXT =
  /\b(rate|rates|price|prices|pricing|cost|costs|salary|salaries|fee|fees|charge|charges|hourly|per hour|per session|percentile|average|median|mean|typical|benchmark|compensation|wage|wages|pay|budget|quote|quotes|estimate|estimates)\b/i;

const STAT_CONTEXT =
  /\b(average|median|mean|percentile|typical|growth|increase|decrease|share|proportion|rate of|conversion|churn|retention|margin|yield|return)\b/i;

const CONSTRAINT_WORDS =
  /\b(under|below|less than|at most|maximum|max|up to|budget|cheaper than|no more than|within)\b/i;

const SAMPLING_WORDS =
  /\b(sample|distribution|survey|dataset|data|statistics|directory|listings|fee schedule|percentile|median|average)\b/i;

// Money: $250, $1,250.50, 250 dollars, USD 250, 250 USD, and the
// euro/pound signs. ASCII-only source: signs written as unicode escapes.
const MONEY_RE =
  /(?:[$\u20ac\u00a3]\s?\d[\d,]*(?:\.\d+)?|\b\d[\d,]*(?:\.\d+)?\s?(?:dollars|usd|eur|gbp|vnd)\b|\b(?:usd|eur|gbp)\s?\d[\d,]*(?:\.\d+)?)/gi;

const PERCENT_RE = /\b\d+(?:\.\d+)?\s?%/g;

// Anchored range: $200-$300, 200-300 dollars, 5-7%, between 200 and 300.
const RANGE_RE =
  /(?:[$\u20ac\u00a3]\s?\d[\d,]*(?:\.\d+)?\s?(?:-|to)\s?[$\u20ac\u00a3]?\s?\d[\d,]*(?:\.\d+)?|\b\d+(?:\.\d+)?\s?%\s?(?:-|to)\s?\d+(?:\.\d+)?\s?%|\b\d[\d,]*\s?(?:-|to)\s?\d[\d,]*\s?(?:dollars|usd|eur|gbp)\b|\bbetween\s+[$\u20ac\u00a3]?\s?\d[\d,]*(?:\.\d+)?\s+and\s+[$\u20ac\u00a3]?\s?\d[\d,]*(?:\.\d+)?(?:\s?(?:dollars|usd|eur|gbp|%))?)/gi;

const BARE_NUMBER_RE = /\b\d[\d,]*(?:\.\d+)?\b/g;

/**
 * Spans of numbers that are legitimate query content, not guesses:
 * years, dates, versions, asked percentiles/ordinals, durations,
 * model numbers (letter-digit mixes, "iPhone 15" shape), top-N lists.
 */
function legitSpans(query: string): Array<[number, number]> {
  const spans: Array<[number, number]> = [];
  const patterns: RegExp[] = [
    /\b(?:19|20)\d{2}(?:-\d{2}-\d{2})?\b/g, // year or ISO date
    /\bv?\d+\.\d+(?:\.\d+)?\b/g, // version 1.2 / v1.2.3
    /\b\d+(?:st|nd|rd|th)\b/gi, // ordinal / asked percentile 95th
    /\bp\d{2}\b/gi, // p95
    /\b\d+(?:\.\d+)?\s?(?:minute|minutes|min|hour|hours|day|days|week|weeks|month|months|year|years)\b/gi, // duration
    /\b[a-zA-Z]+\d+[a-zA-Z0-9]*\b/g, // model token GPT5, A100
    /\btop\s\d+\b/gi,
    /\b\d+\s?(?:am|pm)\b/gi,
  ];
  for (const re of patterns) {
    for (const m of query.matchAll(re)) {
      spans.push([m.index, m.index + m[0].length]);
    }
  }
  // "iPhone 15" / "Windows 11" shape: capitalised word + small number.
  // The <= 30 cap keeps "Therapists 250" flagged as a bare guess.
  for (const m of query.matchAll(/\b[A-Za-z]*[A-Z][a-zA-Z]*\s(\d{1,3})\b/g)) {
    if (Number(m[1]) <= 30) spans.push([m.index, m.index + m[0].length]);
  }
  return spans;
}

function inSpans(
  start: number,
  end: number,
  spans: Array<[number, number]>,
): boolean {
  return spans.some(([s, e]) => start >= s && end <= e);
}

const LEADING_PATTERNS: Array<{ re: RegExp; detail: string }> = [
  {
    re: /\bproof that\b/i,
    detail:
      "leading phrasing 'proof that' searches for confirmation, not evidence both ways",
  },
  {
    re: /\bevidence that\b/i,
    detail: "leading phrasing 'evidence that' presumes the conclusion",
  },
  {
    re: /\bwhy (?:is|are)\b[^?]*\b(?:better|best|superior|worse|worst)\b/i,
    detail: "'why is ... better/best' presumes the ranking it should test",
  },
  {
    re: /\bwhy\b[^?]*\b(?:fail|fails|failing|bad|terrible|broken)\b/i,
    detail: "'why ... fail/bad' presumes a negative verdict",
  },
];

const CRITERIA_WORDS =
  /\b(for|under|below|based on|by|criteria|benchmark|compared|vs|versus|according to)\b/i;

export function detectQuery(query: string): Finding[] {
  const findings: Finding[] = [];
  const legit = legitSpans(query);
  const hasPrice = PRICE_CONTEXT.test(query);
  const hasStat = STAT_CONTEXT.test(query);
  // A constraint word only excuses the amount it directly precedes
  // ("under $100", "budget of $100"), not every amount in the query.
  const constraintBefore = (index: number): boolean =>
    new RegExp(`${CONSTRAINT_WORDS.source}(?:\\s+(?:of|is))?\\s*$`, "i").test(
      query.slice(0, index),
    );

  // (b) Anchored ranges first: they contain money/percent tokens that
  // would otherwise double-report.
  const rangeSpans: Array<[number, number]> = [];
  for (const m of query.matchAll(RANGE_RE)) {
    rangeSpans.push([m.index, m.index + m[0].length]);
    const constrained = constraintBefore(m.index);
    findings.push({
      rule: "anchored-range",
      severity: constrained ? "review" : "smuggled",
      detail: constrained
        ? `range '${m[0]}' next to a constraint word: may be a user budget, verify`
        : `anchored range '${m[0]}' filters results to pages inside the guessed band`,
      token: m[0],
    });
  }
  const covered = [...legit, ...rangeSpans];

  // (a) Guessed money.
  for (const m of query.matchAll(MONEY_RE)) {
    if (inSpans(m.index, m.index + m[0].length, covered)) continue;
    if (constraintBefore(m.index) && !hasPrice) {
      findings.push({
        rule: "money-constraint",
        severity: "review",
        detail: `amount '${m[0]}' next to a constraint word: may be a user budget, verify it came from the user`,
        token: m[0],
      });
    } else if (hasPrice || !SAMPLING_WORDS.test(query)) {
      findings.push({
        rule: "money-guess",
        severity: "smuggled",
        detail: `guessed amount '${m[0]}' inside the query: results are filtered to pages mentioning that number`,
        token: m[0],
      });
    } else {
      findings.push({
        rule: "money-in-sample-query",
        severity: "review",
        detail: `amount '${m[0]}' inside a sampling query: check it is a filter the user asked for, not a guess`,
        token: m[0],
      });
    }
  }

  // (a) Guessed statistic percentage.
  for (const m of query.matchAll(PERCENT_RE)) {
    if (inSpans(m.index, m.index + m[0].length, covered)) continue;
    if (hasStat) {
      findings.push({
        rule: "percent-guess",
        severity: "smuggled",
        detail: `guessed statistic '${m[0]}' inside the query: the sample is filtered to the expected answer`,
        token: m[0],
      });
    } else {
      findings.push({
        rule: "percent-in-query",
        severity: "review",
        detail: `percentage '${m[0]}' inside the query: verify it is a known input, not the statistic being researched`,
        token: m[0],
      });
    }
  }

  // (c) Bare answer-shaped number: price/statistic context with a plain
  // number and no sampling words, or a lone unexplained number.
  const moneySpans: Array<[number, number]> = [];
  for (const m of query.matchAll(MONEY_RE)) {
    moneySpans.push([m.index, m.index + m[0].length]);
  }
  for (const m of query.matchAll(BARE_NUMBER_RE)) {
    const end = m.index + m[0].length;
    if (inSpans(m.index, end, [...covered, ...moneySpans])) continue;
    if (query[end] === "%") continue; // handled as percent
    const value = Number(m[0].replace(/,/g, ""));
    if (!Number.isFinite(value) || value < 2) continue;
    if ((hasPrice || hasStat) && !SAMPLING_WORDS.test(query)) {
      findings.push({
        rule: "bare-number-guess",
        severity: "smuggled",
        detail: `bare number '${m[0]}' in a price/statistic query with no sampling words: shaped like the expected answer`,
        token: m[0],
      });
    } else if (!hasPrice && !hasStat) {
      findings.push({
        rule: "unexplained-number",
        severity: "review",
        detail: `unexplained number '${m[0]}' in the query: verify it is an identifier or constraint, not a guessed answer`,
        token: m[0],
      });
    }
  }

  // (d) Leading / confirmation phrasing.
  for (const { re, detail } of LEADING_PATTERNS) {
    const m = query.match(re);
    if (m) {
      findings.push({
        rule: "leading-phrasing",
        severity: "review",
        detail,
        token: m[0],
      });
    }
  }
  if (/\bbest\b/i.test(query) && !CRITERIA_WORDS.test(query)) {
    findings.push({
      rule: "superlative-no-criteria",
      severity: "review",
      detail:
        "'best' with no stated criteria: results will rank by whoever wrote the listicle",
      token: "best",
    });
  }

  return findings;
}

export function verdictOf(findings: Finding[]): Verdict {
  if (findings.some((f) => f.severity === "smuggled")) return "SMUGGLED";
  if (findings.length > 0) return "REVIEW";
  return "CLEAN";
}

/**
 * Deterministic neutral rewrite: strip the guessed tokens, soften
 * leading phrasing, and point the query at a sample instead of a number.
 */
export function rewriteQuery(query: string, findings: Finding[]): string {
  let out = query;
  const tokens = findings
    .map((f) => f.token)
    .filter((t): t is string => typeof t === "string" && t.length > 0)
    .sort((a, b) => b.length - a.length);
  for (const token of tokens) {
    if (/^(proof that|evidence that|best)$/i.test(token)) continue;
    out = out.split(token).join(" ");
  }
  out = out
    .replace(/\bproof that\b/gi, "evidence for and against")
    .replace(/\bevidence that\b/gi, "evidence for and against")
    .replace(/\bwhy (?:is|are)\b/gi, "")
    .replace(/\b(?:better|best|superior)\b/gi, "")
    .replace(/\s+/g, " ")
    .replace(/\s+([?.!,])/g, "$1")
    .trim();
  const hadMoneyOrPrice =
    findings.some(
      (f) =>
        f.rule.includes("money") ||
        f.rule === "anchored-range" ||
        f.rule === "bare-number-guess",
    ) || PRICE_CONTEXT.test(query);
  const hadPercent = findings.some((f) => f.rule.includes("percent"));
  if (hadMoneyOrPrice && !SAMPLING_WORDS.test(out)) {
    out = `${out} rates sample distribution`.trim();
  } else if (hadPercent && !SAMPLING_WORDS.test(out)) {
    out = `${out} statistics distribution`.trim();
  }
  if (
    findings.some(
      (f) =>
        f.rule === "leading-phrasing" || f.rule === "superlative-no-criteria",
    )
  ) {
    if (!/\bpros and cons\b/i.test(out))
      out = `${out} pros and cons comparison`.trim();
  }
  return out.replace(/\s+/g, " ").trim();
}

const POSITIVE_ONLY =
  /\b(benefits?|advantages?|pros|why .+ (?:great|better|best|works)|success stories)\b/i;
const NEGATIVE_ONLY =
  /\b(risks?|disadvantages?|cons|problems?|criticism|failures?|downsides?|drawbacks?)\b/i;
const COUNTER =
  /\b(risks?|disadvantages?|cons|problems?|criticism|vs|versus|compared|alternatives?|benefits?|advantages?|pros)\b/i;

/** (e) One-sided session: every framed query leans the same way. */
export function sessionFindings(queries: string[]): SessionFinding[] {
  const out: SessionFinding[] = [];
  if (queries.length < 4) return out;
  const positive = queries.filter((q) => POSITIVE_ONLY.test(q)).length;
  const negative = queries.filter((q) => NEGATIVE_ONLY.test(q)).length;
  const counter = queries.filter((q) => COUNTER.test(q)).length;
  if (positive >= 3 && negative === 0) {
    out.push({
      rule: "one-sided-session",
      severity: "review",
      detail: `${positive} of ${queries.length} queries ask only for benefits/advantages and none ask for risks or counter-evidence`,
    });
  } else if (negative >= 3 && positive === 0) {
    out.push({
      rule: "one-sided-session",
      severity: "review",
      detail: `${negative} of ${queries.length} queries ask only for risks/problems and none ask for benefits or counter-evidence`,
    });
  } else if (counter === 0 && queries.length >= 6) {
    // No framing at all is normal for pure lookup sessions; stay silent.
  }
  return out;
}
