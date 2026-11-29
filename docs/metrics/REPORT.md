# Break Glass metrics

Generated 2026-11-29T21:02:28.680Z from commit unknown (no git checkout). 21 records; percentiles are nearest-rank.

> **2 of 21 records are synthetic**: computed from fixtures or synthetic data, not measured.

| ID | Metric | Value | n | p50 | p95 | Data | Source | Note |
|---|---|---|---|---|---|---|---|---|
| M1 | Glass births started | 8 | 8 | – | – | measured | ledger: birth rows (step create) |  |
| M1 | Births that reached the ER sheet | 75% | 8 | – | – | measured | ledger: birth rows (step er_sheet, ok) |  |
| M1 | PIN → first glass status | 3.35 s | 6 | 3.35 s | 10.81 s | measured | ledger: birth rows (step first_status, t_ms) |  |
| M1 | PIN → ER sheet written | 3.37 s | 6 | 3.37 s | 10.83 s | measured | ledger: birth rows (step er_sheet, t_ms) |  |
| M1 | Birth step create (call time) | 514 ms | 7 | 514 ms | 772 ms | measured | ledger: birth rows (step create, ms) |  |
| M1 | Birth step egress_set (call time) | 129 ms | 7 | 129 ms | 226 ms | measured | ledger: birth rows (step egress_set, ms) |  |
| M1 | Birth step egress_readback (call time) | 185 ms | 7 | 185 ms | 196 ms | measured | ledger: birth rows (step egress_readback, ms) |  |
| M1 | Birth step push (call time) | 204 ms | 7 | 204 ms | 278 ms | measured | ledger: birth rows (step push, ms) |  |
| M1 | Birth step service (call time) | 129 ms | 7 | 129 ms | 155 ms | measured | ledger: birth rows (step service, ms) |  |
| M1 | Resolve: DELETE → GET 404 | 730 ms | 7 | 730 ms | 1590 ms | measured | ledger: birth rows (steps delete + confirm_404, ms) |  |
| M1 | Births whose deletion was confirmed by a 404 | 7 | 7 | – | – | measured | ledger: birth rows (step confirm_404, ok) |  |
| M1 | Birth attempts that failed | 2 | 2 | – | – | measured | ledger: birth rows (first failing step per attempt) | by error: other ×2 |
| M1 | PIN → first page accepted | 0.16 s | 8 | 0.16 s | 0.26 s | measured | ledger: page rows (first ok page per incident, t_ms) |  |
| M2 | Incidents whose probes read refused → 200 → refused | 3 | 8 | – | – | measured | ledger: access rows | statuses: before desk 403 ×4, before desk 404 ×4, before door 403 ×4, before door 404 ×4, after desk 403 ×3, after desk 404 ×3, after door 403 ×3, after door 404 ×3, during glass 200 ×3, during glass 404 ×3 |
| M2 | Box writes outside the access window (expected 0) | 0 | 6 | – | – | measured | ledger: incident rows (resolved, expired) |  |
| M6 | Jev calls by the desk | 6 | 6 | 389 | 553 | synthetic | desk.db jev_calls | 2 of 6 calls answered by fixtures (generated or replayed, not measured) |
| M6 | Jev bill | $0.0002 | 6 | – | – | synthetic | desk.db jev_calls | 2 of 6 calls answered by fixtures (generated or replayed, not measured) |
| M8 | Answer from city memory (dense ∥ sparse, RRF) | 1.443 s | 18 | 1.443 s | 2.187 s | measured | desk ledger memory rows |  |
| M9 | Bytes that crossed the airlock out of the glass | 30,200 B | 76 | – | – | measured | ledger: airlock rows (from glass, pass) | 76 files; 43 distinct field names |
| M9 | Airlock files quarantined | 0 | 0 | – | – | measured | ledger: airlock rows (verdict reject) |  |
| M9 | Bytes from the glass to model providers (expected 0) | 0 B | 6 | – | – | measured | ledger: incident rows (resolved, expired), from the last glass status |  |

No records yet for M3, M4, M5, M7, M10, M11, M12, M13.
