# Contributing

Thanks for looking. querygate is a small deterministic tool; changes that
keep it that way are the easiest to merge.

## Ground rules

- Zero runtime dependencies, no network calls, no model calls. Detection
  stays deterministic and explainable per query.
- Every new detector rule needs unit tests, including a legitimate-number
  case it must not flag (year, version, percentile, model, duration).
- Honest limits are part of the product. If a change widens what the tool
  claims, update `explain limits` and the README in the same change.
- Public content is ASCII English, no em or en dashes; `npm run
  preflight` enforces it and runs in CI.

## Workflow

```bash
npm ci
npm test
npm run lint
npm run preflight
```

Open an issue first for new log formats or verdict changes so the shape
can be discussed before code. Bug reports with a minimal query log that
reproduces a false positive or false negative are the most useful kind.
