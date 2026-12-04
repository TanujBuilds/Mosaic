# tock

A small time tracker. Log time against projects, then list it, summarize it,
group it by week and turn billable time into an invoice. Data lives in one JSON
file.

```sh
tock add 1h30m acme: wrote the spec #billable
tock add 2026-11-02 45m internal: planning
tock list --from 2026-11-01 --to 2026-11-30
tock report --by tag
tock week
tock rate acme 85.50
tock invoice --from 2026-11-01
tock export --out time.csv
tock import time.csv
```

An entry line is `[date] <duration> <project>: <note> [#tag ...]`. The date is
`YYYY-MM-DD`, `today` or `yesterday` and defaults to today. Durations look like
`45`, `90m`, `2h`, `1h30m` or `1.5h`.

## Where data is stored

`--store FILE`, then the `TOCK_STORE` environment variable, then `~/.tock.json`.
`TOCK_TODAY=YYYY-MM-DD` pins the current day, which scripts and tests use.

## Layout

- `src/parse/` turns text into values: durations, dates, entry lines and CSV.
- `src/model/` holds entry and project rules.
- `src/store/` loads and saves the JSON file.
- `src/format/` renders durations, money and text tables.
- `src/report/` computes summaries, weekly totals and invoices.
- `src/commands/` holds one module per CLI command; `src/cli.js` dispatches.

Run the tests with `npm test`.
