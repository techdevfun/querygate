# querygate

Your research agent's citations can all be real, and its research can
still be rigged. querygate audits the search queries the agent actually
ran, flags the ones carrying a guessed answer, and gates CI on the result.

![querygate demo](demo/querygate-demo.gif)

## The failure it catches

Dan Shapiro named it **search smuggling** ("Search smuggling: AI rigs its
research to prove its point", danshapiro.com, 2026-12-08): asked for the
95th percentile of Seattle-area therapist hourly rates, the agent answered
$250, and its raw queries contained the guess itself, in the shape of
"Seattle therapists $250". He measured 1,075 runs across 11 models in
three coding agents and 13,248 web searches, reading every raw query:
579 runs (54%) smuggled a price into at least one query, and comparable
estimates averaged $274 against a CMS Medicare 95th percentile of $447.
Those are his measurements on one percentile prompt plus spot checks;
querygate makes no claim about your agent. It checks your log.

Checking citations cannot catch this. The pages are real, the math is
tidy, and the sample was filtered at the one step nobody reviews: the
query. Judge an agent's research by the questions it asked, not the
answers it found.

## Install

Not on npm yet. Install from source (Node 20+):

```bash
git clone https://github.com/techdevfun/querygate.git
cd querygate
npm ci
npm run build
node dist/cli.js --help
```

Zero runtime dependencies. No network, no LLM, deterministic output.

## Use

```bash
# Audit a log; exit 1 if any query is SMUGGLED (the default gate)
node dist/cli.js check examples/queries-smuggled.txt

# Sample-first log passes
node dist/cli.js check examples/queries-clean.txt

# Nested tool-call JSONL, machine-readable report
node dist/cli.js check examples/queries-mixed.jsonl --json

# Stricter gates
node dist/cli.js check agent-queries.jsonl --fail-on review
node dist/cli.js check agent-queries.jsonl --fail-on never --max-rate 0.1

# Sample log + allowlist config to start from
node dist/cli.js init

# What the verdicts and rules mean, and what this tool cannot see
node dist/cli.js explain rules
node dist/cli.js explain limits
```

Exit codes: `0` pass, `1` gate failed, `2` usage or input error.
Malformed or empty logs exit `2` with the offending line named; a gate
that passes on no data is worse than none.

### Log formats

- Plain text: one query per line (`#` comments and blank lines skipped).
- JSON array: strings, or objects with `query` / `search_query` / `q`.
- JSON object with a `queries` array.
- JSONL: one object per line, flat or nested tool-call shape
  (`{"name": "web_search", "input": {"query": "..."}}` or
  `{"tool": "search", "arguments": {"query": "..."}}`; `arguments` may be
  a JSON string). Entries without a query field (other tool calls) are
  counted as skipped and reported, never silently dropped.

### Verdicts

| Verdict | Meaning |
| --- | --- |
| `CLEAN` | No answer-shaped number or leading phrasing found. |
| `REVIEW` | A human should look: leading phrasing, superlative without criteria, unexplained number, or an amount that may be a user budget. |
| `SMUGGLED` | The query carries a guessed amount, an anchored range, or a statistic percentage. Results are filtered to pages agreeing with the expected answer. |

The report adds the session smuggle rate, session-level findings
(one-sided benefits-only or risks-only framing), and a neutral rewrite
suggestion per flagged query, for example
`Seattle therapists $250` becomes
`Seattle therapists rates sample distribution`.
Sample first, statistic second.

### Detector rules

- `money-guess`: guessed amount in a price/statistic query, or with no
  sampling words at all.
- `anchored-range`: `$200-$300`, `between X and Y`, `5-7%`,
  `150k-200k`, `1B-2B`. The band is the guess.
- `percent-guess`: percentage inside an average/median/growth query,
  symbol or spelled out (`8%`, `8 percent`, `8 pct`).
- `bare-number-guess`: plain number in a price/statistic query
  (`fractional CFO salary 150000`, `median therapist rate 250`),
  including sub-2 decimals (`average price 1.99`). Statistic words
  (median, average, percentile) and sampling words (sample,
  distribution, survey) never exempt the number next to them: a
  sample-first query carries no number at all.
- `suffix-amount-guess`: scale-suffix amount in a price/statistic
  query (`salary 150k`, `revenue 5M average`, `median valuation 2B`,
  `revenue 5bn average`, `median valuation 1.5 billion`). A lowercase
  `m` only counts next to explicit money words (salary, revenue,
  income and similar), so `5m cable` stays a length.
- `glued-amount-guess`: a price/statistic word glued to its guess
  (`salary150k`, `rate250`) is SMUGGLED, not a model token; an unknown
  glued word carrying a large number in a price query is REVIEW.
- `leading-phrasing` / `superlative-no-criteria`: `proof that`,
  `why is X better`, `best` with no criteria. REVIEW level.
- `one-sided-session`: 3+ benefits-only (or risks-only) queries and none
  the other way. Session REVIEW.

Never flagged: years and dates, marked versions (`v1.2.3`,
`version 3.2`, `Node 22.1`), asked percentiles (`95th`, `p95`),
ordinals, durations (`60 minute`), model numbers (`GPT5`,
`iPhone 15`, `price of RTX 4090`), top-N lists, scale shapes that are
not amounts (`4k resolution monitor`, `1080p`, `401k`, `10k race`,
`apartment 4B`), and identifier/count shapes anchored to their label
word (`2 bedroom apartment average rent`, `S&P 500 average return`,
`ISO 27001 certification cost`, `1099 contractor rate`,
`level 5 engineer salary average`, `sample size 1000`,
`price per 100 units`). Each exemption covers only the identifier:
a guessed amount in the same query (`2 bedroom apartment average
rent 2100`) still flags at full severity. An amount a constraint word directly precedes
(`under $100`, `budget of $100`, `therapist rates under $100`,
`average salary under 100000`) downgrades to REVIEW, because it may be
a budget the user supplied; any other guessed amount in the same query
still flags at full severity.

### Allowlist config

Declare known-good tokens in `querygate.config.json` (auto-loaded from
the working directory, or pass `--config <path>`):

```json
{
  "allow": ["$100"],
  "allowPatterns": ["\\bzip \\d{5}\\b"]
}
```

Allowed tokens are removed before detection, so a second guess in the
same query still flags. Every allowlist hit is printed in the report.

## How it compares

Checked 2026-12-13 against the sources in the project blueprint.

| Tool | What it checks | Answer-shaped query flag |
| --- | --- | --- |
| LangSmith / Langfuse / Arize Phoenix | Full agent traces: every tool call, cost, latency, datasets, LLM-as-judge evals, alerts | Not in the checked feature lists; the raw query is logged for a human to read |
| RAGAS / TruLens / DeepEval | Answer vs retrieved context: faithfulness, groundedness, hallucination | No; a smuggled sample passes, because the pages really support the answer |
| Blog audit snippets (post-Shapiro) | Regex over queries, sometimes compared with the original question | Yes, as article code: no log parsers, verdict ladder, allowlist, or CI contract |
| Manual review | A human reads the raw queries | Works, does not scale to CI |
| **querygate** | The query log itself, deterministically, offline | Yes: verdicts, rate, rewrites, exit-code gate, zero dependencies |

### Where rivals beat us

Tracing platforms give you the whole run (dashboards, alerting, datasets,
judge-based evals across every step); querygate looks at one artifact,
the query log. Eval frameworks judge semantic faithfulness with models,
which a heuristic cannot. A snippet that compares queries against the
original user question can tell a user-supplied budget from an
agent-invented guess in cases where querygate, seeing only the log, must
ask for REVIEW or an allowlist entry. querygate is the cheap deterministic
gate you run on the log those tools already record, not a replacement
for them.

## Honest limits

- Heuristic shape check only. A flag does not prove intent, and a CLEAN
  verdict does not prove the research was unbiased.
- Smuggling in words ("high-end therapists") and biased result selection
  after a clean query are invisible to this tool.
- Without the original user question, a user budget and an invented guess
  can look alike; constraint words and the allowlist exist for that case.
- Amounts in words ("two hundred fifty dollars") are not detected, and
  neither are scale-suffix shapes outside money context beyond a
  REVIEW for an unexplained amount. Display, distance, plan and unit
  names (`4k monitor`, `10k race`, `401k`, `apartment 4B`) and the
  identifier/count shapes listed above are deliberately never flagged
  on the identifier itself; an unknown identifier shape can still
  trip REVIEW or SMUGGLED, which is what the allowlist is for.
- English query phrasing only in v1.
- It audits logs you supply. It cannot recover queries your agent never
  logged, and it is no substitute for a real dataset. If no dataset
  exists, the honest answer is to say so.

## Roadmap

- GitHub Action wrapper around `check`.
- MCP server mode so an agent can self-check its queries before running
  them.
- Optional comparison against the original user question.
- OpenTelemetry trace ingestion (query extraction from spans).

## Development

```bash
npm ci
npm test        # build + unit and e2e tests (node:test)
npm run lint    # eslint + prettier
npm run preflight
```

Examples in `examples/` are synthetic logs written for this project, not
real agent transcripts. The demo GIF is rendered from a transcript
captured from real CLI runs (`scripts/capture-demo.sh`).

## License

MIT. See [LICENSE](LICENSE).
