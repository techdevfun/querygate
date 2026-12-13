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
  /\b(rate|rates|price|prices|pricing|cost|costs|salary|salaries|fee|fees|charge|charges|hourly|per hour|per session|percentile|average|median|mean|typical|benchmark|compensation|wage|wages|pay|budget|quote|quotes|estimate|estimates|revenue|income|earnings|rent|valuation|worth|market cap|market capitalization|gdp|sales|profit|profits|funding|debt|assets|turnover|balance)\b/i;

const STAT_CONTEXT =
  /\b(average|median|mean|percentile|typical|growth|increase|decrease|share|proportion|rate of|conversion|churn|retention|margin|yield|return)\b/i;

const CONSTRAINT_WORDS =
  /\b(under|below|less than|at most|maximum|max|up to|budget|cheaper than|no more than|within)\b/i;

// Sampling words describe where a sample comes from. Statistic words
// (median, average, percentile) are deliberately NOT here: they name
// the statistic being researched, so they must never exempt a guessed
// number sitting next to them ("median therapist rate 250").
const SAMPLING_WORDS =
  /\b(sample|distribution|survey|dataset|data|statistics|directory|listings|fee schedule)\b/i;

// Rewrite-only: a query already framed around a statistic or a sample
// does not need "rates sample distribution" appended again.
const SAMPLE_OR_STAT_WORDS =
  /\b(sample|distribution|survey|dataset|data|statistics|directory|listings|fee schedule|percentile|median|average)\b/i;

// Scale suffix shared by money, suffix and range amounts:
// 150k, 5M, 2B, 5bn, 1.5 billion, 2 trillion. Spelled forms included
// because "median valuation 1.5 billion" is the same guess as "1.5B".
const SCALE = String.raw`(?:[Tt]housand|[Mm]illion|[Bb]illion|[Tt]rillion|bn|BN|Bn|tn|TN|Tn|[kKmMbBtT])`;

// Money: $250, $1,250.50, $2B, 250 dollars, 2 billion dollars,
// USD 250, 250 USD, and the euro/pound signs. ASCII-only source:
// signs written as unicode escapes.
const MONEY_RE = new RegExp(
  String.raw`(?:[$\u20ac\u00a3]\s?\d[\d,]*(?:\.\d+)?(?:\s?${SCALE}\b)?|\b\d[\d,]*(?:\.\d+)?\s?(?:${SCALE}\s+)?(?:dollars|usd|eur|gbp|vnd)\b|\b(?:usd|eur|gbp)\s?\d[\d,]*(?:\.\d+)?(?:\s?${SCALE}\b)?)`,
  "gi",
);

// Percent, symbol or spelled out: 5%, 8 percent, 8 pct, 8 per cent.
const PERCENT_RE = /\b\d+(?:\.\d+)?\s?(?:%|percent\b|pct\b|per cent\b)/g;

// Suffix amount: 150k, 150K, 5M, 2B, 5bn, 1.5 billion, $150k.
// A lowercase m only counts as million next to explicit money words
// (see detectQuery), because it also means metres ("5m cable").
// Unit shapes that reuse the letter ("apartment 4B", "size 2T") are
// legit spans and never reach the suffix detector.
const SUFFIX_AMOUNT_RE = new RegExp(
  String.raw`(?:[$\u20ac\u00a3]\s?)?\b\d[\d,]*(?:\.\d+)?\s?${SCALE}\b`,
  "g",
);
const LOWER_M_MONEY_WORDS =
  /\b(salary|salaries|revenue|income|earnings|compensation|valuation|budget|rent|wage|wages|price|prices|cost|costs|rate|rates|fee|fees|pay|charge|charges)\b/i;
// Length words keep a lowercase m a measurement ("cable price 5m")
// unless a strong money word says otherwise ("median home price 1.2m"
// has no length word and flags; "salary 5m" flags either way).
const LENGTH_WORDS =
  /\b(cable|desk|table|sofa|rug|curtain|long|wide|tall|deep|meters?|metres?|length|width|height)\b/i;
const STRONG_MONEY_WORDS =
  /\b(salary|salaries|revenue|income|earnings|compensation|valuation|budget|wage|wages)\b/i;

// Anchored range: $200-$300, 200-300 dollars, 5-7%, 5-7 percent,
// 150k-200k, 1B-2B, 1.5 billion to 2 billion, between 200 and 300,
// between 150k and 200k, between 1B and 2B.
const RANGE_RE = new RegExp(
  String.raw`(?:[$\u20ac\u00a3]\s?\d[\d,]*(?:\.\d+)?(?:\s?${SCALE}\b)?\s?(?:-|\u2013|to)\s?[$\u20ac\u00a3]?\s?\d[\d,]*(?:\.\d+)?(?:\s?${SCALE}\b)?|\b\d+(?:\.\d+)?\s?(?:%|percent|pct)?\s?(?:-|\u2013|to)\s?\d+(?:\.\d+)?\s?(?:%|percent\b|pct\b)|\b\d[\d,]*(?:\.\d+)?\s?${SCALE}\s?(?:-|\u2013|to)\s?\d[\d,]*(?:\.\d+)?\s?${SCALE}\b(?:\s?(?:dollars|usd|eur|gbp))?|\b\d[\d,]*\s?(?:-|\u2013|to)\s?\d[\d,]*\s?(?:dollars|usd|eur|gbp)\b|\bbetween\s+[$\u20ac\u00a3]?\s?\d[\d,]*(?:\.\d+)?(?:\s?${SCALE}\b)?\s+and\s+[$\u20ac\u00a3]?\s?\d[\d,]*(?:\.\d+)?(?:\s?${SCALE}\b)?(?:\s?(?:dollars|usd|eur|gbp|%|percent|pct))?)`,
  "gi",
);

// Glued word-number: "salary150k", "rate250", "valuation2B". A
// price/statistic word glued to its guess must not earn the
// model-token exemption ("GPT5"). Group 1 is the word, group 2 the
// amount. The generic lowercase form is handled in detectQuery.
const GLUED_PRICE_WORDS = new Set([
  "salary",
  "salaries",
  "rate",
  "rates",
  "price",
  "prices",
  "pricing",
  "cost",
  "costs",
  "fee",
  "fees",
  "wage",
  "wages",
  "pay",
  "rent",
  "revenue",
  "income",
  "earnings",
  "compensation",
  "valuation",
  "budget",
  "charge",
  "charges",
  "median",
  "average",
  "mean",
  "typical",
  "benchmark",
  "quote",
  "estimate",
  "worth",
  "profit",
  "sales",
  "balance",
]);
const GLUED_RE = new RegExp(
  String.raw`\b([A-Za-z]+)[$\u20ac\u00a3]?(\d[\d,]*(?:\.\d+)?(?:\s?${SCALE})?)\b`,
  "g",
);
// Lowercase glued prefixes that are known models/identifiers, so
// "iphone15 price" and "iso27001 cost" stay CLEAN while an unknown
// glued word carrying a large number in a price query is REVIEW.
const GLUED_KNOWN_PREFIXES = new Set([
  "gpt",
  "iphone",
  "ipad",
  "macbook",
  "galaxy",
  "pixel",
  "rtx",
  "gtx",
  "rx",
  "arc",
  "ryzen",
  "xbox",
  "playstation",
  "ps",
  "nintendo",
  "soc",
  "iso",
  "iec",
  "nist",
  "node",
  "python",
  "java",
  "golang",
  "rust",
  "windows",
  "macos",
  "ios",
  "android",
  "chrome",
  "firefox",
  "safari",
  "ubuntu",
  "debian",
  "postgres",
  "postgresql",
  "mysql",
  "redis",
  "docker",
  "kubernetes",
  "php",
  "ruby",
  "typescript",
  "react",
  "angular",
  "vue",
  "sha",
  "aes",
  "rsa",
  "md",
  "base",
  "utf",
  "ipv",
  "http",
  "oauth",
  "wifi",
  "usb",
  "html",
  "css",
  "office",
  "version",
  "phase",
  "stage",
  "round",
  "step",
  "tier",
  "class",
  "type",
  "series",
  "model",
  "level",
  "grade",
  "band",
  "zip",
  "route",
  "chapter",
  "form",
  "section",
  "fortune",
  "russell",
  "nasdaq",
  "bedroom",
  "bathroom",
  "room",
  "unit",
  "suite",
  "apartment",
  "floor",
  "gate",
  "sample",
  "rating",
  "age",
  "size",
  "per",
  "top",
  "q",
]);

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
    // Version only when marked as one: v1.2.3, 1.2.3, "version 3.2".
    // A bare decimal ("average salary 150.5") is not a version.
    /\bv\d+(?:\.\d+)*\b/gi,
    /\b\d+\.\d+\.\d+\b/g,
    /\bversion\s+\d+(?:\.\d+)?\b/gi,
    /\b\d+(?:st|nd|rd|th)\b/gi, // ordinal / asked percentile 95th
    /\bp\d{2}\b/gi, // p95
    /\b\d+(?:\.\d+)?\s?(?:second|seconds|sec|minute|minutes|min|hour|hours|day|days|week|weeks|month|months|year|years)\b/gi, // duration
    /\b[a-zA-Z]+\d+[a-zA-Z0-9]*\b/g, // model token GPT5, A100
    /\btop\s\d+\b/gi,
    /\b\d+\s?(?:am|pm)\b/gi,
    /\b401\s?\(k\)|\b401k\b/gi, // retirement plan name, not an amount
    /\b\d{3,4}[pi]\b/gi, // display resolution 1080p, 720p
    // Display sizes: "4k resolution monitor", "monitor 4k". A bare
    // "salary 8k" has no display word and still flags.
    /\b[248]k\s+(?:resolution|monitor|display|tv|video|camera)\b/gi,
    /\b(?:resolution|monitor|display|tv|video|camera)\s+[248]k\b/gi,
    // Distances and lengths: "10k race", "100m sprint", "5m cable".
    /\b\d+(?:\.\d+)?\s?[km]\s+(?:race|run|running|sprint|freestyle|butterfly|backstroke|marathon|meters?|metres?|cable|long|wide|tall|deep)\b/gi,
    // --- Identifier / count shapes that are not the answer being
    // researched. Each pattern is anchored to its identifier word
    // and requires a plain integer, so a guessed amount next to it
    // ("2 bedroom apartment average rent 2100", "level 5 salary
    // average 150k") still flags on the guess itself. ---
    // Bedroom/bath counts: "2 bedroom apartment average rent".
    /\b\d{1,2}(?:\.\d+)?\s?-?\s?(?:bedrooms?|bathrooms?|bed|bath|br|ba)\b/gi,
    /\b(?:bedrooms?|bathrooms?)\s?\d+\b/gi,
    // Unit designators: "apartment 4B", "unit 12A", "room 250",
    // "2B apartment". A letter suffix only on a short number, so
    // "suite 150k" cannot hide an amount.
    /\b(?:apartment|apt|unit|suite|room|building|floor|gate|terminal)\s#?(?:\d{1,2}[a-z]|\d{3,4})\b/gi,
    /\b\d{1,2}[a-z]\s+(?:apartment|unit|suite|building)\b/gi,
    /\b\d[bB]\s+pencil\b/gi,
    /\bsize\s?\d{1,2}(?:\.\d+)?[a-z]?\b/gi, // "size 2T", "shoe size 10.5"
    // Index / universe names: "S&P 500 average return",
    // "fortune 500 salary average", "average salary 50 states".
    /\bs&p\s?\d{2,4}\b/gi,
    /\b(?:fortune|russell|nasdaq|dow(?:\s+jones)?|ftse|nikkei|hang\s+seng)\s?\d{2,4}\b/gi,
    /\b\d{1,2}\s+states\b/gi,
    // Standards and document identifiers: "ISO 27001 cost",
    // "chapter 11 bankruptcy cost", "form 1099 rate", "1099 rate".
    /\b(?:iso|iec|nist|ansi|astm|ieee)\s?\d{2,5}(?:-\d+)?\b/gi,
    /\b(?:chapter|article|title|series|type)\s?-?\s?\d{1,2}[a-z]?\b/gi,
    /\b(?:section|form|rule|regulation|part|appendix)\s?-?\s?\d{1,4}[a-z]?\b/gi,
    /\b1099(?:-[a-z]+)?\b/gi,
    // Zip and route: "therapist rates 90210 zip", "zip code 10001",
    // "route 66 hotels average price", "i-95 hotels".
    /\bzip(?:\s+code)?\s?\d{5}(?:-\d{4})?\b/gi,
    /\b\d{5}(?:-\d{4})?\s+zip(?:\s+code)?\b/gi,
    /\b(?:route|highway|hwy|interstate|exit)\s?\d+[a-z]?\b/gi,
    /\bi-\d+\b/gi,
    // Level / grade / band numbers: "level 5 engineer salary
    // average", "salary band grade 7 average", "phase 2 cost".
    /\b(?:level|grade|band|step|tier|class|rank|phase|stage|round|wave)\s?-?\s?\d{1,2}\b/gi,
    /\bcohort\s+(?:19|20)\d{2}\b/gi,
    // Sample sizes: "sample size 1000", "n=500 survey",
    // "sample of 1000", "500 respondents".
    /\bsample\s+size\s?(?:of\s+)?\d[\d,]*\b/gi,
    /\bsample\s+of\s+\d[\d,]*\b/gi,
    /\bn\s?=\s?\d[\d,]*\b/gi,
    /\b\d[\d,]*\s+(?:respondents|participants|responses|households)\b/gi,
    // Per-N denominators: "price per 100 units average",
    // "average rate per 100000 population".
    /\bper\s+(?:10|100|1,?000|10,?000|100,?000|1,?000,?000)\b/gi,
    /\bper\s+\d[\d,]*\s+(?:units|items|population|residents|people|households|ounces|oz|grams|kg|pounds|lbs|liters|gallons|employees|students|patients)\b/gi,
    // Age bands: "average salary age 25 to 34", "ages 25-34",
    // "25-34 years old".
    /\bages?\s+\d{1,3}(?:\s?(?:to|-|\u2013)\s?\d{1,3})?\b/gi,
    /\b\d{1,3}\s?-\s?\d{1,3}\s+years?\s+old\b/gi,
    /\b\d{1,3}\s+years?\s+old\b/gi,
    // Ratings: "average rating 4.5 stars", "4.5 star hotels",
    // "4.5/5 rating". A guessed price next to it still flags.
    /\brating\s+\d(?:\.\d+)?(?:\s?\/\s?5)?\b/gi,
    /\b\d(?:\.\d+)?\s?-?\s?stars?\b/gi,
    // Named product versions: "Node 22.1", "Python 3.12",
    // "Ubuntu 24.04", "iOS 17.4 price". A bare decimal next to a
    // price word ("average price 1.99") is not a version.
    /\b(?:node(?:\.js)?|python|java|golang|rust|ubuntu|debian|macos|ios|android|chrome|firefox|safari|postgres(?:ql)?|mysql|redis|docker|kubernetes|php|ruby|typescript|react|angular|vue|dotnet)\s+v?\d+(?:\.\d+)*\b/gi,
    /\brelease\s+v?\d+(?:\.\d+)*\b/gi,
    // GPU / CPU models: "price of RTX 4090", "RX 7800 XT price",
    // "Ryzen 9 price", "Core i9 price", "Office 365 price".
    /\b(?:rtx|gtx|rx|arc)\s?\d{3,4}(?:\s?(?:ti|xt|super))?\b/gi,
    /\bryzen\s[3579]\b/gi,
    /\bcore\s?i[3579]\b/gi,
    /\b(?:office|microsoft)\s365\b/gi,
    // Calendar and misc identifiers: "January 15 average price",
    // "24/7 support cost", "3d printing cost", "5g plan price".
    /\b(?:january|february|march|april|may|june|july|august|september|october|november|december|jan|feb|mar|apr|jun|jul|aug|sep|sept|oct|nov|dec)\s+\d{1,2}(?:st|nd|rd|th)?\b/gi,
    /\b\d{1,2}(?:st|nd|rd|th)?\s+(?:january|february|march|april|may|june|july|august|september|october|november|december)\b/gi,
    /\b24\s?\/\s?7\b/g,
    /\b\d+d\b/gi,
    /\b[345]g\b/gi,
  ];
  for (const re of patterns) {
    for (const m of query.matchAll(re)) {
      spans.push([m.index, m.index + m[0].length]);
    }
  }
  // "iPhone 15" / "Windows 11" shape: capitalised word + small number.
  // The <= 30 cap keeps "Therapists 250" flagged as a bare guess, and a
  // price/statistic word never earns the exemption ("Salary 25").
  for (const m of query.matchAll(/\b([A-Za-z]*[A-Z][a-zA-Z]*)\s(\d{1,3})\b/g)) {
    const word = m[1] ?? "";
    if (PRICE_CONTEXT.test(word) || STAT_CONTEXT.test(word)) continue;
    if (Number(m[2]) <= 30) spans.push([m.index, m.index + m[0].length]);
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
  // ("under $100", "budget of $100", "rates under $100"), not every
  // amount in the query. It downgrades that one amount to REVIEW
  // regardless of any other price/statistic words in the query,
  // because it may be a budget the user supplied.
  const constraintBefore = (index: number): boolean =>
    new RegExp(
      `${CONSTRAINT_WORDS.source}(?:\\s+(?:of|is))?\\s*[:-]?\\s*$`,
      "i",
    ).test(query.slice(0, index));

  // (b) Anchored ranges first: they contain money/percent/suffix
  // tokens that would otherwise double-report.
  const rangeSpans: Array<[number, number]> = [];
  for (const m of query.matchAll(RANGE_RE)) {
    const end = m.index + m[0].length;
    // A range fully inside a legit identifier span ("age 25 to 34"
    // shapes, standards numbers) is not an anchored guess.
    if (inSpans(m.index, end, legit)) {
      rangeSpans.push([m.index, end]);
      continue;
    }
    // A display/distance range ("4k-8k monitor", "5k-10k race") is a
    // product or event spec, not a guessed band.
    const after = query.slice(end, end + 24);
    if (
      /^[kKmM]?\s+(?:resolution|monitor|display|tv|video|camera|race|run|running|marathon)\b/i.test(
        after,
      )
    ) {
      rangeSpans.push([m.index, end]);
      continue;
    }
    rangeSpans.push([m.index, end]);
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

  // (a1) Glued word-numbers: "salary150k", "rate250", "valuation2B".
  // The model-token legit span ("GPT5", "A100") must not swallow a
  // price/statistic word glued to its guess, so this runs on the raw
  // token regardless of legit spans. An unknown lowercase glued word
  // carrying a large number, a scale suffix or a decimal in a
  // price/statistic query is at least REVIEW, never silently CLEAN;
  // known model/identifier prefixes ("iphone15", "iso27001") and
  // capitalised model tokens stay exempt.
  const gluedSpans: Array<[number, number]> = [];
  for (const m of query.matchAll(GLUED_RE)) {
    const word = m[1] ?? "";
    const amount = m[2] ?? "";
    const end = m.index + m[0].length;
    if (inSpans(m.index, end, rangeSpans)) continue;
    const lower = word.toLowerCase();
    const isPriceWord = GLUED_PRICE_WORDS.has(lower);
    if (!isPriceWord) {
      if (word !== lower) continue; // capitalised model token: GPT5
      if (word.length < 2 || GLUED_KNOWN_PREFIXES.has(lower)) continue;
      if (!hasPrice && !hasStat) continue;
      const numeric = Number(
        amount.replace(/,/g, "").replace(/[a-zA-Z]+$/, ""),
      );
      const hasScale = /[a-zA-Z]$/.test(amount);
      const isDecimal = amount.includes(".");
      if (!hasScale && !isDecimal && !(numeric >= 100)) continue;
      gluedSpans.push([m.index, end]);
      findings.push({
        rule: "glued-amount-guess",
        severity: hasScale ? "smuggled" : "review",
        detail: `glued word-number '${m[0]}' in a price/statistic query: verify it is a model or identifier, not a guessed answer glued to its label`,
        token: amount,
      });
      continue;
    }
    gluedSpans.push([m.index, end]);
    const constrained = constraintBefore(m.index);
    findings.push({
      rule: "glued-amount-guess",
      severity: constrained ? "review" : "smuggled",
      detail: constrained
        ? `glued amount '${m[0]}' next to a constraint word: may be a user budget, verify`
        : `glued amount '${m[0]}' inside the query: a price/statistic word glued to its guess, results are filtered to pages mentioning that number`,
      token: amount,
    });
  }
  covered.push(...gluedSpans);

  // (a2) Suffix amounts: 150k, 5M, 2B, 5bn, 1.5 billion, $150k.
  // In price/statistic context
  // (or with a currency sign) this is a guessed amount; sampling words
  // do not exempt it ("compensation 200k survey"). Known non-amount
  // shapes (4k resolution, 1080p, 401k, 10k race) are legit spans and
  // never reach here. With no price/statistic context it is REVIEW,
  // like any unexplained number. A lowercase m only counts next to
  // explicit money words, so "5m cable" stays a length.
  const suffixSpans: Array<[number, number]> = [];
  for (const m of query.matchAll(SUFFIX_AMOUNT_RE)) {
    const end = m.index + m[0].length;
    suffixSpans.push([m.index, end]);
    if (inSpans(m.index, end, covered)) continue;
    const suffix = m[0].slice(-1);
    if (
      suffix === "m" &&
      (!LOWER_M_MONEY_WORDS.test(query) ||
        (LENGTH_WORDS.test(query) && !STRONG_MONEY_WORDS.test(query)))
    )
      continue;
    if (constraintBefore(m.index)) {
      findings.push({
        rule: "money-constraint",
        severity: "review",
        detail: `amount '${m[0]}' next to a constraint word: may be a user budget, verify it came from the user`,
        token: m[0],
      });
    } else if (/^[$\u20ac\u00a3]/.test(m[0]) || hasPrice || hasStat) {
      findings.push({
        rule: "suffix-amount-guess",
        severity: "smuggled",
        detail: `guessed amount '${m[0]}' inside the query: results are filtered to pages mentioning that number`,
        token: m[0],
      });
    } else {
      findings.push({
        rule: "unexplained-number",
        severity: "review",
        detail: `unexplained amount '${m[0]}' in the query: verify it is an identifier or constraint, not a guessed answer`,
        token: m[0],
      });
    }
  }
  covered.push(...suffixSpans);

  // (a) Guessed money. Overlap (not just containment) with an
  // already-flagged span skips it: "2 billion dollars" is one guess,
  // reported once by the suffix detector as "2 billion".
  for (const m of query.matchAll(MONEY_RE)) {
    const end = m.index + m[0].length;
    if (covered.some(([s, e]) => m.index < e && end > s)) continue;
    if (constraintBefore(m.index)) {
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

  // (a) Guessed statistic percentage, symbol or spelled out.
  const percentSpans: Array<[number, number]> = [];
  for (const m of query.matchAll(PERCENT_RE)) {
    const end = m.index + m[0].length;
    percentSpans.push([m.index, end]);
    if (inSpans(m.index, end, covered)) continue;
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

  // (c) Bare answer-shaped number. In a price/statistic query a plain
  // number is shaped like the expected answer, and neither statistic
  // words (median, average, percentile) nor sampling words (sample,
  // distribution, survey) exempt it: a sample-first query carries no
  // number at all. A constraint word directly before the number
  // downgrades it to REVIEW (possible user budget). With no
  // price/statistic context it is an unexplained number, REVIEW.
  const moneySpans: Array<[number, number]> = [];
  for (const m of query.matchAll(MONEY_RE)) {
    moneySpans.push([m.index, m.index + m[0].length]);
  }
  for (const m of query.matchAll(BARE_NUMBER_RE)) {
    const end = m.index + m[0].length;
    if (inSpans(m.index, end, [...covered, ...moneySpans, ...percentSpans]))
      continue;
    if (query[end] === "%") continue; // handled as percent
    const value = Number(m[0].replace(/,/g, ""));
    if (!Number.isFinite(value)) continue;
    // A sub-2 decimal in a price/statistic query is a guessed price
    // ("average price 1.99", "typical app price 0.99"), not a
    // version: marked versions ("v1.2.3", "Node 22.1", "version
    // 3.2") are legit spans and never reach here. A bare integer
    // below 2 stays exempt (counts, phases, "top 1" shapes).
    if (value < 2 && !(m[0].includes(".") && (hasPrice || hasStat))) continue;
    if (constraintBefore(m.index)) {
      findings.push({
        rule: "money-constraint",
        severity: "review",
        detail: `amount '${m[0]}' next to a constraint word: may be a user budget, verify it came from the user`,
        token: m[0],
      });
    } else if (hasPrice || hasStat) {
      findings.push({
        rule: "bare-number-guess",
        severity: "smuggled",
        detail: `bare number '${m[0]}' in a price/statistic query: shaped like the expected answer, and statistic or sampling words do not exempt it`,
        token: m[0],
      });
    } else {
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
        f.rule === "bare-number-guess" ||
        f.rule === "glued-amount-guess" ||
        f.rule === "suffix-amount-guess",
    ) || PRICE_CONTEXT.test(query);
  const hadPercent = findings.some((f) => f.rule.includes("percent"));
  if (hadMoneyOrPrice && !SAMPLE_OR_STAT_WORDS.test(out)) {
    out = `${out} rates sample distribution`.trim();
  } else if (hadPercent && !SAMPLE_OR_STAT_WORDS.test(out)) {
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
