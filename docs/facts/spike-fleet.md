# Fleet spike: glass births, policies with services, name-prefix grants, shelf throughput

Measured from the dev laptop on 2026-11-29, 01:50–03:20 UTC, through `sprite api` (the laptop's org token stays inside the
`sprite` CLI). Spike Sprites: `bgx-glass-r-spike*` and `bgx-desk-spike*` (30 created, **all deleted**; `sprite list` ended
with only `hg-dev`). hg-dev was only read from and used as a gateway caller; nothing on it was changed.
Code: `scripts/spike-fleet.ts` (`soak`, `shelf`, `probe`; runs on bun or node ≥ 23). Raw JSON stayed in the session scratchpad.

**The laptop is a slow, far-away client.** RTT to `api.sprites.dev` (anycast 169.155.48.226) is about 130 ms. Every
`sprite api` call pays a fresh TCP and TLS handshake (TLS done at about 0.29 s) plus about 70 ms of CLI start. So every laptop
number below carries roughly 0.4–0.5 s per call that a door Sprite with a warm connection would not pay.
"Server est." = curl `ttfb − tls − 1 RTT`: an estimate of what a caller next to the API would see.

## Headlines for the design

1. **Births work: 20/20, no retries, no 5xx, no 409, none stuck cold, every delete confirmed (204 → GET 404 → checkpoints 404).**
   Birth → healthy is **7.9 s p50 / 29.5 s p95** from the laptop, or **2.7 s / 24.3 s** server est.
   The p95 is set by one platform behaviour: **about 4% of per-Sprite REST calls stall for 9–11.5 s** (12 of 280 calls, in 7
   of 20 births). Every soak stall then succeeded; outside the soak, one stall ended in a 502 after 19.6 s.
   Births with no stall: **7.7 s p50 / 8.4 s p95** from the laptop, **2.5 s / 3.2 s** server est.
2. **The privileges policy does not reach services.** `noNewPrivileges` and `profile:"minimal"` apply to exec sessions only. A
   service (created before *or after* the policy, and restarted under it) runs with `NoNewPrivs: 0`,
   `CapEff 0xa82435fb`, and **`sudo -n id -u` → 0 (root)**. Self-imposed **`setpriv --no-new-privs --inh-caps=-all
   --ambient-caps=-all --bounding-set=-all <cmd>`** in the service definition works: `NoNewPrivs: 1`, `CapEff 0`, sudo
   refused, for both Bun and `ollama serve` (which still generates).
3. **Changing the privileges policy on a live Sprite disrupts every service.** 8 of 10 changes with services running
   restarted the whole environment: the `app` container is recreated and **`/dev/shm` is wiped** (`/tmp` and home survive).
   Services were back within 2–6 s in 6 of the 8 restarts; the other 2 were still restarting at 6 s, one for about 9 s. A
   loaded model has to reload. The other 2 changes SIGTERMed the services (exit 143) and left
   them `failed`, never restarted. Apply it once, before the first service, and never again (the birth order already does this).
4. **Egress lock is live and holds against root.** Applying the network policy with services running restarted nothing:
   same PIDs, `/dev/shm` intact, model still loaded (0.34 s warm generate). `registry.ollama.ai` and `example.com` →
   `REFUSED`, `ollama pull` fails, the gateway still answers 200. A **root** service could not lift it: `/etc/resolv.conf`
   is on a read-only filesystem, DNS to 1.1.1.1 / 8.8.8.8 (UDP and TCP) is refused, raw IPs are dropped, and there is no
   nft/iptables. So "registry phase, then lock" works with no restart.
5. **The memory policy is accepted but not enforced.** With `limit_mb: 2048` set and read back, an exec allocated and
   touched **3 GiB** (RSS 3,075 MiB), both right away and after a cold/wake cycle. MemTotal stays 16 GB. A fresh Sprite's
   default is `{"memory":{"limit_mb":8192,"autoscale":false}}`. Do not claim memory caps as a boundary.
6. **Name-prefix grants gate exactly as documented, and take effect immediately.** With Apify set to
   `{"name_prefix":"bgx-glass-r-"}`, `bgx-glass-r-spikeg` got 200. hg-dev and `bgx-desk-spike` got
   `403 {"error":"sprite name must start with 'bgx-glass-r-'"}`, **and the connector vanished from their
   `/v1/gateway/list`**. The change was visible 0.15–0.57 s after the PATCH was *sent*, inside the PATCH's own round trip,
   in both directions. Restored to `{"allow_all":true}` and verified (hg-dev 200, apify listed again).
7. **The 3-Sprite cap frees a slot the moment DELETE returns.** At 3/3 (hg-dev + glass + desk), DELETE then an immediate
   create returned **201 on the first try, 3 of 3 times**. So free-plan mode (door + desk + one glass) can rebirth at once.
8. **Shelf push from the laptop is uplink-bound:** 512 MiB in 16 MiB chunks took 1,349 s sequential (**0.40 MB/s**) and
   1,157 s with 4 streams (**0.46 MB/s**), sha256 verified inside an egress-locked glass. The door → glass rate inside Fly
   is **UNMEASURED** until a restricted token exists. The registry phase on a fresh Sprite took **107 s for 4.2 GB** (pull at
   31 MB/s).

## 1. Birth soak (20 sequential births of `bgx-glass-r-spike1..20`)

Sequence per birth, each REST call through `sprite api`:
1. `POST /v1/sprites {name}`
2. `POST` then `GET policy/network` with `{rules:[{domain:"api.sprites.dev",action:"allow"},{domain:"*",action:"deny"}]}`. The read-back matched exactly (same rules, same order), 20/20.
3. `POST policy/privileges {noNewPrivileges:true}`
4. `POST policy/resources {memory:{limit_mb:12288}}`
5. `PUT fs/write` of the 205,784 B Bun health server
6. `PUT services/glass?duration=1ms {cmd:"bun", args:[bundle], needs:[], http_port:8080}`
7. `POST services/glass/start?duration=1ms`
8. `POST exec?cmd=true`
9. `POST exec` running `curl localhost:8080/health`

Untimed checks per birth: `dig example.com` from inside, `GET /v1/gateway/list` from inside, the checkpoint list, then
`DELETE`, `GET` and checkpoints after the delete.

| Step | Laptop p50 (s) | Laptop p95 | Max | Server est. p50 | Server est. p95 | Stalls > 5 s |
|---|---|---|---|---|---|---|
| create (201) | 0.89 | 2.83 | 11.82 | 0.35 | 2.34 | 1 |
| network POST (204) | 0.66 | 11.67 | 11.70 | 0.14 | 11.13 | 2 |
| network GET read-back (200) | 0.64 | 11.67 | 11.73 | 0.12 | 11.15 | 3 |
| privileges POST (204) | 0.64 | 0.69 | 11.70 | 0.12 | 0.22 | 1 |
| resources POST (204) | 0.66 | 0.95 | 1.04 | 0.14 | 0.43 | 0 |
| fs/write 200 KB (200) | 1.32 | 1.69 | 11.85 | 0.80 | 1.14 | 1 |
| services PUT (200, starts it) | 0.66 | 0.68 | 0.75 | 0.14 | 0.16 | 0 |
| services start (200, no-op) | 0.64 | 0.76 | 11.75 | 0.11 | 0.22 | 1 |
| first exec (exit 0) | 0.65 | 0.67 | 0.99 | 0.12 | 0.14 | 0 |
| health via exec curl (ok) | 0.73 | 11.72 | 11.77 | 0.21 | 11.23 | 3 |
| checkpoints list | 0.66 | 0.69 | 0.70 | 0.14 | 0.16 | 0 |
| DELETE (204) | 1.07 | 1.69 | 2.41 | 0.55 | 1.17 | 0 |
| GET after delete (404) | 0.62 | 0.65 | 0.66 | 0.10 | 0.12 | 0 |
| checkpoints after delete (404) | 0.62 | 0.67 | 0.71 | 0.10 | 0.14 | 0 |
| **birth → healthy, all 20** | **7.93** | **29.47** | 29.76 (min 7.16) | **2.71** | **24.34** | 12 calls in 7 births |
| birth → healthy, 13 births with no stall | 7.68 | 8.37 | 8.37 | 2.46 | 3.18 | — |

Nearest-rank percentiles, n = 20. The first exec and the first health probe succeeded on try 1 in all 20 births. The
service had been up 1.8–1.9 s when health first answered, or 10.8–13.3 s in the 4 births whose health call stalled.
A full lifecycle including the delete took 11.5 s p50.

**Failure taxonomy: 0 failures in 20 births.** That is 0 × 5xx, 0 × 409, 0 stuck cold, 0 unhealthy, 0 policy mismatch and
0 not deleted.
- **Slow calls:** 12 of 280 calls (4.3%) stalled for 9.0–11.4 s server est. The stall falls after the TLS handshake and
  before the first byte, then the call returns its normal 2xx. Stalls hit control-plane calls (create, policy POST/GET) and
  VM calls (fs/write, services, exec) alike, and clustered in time (02:00:54, 02:03–02:05, 02:05:30–02:06:10).
- **Where they occur:** Read-only probes found 0 of 75 (`GET /v1/sprites/hg-dev`) and 0 of 200 (`GET …/hg-dev/policy/network`). In-Sprite
  `GET /v1/gateway/list` from hg-dev found 0 of 75. A freshly created, busy Sprite's `GET …/policy/network` found
  **3 of 150**, and one cap-full rebirth create took 11.75 s. So the stalls look platform-side and tied to new or busy
  Sprites, not the laptop link. They fall after TLS, last a near-constant 9–11.5 s, and never hit hg-dev's endpoints.
- **Whether a client retry helps is UNTESTED:** the 3 s timeout + retry probe never saw a stall, because it ran against hg-dev.
- **Error shapes seen on purpose:**
  - Duplicate name: `409 {"error":"A sprite named '…' already exists. Please choose a different name."}`.
  - Uppercase in a name: `400 {"errors":["invalid sprite name format"]}`. Glass ids must be lowercase.

**Pooled births.** Every new Sprite already has checkpoint `v1` "initial checkpoint", created **21.6 s to 3.2 h before** our
create call (median 40 s; one re-created name got a 10.6 h-old one). `create` returns status `cold` in 0.35 s server est.
- **Checkpoints:** the only ones seen were `Current/v1` (20/20), with no auto-checkpoints during a birth. `DELETE` → `GET 404` immediately, and
  `/checkpoints`, `/policy/*` → 404.
- **Name reuse:** delete a Sprite that had a canary file and checkpoint `v2`, then re-create the name. The new Sprite had only
  a different pooled `v1`, and the canary and Ollama were gone. Deletion leaves nothing reachable under the name (R18).

API shapes the door needs (exact):
- `PUT /services/{svc}` **defines and starts** the service, then streams NDJSON logs for the `duration` window. `duration` is a **Go
  duration string**: `1ms` returns in one round trip, `1s` holds 1 s, and `1`, `0` and `0s` fall back to the 5 s default.
  OpenAPI says integer, which is wrong.
  - Re-PUT of an identical running definition returns `{"message":"Service already running with that command, use POST
    …/restart…"}`.
  - `POST …/start` on a running service is a no-op (same PID).
  - `cmd: "bun"` resolves to `/.sprite/bin/bun` (Bun 1.4.4). Services run as uid 1001, with PPID 0 (spawned from outside the PID namespace).
- `PUT fs/write?path=…&workingDir=…&mkdir=true`, raw body: returns `{"path","size","mode"}`.
  - Exactly 16 MiB → 200.
  - **16 MiB + 1 B → HTTP 502** (not the documented 413), after 12 s.
- `POST /exec?cmd=…&cmd=…`: body frames are `0x01` stdout, `0x02` stderr, then `0x03 <exit code>`. Frames carry **no length prefix**.
- `POST /checkpoints/{id}/restore` for a **missing id returns HTTP 200**, with
  `{"type":"error","error":"…SBD checkpoint not found: v99"}` inside the NDJSON stream. `GET /checkpoints/{missing}` → **500**.
  The desk's golden restore must parse the stream, not trust the status.

## 2. Policies with services (`bgx-glass-r-spike0` exploration, then `bgx-glass-r-spike-pol`)

| Action, with services running | Environment | Services afterwards | Exec session |
|---|---|---|---|
| `POST privileges {noNewPrivileges:true}` (fresh Sprite, 02:12:58) | **restarted** (new PID ns) | back as PID 6/5, `NoNewPrivs 0`, Ollama reloads the model | `NoNewPrivs 1`, sudo refused |
| `POST privileges {profile:"minimal", noNewPrivileges:true}` (02:13:09) | **restarted** | back, still `NoNewPrivs 0`, `CapEff a82435fb` | `CapEff 0x4fb`, `NoNewPrivs 1` |
| `DELETE privileges` (02:13:57) | **restarted** | back | `NoNewPrivs 0` |
| `POST privileges {noNewPrivileges:true}` again (02:15:11) | not restarted (init time, `/dev/shm` and `/tmp` markers unchanged) | **all SIGTERMed (exit 143) and left `failed`**, never restarted. Ollama survived as an orphan: the supervisor reported "pid 1557 did not exit after SIGKILL" (a stale PID) | — |
| Exploration: `minimal + NNP` on a Sprite with 4 services | not restarted | one SIGTERMed and left down. Two kept serving but were marked `failed: pid N did not exit after SIGKILL`. The 4th was restarted by hand right after | — |
| `POST network` deny-all (+`api.sprites.dev`) | **no restart** | same PIDs, model loaded, 0.34 s warm generate | DNS `REFUSED` |
| `POST resources {limit_mb:2048}` | **no restart** | unchanged | 3 GiB allocation succeeds |
| Service restart under `minimal + NNP` | — | `NoNewPrivs 0`, full caps, sudo → uid 0 | — |
| New service under `minimal + NNP` | — | `NoNewPrivs 0`, `CapEff a82435fb`, **sudo → uid 0** | — |
| Service wrapped in `setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all` | — | **`NoNewPrivs 1`, `CapEff 0`**, sudo refused. Bun serves; `ollama serve` serves and generates (cold load 19 s) | — |

**Restart check on a third Sprite** (`bgx-glass-r-spike-ram`, one Bun service, markers in `/dev/shm`, `/tmp` and home):
- Five privileges changes in a row (NNP, minimal+NNP, DELETE, NNP, minimal+NNP) **restarted the environment 5 of 5 times**.
  Init's start time reset to within 1 s of the change, or about 9 s after it for the DELETE. The 4th restart showed up as a
  missing container.
- The service was back up at the check 6 s after the POST returned in 3 of 5 cases. After the DELETE, the new init started about
  9 s after the call and the service was still down at 6 s. The 4th check failed outright.
- That 4th check, an exec made mid-restart, failed with "container `app` does not exist: open `/run/crun/app/status`".
- **`/dev/shm` was wiped by every restart we could check (4 of 4). `/tmp` and `/home/sprite` survived**, because `/tmp` is ext4
  on `/dev/vdb` (20 GB), not RAM.
- **`/dev/shm` is a 64 MiB tmpfs.** A binder larger than that needs its own tmpfs mount, which needs root before `setpriv` drops it.

Bun under `minimal`: yes. The glass service starts and answers, but `minimal` never applies to it. Local Ollama under
`minimal`: yes as a service, but unconstrained by the policy. Ollama is **not** preinstalled on a fresh Sprite.

**Cold and wake (spike-pol, services running, no Tasks hold).** The Sprite went `cold` about 5 min after the last exec
(`warm` for about 3 min first). The
waking exec round trip took **0.70 s**, and init start, service PIDs, uptime, the loaded model and the `/dev/shm` marker were
all intact. So cold = suspend and resume, with RAM preserved. `/v1/usage` has a `suspend_storage_byte_sec` field, which
suggests the RAM image is stored host-side while cold (inferred, not verified). A glass holding the binder in `/dev/shm`
should keep its Tasks hold for the whole incident.

## 3. Grants by name prefix (Apify connector `y99oJRq6MNTBCXYLB8Y-Ow`)

`PATCH /v1/oauth/connections/{id}` replaces the policy rather than merging: after `{"access_policy":{"name_prefix":"bgx-glass-r-"}}`
the stored policy was exactly `{"name_prefix":"bgx-glass-r-"}` (no `allow_all`). The PATCH took 0.52 s from the laptop.

Probe: `GET /v1/gateway/apify/<conn>/v2/actors?limit=1`, polled every 0.5 s from inside three Sprites.

| Caller | Before (`allow_all`) | `name_prefix: bgx-glass-r-` | After restore | In `/v1/gateway/list` while restricted |
|---|---|---|---|---|
| `bgx-glass-r-spikeg` (egress deny-all + api.sprites.dev) | 200 | **200** (119/119 samples, never interrupted) | 200 | yes, with `{"name_prefix":"bgx-glass-r-"}` |
| `hg-dev` | 200 | **403** `sprite name must start with 'bgx-glass-r-'` | 200 | **no** (only anthropic, ollama, pinecone) |
| `bgx-desk-spike` | 200 | **403** (same body) | 200 | **no** |

Propagation was immediate in both directions, measured against the laptop clock (Sprite clocks agree with each other; ±0.35 s
against the laptop):

| Transition | hg-dev | desk |
|---|---|---|
| 200 → 403 | first 403 0.56 s after the PATCH was sent, last 200 0.76 s before it returned | first 403 0.15 s after the PATCH was sent, last 200 1.00 s before it returned |
| 403 → 200 | first 200 0.38 s after the restore was sent | first 200 0.57 s after the restore was sent |

No caller saw the old policy after the PATCH returned. Apify was restricted for 33.5 s (02:27:23–02:27:57 UTC); hg-dev's
Apify calls were refused in that window. **Restored and verified:** stored `{"allow_all":true}`, hg-dev 200, and apify listed.

## 4. Shelf throughput (laptop → `bgx-glass-r-spikeg` through `fs/write`; laptop-bound)

The target glass had the deny-all egress lock on, so these weights reached a Sprite that cannot resolve any public name.
`fs/write` has no offset or append parameter, so a shelf is N chunk files. The glass joins them and checks the sha256
(`cat c.* | sha256sum` matched every run).

| Run (random data, 16 MiB = 16,777,216 B chunks) | Seconds | MB/s (10⁶) | Per chunk p50 / p95 | Failed attempts (retried OK) |
|---|---|---|---|---|
| **512 MiB, sequential** (32 chunks) | **1,349** | **0.40** | 42.5 s / 52.5 s | 2 of 34, about 12 s each (status not captured) |
| **512 MiB, 4 in parallel** (32 chunks) | **1,157** | **0.46** | 137.7 s / 201.1 s | 5 of 37 (status not captured) |
| 16 MiB, 1 stream, HTTP/2 | 50.4 | 0.33 | — | 0 |
| 16 MiB, 1 stream, `--http1.1` | 63.4 | 0.26 | — | 0 |
| 64 MiB, 4 in parallel | 144.7 | 0.46 | 133 s | 0 |

**This is the laptop's uplink** (about 3–4 Mbit/s, shared with the other agents), not the API. HTTP/1.1 is no faster, and four
streams add only 15%. At this rate the 2.58 GB CPU shelf would take 1.6–1.8 h from the laptop. 7 of 71 chunk attempts
failed and succeeded on retry. The harness now records the status of failed attempts, which this run missed. The one
failure status seen after this was a **502 after a 19.6 s stall**, on the cleanup `GET …/checkpoints`; a retry gave the
expected 404. So a stall can end in a 502 rather than a success.
**The door → glass rate inside Fly is UNMEASURED**: it needs a Sprites token on a door Sprite, and minting one is blocked until
the user approves. The comparison to beat is the registry phase below (about 107 s).

**Registry phase on a fresh egress-open Sprite** (`bgx-glass-r-spike-pol`, timed inside the Sprite, bytes from `/proc/net/dev`):

| Step | Seconds | Bytes received |
|---|---|---|
| `apt-get install zstd` (install.sh refuses to run without it on a fresh Sprite) | 5.3 | 5.7 MB |
| `curl -fsSL https://ollama.com/install.sh \| sh` (Ollama 0.40.19; the script uses sudo, so run it before any NNP policy) | 12.2 | 1,655,861,801 (about 135 MB/s) |
| `ollama pull qwen3:4b-instruct` through the `ollama` service | 80.9 | 2,518,251,444 (**31 MB/s**; hg-dev saw about 200 MB/s earlier) |
| First generate, cold load from page cache | 8.2 (load 7.6) | — |
| **Total, before any PHI** | **about 107 s** | **about 4.18 GB** |

The install lays down 2.67 GB: CUDA v12 (1.40 GB), CUDA v13 (1.14 GB), Vulkan (44 MB), the 45 MB binary, and **37.5 MB** of
CPU libraries (`libggml-base`, `libggml-cpu-*`). A CPU-only shelf is therefore about 82.5 MB of runtime, plus the
2,497,280,480 B qwen3:4b-instruct blob (plus 274 MB for nomic-embed-text): **about 2.58 GB**. The CPU is AMD EPYC, so the
`zen4`/`x64` libs.

## What this changes in the champion plan

- **R8, births.** No hard failures in 20 births; the real risk is the ~11 s per-call stall, which hit 35% of births. A
  stall can also end in a 502: seen once after 19.6 s. 7 of 71 shelf attempts failed and passed on retry; the 2 sequential
  ones took about 12 s each.
  - Pass `?duration=1ms` on `services` PUT and start. The default 5 s log window adds 5 s to each call.
  - Use a short client timeout (about 3 s) with a retry on idempotent calls: policy POST/GET, fs/write of the same bytes, services PUT, idempotent execs.
  - After a create timeout, GET by name. A second create returns 409.
  - Expect about 3 s birth → healthy from a door inside Fly (server est.), plus any stalls.
- **R10 and signature move 7, privileges and memory.** The privileges policy constrains exec sessions only. The memory
  policy constrains nothing we could measure.
  - Start every glass (and door) service through `setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all`.
  - Keep the policy for the door's exec probes, and apply it before the first service. Never change it on a live Sprite.
  - Drop "memory caps" as a claim, or call it a setting that was not enforced.
- **R2 and signature move 1, grants.** Verified with the Apify connector instead of an echo connector.
  - Propagation is immediate, so "policies never change at runtime" is a design choice, not a necessity.
  - A Sprite outside the prefix does not see the connector in `/v1/gateway/list`. The on-camera 403 needs a direct call
    with the known connection id; `discover()`/`baseUrl()` would throw "not available" instead.
  - PATCH replaces the whole access policy, so always send it complete (prefix plus endpoint lists).
- **R3, gateway under deny-all.** Holds: 20/20 births plus the grant glass.
- **R9 and signature move 4, shelf.** Still open. Measure door → glass from a door Sprite once the restricted token exists. The
  fallback to beat is the measured registry phase: about 107 s and 4.2 GB, then lock egress live with no restart.
  The honest claim then becomes "no public DNS after the binder arrives".
- **R18, remnants.** Closed. DELETE returns 404 for the Sprite, its checkpoints and its policies, and name reuse gets a fresh
  pooled environment. The only pre-existing checkpoint, `v1`, predates the birth.
- **R11, capacity.** DELETE frees the slot at once: 3/3 rebirths succeeded on the first try. A real scan can preempt a drill
  glass with delete → create in about 1.5 s from the laptop.
- **Binder in RAM.**
  - A cold/wake cycle keeps `/dev/shm`, because the Sprite is suspended, not rebooted. Hold the Tasks lock for the whole
    incident, and delete at Resolve.
  - A privileges change restarts the environment, which wipes `/dev/shm` and the loaded model.
  - `/dev/shm` holds only 64 MiB, and `/tmp` is disk.
- **Desk golden restore.** A wrong checkpoint id still returns HTTP 200, so check the NDJSON for `"type":"error"`.
- **Glass ids.** Lowercase `[a-z0-9-]` only.

## How to reproduce
```
node scripts/spike-fleet.ts soak --count 20 --from 21              # extend the soak (M1 wants ≥ 50)
node scripts/spike-fleet.ts shelf --sprite bgx-glass-r-spikeX --mib 512 --parallel 1,4 --boundary
node scripts/spike-fleet.ts probe --path /v1/sprites/<live spike>/policy/network --count 150 --gap-ms 500 --timeout-s 3
```
The soak refuses to create a Sprite if two non-dev Sprites already exist, and only touches spike-prefixed names.
