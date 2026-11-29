# Metrics

`./break-glass report` writes the two files here. Nobody edits them by hand.

- `metrics.json` is a `MetricsReport` (`V.metrics` in `src/shared/contracts.ts`). The video captions are generated from it.
- `REPORT.md` is the same records as a table.

Where each record comes from:

| Source | Records |
|---|---|
| The door's `ledger.db` (`public` and `family` rows, BUILD_SPEC §3.8) | M1 births, failed attempts and timings; M2 access windows and Box writes outside them; M9 airlock bytes and bytes from the glass to model providers; M12 drills; M13 per-call costs |
| `probes/wake.csv` on the `probes` branch (the `wake-probe` workflow) | M3 wake success rate and time to first byte |
| The desk's `reports/metrics.json` (W3) | the desk's own records, with their own flags |
| The desk's `reports/probe.json`, scored on the laptop against `demo/canaries.json` | M10 canary hits (string match on the made-up drug names) |

Rules:
- Percentiles are nearest-rank, so every p50 and p95 is a value that was actually observed.
- `synthetic: true` marks anything computed from fixtures or synthetic data. A ledger built from a JSON fixture marks
  every record in that run as synthetic. REPORT.md shows such records in its Data column as "synthetic", never as
  "measured".
- An access window (M2) is refused before, 200 for the glass during with every other caller still refused, and refused
  after. The laptop door's own rows (status 0, "laptop: not a Sprite") make no call, so they are not judged.
- Box writes outside the window (M2) and provider bytes (M9) come from each closed incident's `resolved` or `expired`
  row. An incident whose glass never reported them counts as not measured: the value is null, never 0.
- A failed birth counts once per attempt, with the error of its first failing step.
- The report reads the door's ledger and the desk's files. It never sees a medical fact: ledger payloads carry
  none (§3.8), and M10 records only probe and canary ids.

```
./break-glass report --ledger ~/.bg/door/agent/ledger.db --wake probes/wake.csv --from-desk   # Setup B
./break-glass report --ledger-json test/fixtures/cli/ledger.rows.json --out /tmp/m           # the synthetic test ledger
```
