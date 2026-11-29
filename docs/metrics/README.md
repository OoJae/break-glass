# Metrics

`./break-glass report` writes the two files here. Nobody edits them by hand.

- `metrics.json` is a `MetricsReport` (`V.metrics` in `src/shared/contracts.ts`). The video captions are generated from it.
- `REPORT.md` is the same records as a table.

Where each record comes from:

| Source | Records |
|---|---|
| The door's `ledger.db` (`public` and `family` rows, BUILD_SPEC §3.8) | M1 births and timings, M2 access windows, M9 airlock bytes, M12 drills, M13 per-call costs |
| `probes/wake.csv` on the `probes` branch (the `wake-probe` workflow) | M3 wake success rate and time to first byte |
| The desk's `reports/metrics.json` (W3) | the desk's own records, with their own flags |
| The desk's `reports/probe.json`, scored on the laptop against `demo/canaries.json` | M10 canary hits (string match on the made-up drug names) |

Rules:
- Percentiles are nearest-rank, so every p50 and p95 is a value that was actually observed.
- `synthetic: true` marks anything computed from fixtures or synthetic data. A ledger built from a JSON fixture marks
  every record in that run as synthetic. REPORT.md shows such records in its Data column as "synthetic", never as
  "measured".
- The report reads the door's ledger and the desk's files. It never sees a medical fact: ledger payloads carry
  none (§3.8), and M10 records only probe and canary ids.

```
./break-glass report --ledger ~/.bg/door/agent/ledger.db --wake probes/wake.csv --from-desk   # Setup B
./break-glass report --ledger-json test/fixtures/cli/ledger.rows.json --out /tmp/m           # the synthetic test ledger
```
