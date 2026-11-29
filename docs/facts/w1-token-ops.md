# W1 M0.5: the door's token from bg-door, push throughput, stalls, api.sock, and /dev/shm

Measured 2026-11-29, 07:51–08:09 UTC. Nothing here is synthetic.

- **Door-side runs** (`scripts/w1-door-probe.ts`, bundled with `bun build --target=bun`):
  - Uploaded with `sprite api` fs/write to `/home/sprite/bg-door/spike/` and run with `sprite exec -s bg-door -- bun run …`.
  - Every call went through `createFleet(tokenTransport(), "door")`, so the guards applied.
  - The transport was wrapped only to log each attempt.
  - Two test glasses were created with the door's token: `bgx-glass-d-910001` (the full probe) and `bgx-glass-d-910002` (`--mode shm`).
- **Laptop spikes:** four more test glasses (`bgx-glass-d-910003…910006`), created through `sprite api` (the cli transport). They do not count against the door token. Arbitrary commands ran on them with `sprite exec`, as builder spikes on test glasses.
- **Cleanup:** every glass was deleted, its 404 was confirmed door-side, and the laptop read 404 too. `sprite list` ended with `bg-door` and `hg-dev`.
- **Slot A** was held for each run and released within 4 minutes. The door token's creation count went up by 2.

## Headlines

1. **Push qualifies for every mode, at 8 streams: 38.6 MB/s ≥ 28 MB/s (§4.5).**
   - Each 16,777,216 B chunk takes 3.2–3.5 s whatever the stream count, so a stream carries about 5 MB/s, and throughput grew linearly up to 8 streams.
   - 4 streams (the spec's number) gave only 19.9 MB/s, which fails the rule.
   - At 38.6 MB/s the 2.58 GB shelf takes about 67 s. At 4 streams it would take about 130 s.
2. **Every Fleet op but fs/rename worked with the restricted token** on a `bgx-glass-d-` glass, at about 0.1–0.4 s door-side (table below).
   - fs/rename is not shown to work door-side. Its one attempt answered HTTP 500 (`open /dev/shm/bg/probe: no such file or directory`), because the privileges POST just before it had wiped `/dev/shm` (§4). No later door-side rename was tried. The door's airlock writes rename every file, so fs/rename with the token is a pending live check (Setup A). Through the cli transport it works (W1 verifier's live birth, 09:03 UTC).
   - `/v1/usage` is refused (403).
   - The guard refuses checkpoint and non-fixed exec before any request.
3. **No stall in 288 door-side attempts** (0 timeouts; the one 5xx was that fs/rename 500, an error, not a stall), so whether the 3 s retry helps is still UNTESTED.
4. **The token file** is `sprite:sprite`, mode 0400, 113 B. bg-door's exec sessions run as `sprite` (uid 1001, NoNewPrivs 1), so `tokenTransport()` can read it, and a hardened door service running as `sprite` will be able to as well.
5. **A hardened service can use `/.sprite/api.sock`** (keep-awake works): Tasks GET 200, POST 201, PUT 200, DELETE 204, and Bun `fetch({unix})` 200.
6. **The first privileges POST restarts a fresh glass and wipes `/dev/shm`**, even with no service running. The POST returns in 0.2 s; the wipe followed 0.7–1.5 s later in one run and more than 5 s later in another.
7. **For tens of seconds after that restart, fs/write and a newly started hardened service do not see the same `/dev/shm`.**
   - In 2 of 2 door-side runs, a file written about 5 s after the POST was invisible to a service started about 10 s after it, and the service's `/dev/shm` file never became visible to fs/read in 20 s. Disk (`/home/sprite/bg`) was shared both ways.
   - About 40 s after the POST, the round trip worked again (spike 4).
   - **With no privileges policy at all, fs/write and a hardened service share `/dev/shm` both ways** (spike 4, about 5 s including the service start).
   - So the §6 birth order (privileges in parallel with egress, then fs/write of `incident.json` into `/dev/shm`, then the service) loses the airlock. Setting privileges and waiting about 40 s would blow the 15 s ER-sheet budget.
   - **The measured fix:** never set the privileges policy on a glass. It constrains exec sessions only, and the guard already limits exec to fixed commands. The glass service is hardened by `setpriv` (I-24), which is what actually holds (`NoNewPrivs 1`, `CapEff 0`, sudo refused, §6).

## 1. Every Fleet op with the restricted token (`bgx-glass-d-910001`, from bg-door)

| Op (birth order) | Result | Door-side ms |
|---|---|---|
| `fleet.list("bgx-")` before create | 200, `[]` | ~100 |
| create | 201, status `cold`, URL `https://bgx-glass-d-910001-b642d.sprites.app` | 471 |
| policy_set network `GLASS_EGRESS` | 204 | 214 |
| policy_get network | 200, `networkPolicyMatches` true | 194 |
| policy_set privileges `{noNewPrivileges:true}` | 204 (and it restarts the environment: §4) | 216 |
| policy_get privileges | 200 `{"noNewPrivileges":true}` | 189 |
| fs_write `/dev/shm/bg/probe/a.txt` mode 0644 | 200 | 106 |
| fs_read of that file | the bytes were gone (wiped by the restart, §4) | 361 |
| fs_list of its directory | 404 → `null` | 190 |
| fs_rename in that directory | **500** `open /dev/shm/bg/probe: no such file or directory` | 413 |
| fs_delete of a file, of a missing file, recursive delete of a directory | all succeeded (the Fleet accepts 200/204/404) | 104–206 |
| fs_read of a missing file / fs_list of a missing directory | 404 → `null` / 404 → `null` | ~190 |
| service_put `probe` (`hardenedService("bash", …)`, `?duration=1ms`) | 200 | 136 |
| service_put of the identical definition again | success ("already running" handled) | 126 |
| service_start on the running service | 200 | 120 |
| exec `cpu_stat` | exit 0, `usage_usec 140927` | 112 |
| exec `env_keys` | exit 0, `0` | 120 |
| exec `dns_example` | `status: REFUSED`, `rc=2` | 145 |
| exec `raw_ip` | `rc=7` (curl: could not connect) | 115 |
| exec `gateway_list` | exit 0, but it lists about 30 providers (see Problems) | 390 |
| exec a command that is not fixed | refused by `fleetOpAllowed` before any request | 0 |
| checkpoint a glass | refused by `fleetOpAllowed` (I-9) | 0 |
| get | 200, status `running` | 95 |
| list `bgx-glass-` | `["bgx-glass-d-910001:running"]` | 100 |
| usage `GET /v1/usage?start=…` | **403** `usage.read or full access without sprite restrictions is required` | 88 |
| service_stop | 200 | 408 |
| destroy: DELETE, then GET until 404 | 204, then 404 confirmed | 539 |
| get after destroy | 404 → `null` | 180 |

Not tried with this token: restore (glasses never restore, and the door has no desk yet) and any name outside `bgx-` (prod-setup.md).

## 2. Push throughput (door → glass, `fs/write` to `/home/sprite/bg/shelf/…` on disk)

512 MiB of random bytes in 32 chunks of 16,777,216 B (`randomBytes`, generated before the create in 1.8 s). The same chunks were reused for every run.

| Streams | Wall s | MB/s (10⁶) | Chunk ms p50 / p95 / max | Attempts | Failed |
|---|---|---|---|---|---|
| 1 | 105.5 | **5.09** | 3271 / 3417 / 3425 | 33 | 0 |
| 4 | 27.0 | **19.89** | 3353 / 3411 / 3459 | 33 | 0 |
| 8 | 13.9 | **38.60** | 3412 / 3548 / 3549 | 33 | 0 |

- After each run, `listDir` showed all 32 files at exactly 16,777,216 B.
- Reading chunk 0 of the 4-stream run back took 266 ms (63 MB/s), and its sha256 matched.
- The 33rd attempt in each run is the directory listing.
- **Decision (§4.5):** push qualifies at 8 streams.
  - The shelf push should use 8 parallel writes, not 4. More than 8 is untested.
  - Each 16 MiB write needs about 3.4 s, longer than the 3 s stall budget, which is why `writeFile`'s timeout adds body time (3 s + bytes at 250 kB/s, about 70 s for a chunk).

## 3. Stalls and the 3 s retry

- **The run:** 120 alternating `GET /v1/sprites/<glass>/policy/network` calls on the fresh glass. Half went through the Fleet (3 s and one retry) and half through a Fleet with a 30 s budget.
  - Fleet: p50 100 ms, p95 109 ms, max 190 ms.
  - 30 s budget: p50 98 ms, p95 104 ms, max 109 ms.
  - Nothing took over 2.5 s.
- **Across all 288 door-side attempts:** 0 timeouts, and one 5xx: the fs/rename 500 above (an immediate error about the wiped directory, not a stall). The slow attempts were only the 16 MiB writes, which are slow by size.
- **So the retry was never exercised door-side.** The 4% stall rate was measured from the laptop (spike-fleet.md), and it did not show up from bg-door in this window.
- **From the laptop, later (w1-setup-b.md §3, 10:25 UTC):** 6 calls timed out on their first 3 s attempt in one Setup B run; the retry saved 3 (a destroy, a desk read, a 404 check). The 3 it did not save were fs/writes to a glass, 2 within seconds of its create; the birth retry (`-2`) recovered.
- **One laptop data point:** in spike 2, `PUT /services/probe` right after a privileges restart timed out twice at 3 s (both Fleet attempts), so the call failed. With a 20 s budget, the same PUT succeeded in spike 3.

## 4. The privileges policy, `/dev/shm`, and services

**The privileges POST restarts a fresh glass.** `bgx-glass-d-910002` (door-side) had no service, and the only policy set first was network:

| t after the POST | `/dev/shm/bg/m/0.txt` (written before) | exec `cpu_stat` |
|---|---|---|
| 195 ms (the POST returned) | present | `usage_usec 68821` |
| 656 ms | present | `usage_usec 10575` (a new cgroup: the container was recreated) |
| 1465 ms and after | **gone** | 16411, 23473, … |

- **The second wipe:** in spike 3 (laptop), markers that exec wrote about 5 s after the POST were gone by the next exec, about 2 s later. So the wipe is not always over within 1.5 s.
- **What survived** in the door-side run: a file written with fs/write after the wipe read back at once, 5 s later, and again about 25 s later.

**Who sees whose `/dev/shm` after that restart:**

| Run | Written by | Then read by | Seen? |
|---|---|---|---|
| 910001 (door) | hardened service: `/dev/shm/bg/svc/report.txt` | fs/read, polled for 20 s | **no** |
| 910002 (door) | fs/write: `/dev/shm/bg/m/1.txt` | hardened service started 5 s later (`ls`, `cat`, `df` showed 0 used) | **no** |
| 910002 (door) | hardened service: `/dev/shm/bg/svc/report.txt` | fs/read, polled for 20 s | **no** |
| 910002 (door) | hardened service: `/home/sprite/bg/svc/report.txt` | fs/read | yes |
| 910005 (laptop) | hardened service: `/dev/shm/svc-marker.txt`, `/.sprite/tmp/svc-marker.txt` | exec `ls` | yes, both |
| hg-dev, 06:45 (BUILD_SPEC §10) | fs/write | exec `cat` | yes |
| 910006 (laptop), **no privileges policy** | fs/write `/dev/shm/bg/in/a.txt` | hardened service `cat` | **yes** |
| 910006 (laptop), **no privileges policy** | hardened service `/dev/shm/bg/out/a.txt` | fs/read | **yes** |
| 910006 (laptop), privileges POST, then about 40 s | fs/write `in/b.txt` ↔ a new hardened service `out/b.txt` | both ways | **yes** |

- **Mounts in both views:** `/dev/shm` is tmpfs dev 0:59 (64 MiB), `/run` 0:61, `/mnt` 0:62, and `/.sprite/tmp` is tmpfs 0:54 with `master:10` propagation.
- **What a hardened service cannot write:** `/run` and `/mnt` (permission denied). It can write `/dev/shm` and `/.sprite/tmp`.
- **The in-Sprite API socket has no fs routes:** `/v1/fs/list` and `/v1/sprites/<name>/fs/list` return `404 page not found`.
- **A process started from an exec session survives the session:** `setsid nohup sleep 900 &` was still running 3 s later with PPID 1.
- **Spike 4 (910006) after the privileges POST:**
  - `in/a.txt` was gone 654 ms after the POST and stayed gone.
  - `out/a.txt` (the service's) was there afterwards. Services come back after such a restart (spike-fleet §2), so it was most likely re-written by the restarted service.
- **The earlier reading in this file, that services have a `/dev/shm` of their own, was wrong.** The split is a window after the privileges restart, not a property of services. Matching device numbers (0:59) in both views fit this.
- **What this means for §6 (birth order):**
  - Step 4.3 (privileges, in parallel with egress) followed by step 4.4 (fs/write of `incident.json`, events and the seed into `/dev/shm`) loses those files: first to the wipe, then to the window.
  - Disk paths are shared throughout, so the shelf push (disk) is unaffected.
  - W1's `birth.ts` therefore never sets the privileges policy on a glass (decision D-W1-1 in the W1 report).

## 5. Token file and the door's user

`stat /home/sprite/bg-door/secrets/token`, from bg-door:
- owner `sprite`, group `sprite` (gid 1001), mode `0400`, 113 bytes;
- the probe ran as `sprite` (uid 1001), and bg-door exec sessions show `NoNewPrivs: 1`;
- bg-door reports 8 GiB of RAM (`free -m`: 8192 total) and Bun 1.4.4 at `/.sprite/bin/bun`.

The content was never printed. `tokenTransport()` refuses a token file that group or others can read.

## 6. `/.sprite/api.sock` from a hardened service (the door's keep-awake)

From `hardenedService("bash", …)` on `bgx-glass-d-910002` (`uid=1001`, `NoNewPrivs: 1`, `CapEff: 0000000000000000`):

| Call over the socket | Answer |
|---|---|
| socket | `srw-rw-rw- root root /.sprite/api.sock` |
| `GET /v1/tasks` | 200 `{"tasks":[]}` |
| `POST /v1/tasks {"name":"bg-probe","expire":"2m"}` | 201 `{"expires_at":…,"name":"bg-probe","started_at":…}` |
| `PUT /v1/tasks/bg-probe {"expire":"2m"}` | 200 |
| `GET /v1/tasks` | 200, lists `bg-probe` |
| `DELETE /v1/tasks/bg-probe` | 204 |
| Bun `fetch("http://sprite/v1/tasks", {unix: "/.sprite/api.sock"})` | 200 |
| `sudo -n true` | refused: "no new privileges" flag (rc 1) |

`src/core/sprite.ts` `holdAwake()` (PUT, falling back to POST) therefore works from a hardened service.

## Problems found (for their owners)

- **The privileges policy breaks the `/dev/shm` airlock (architect: I-25 and §6; W2; W5 for bgx-desk):** see §4.
  - Measured fix: never set the privileges policy on a glass, and keep `setpriv` hardening on every service (I-24).
  - For bgx-desk (W5 `init --prod`): set privileges before anything else, then wait about 60 s (40 s measured) before writing desk files or PUTting `bg-desk`. Or skip the policy there too.
  - bg-door's policy was set at 06:23, before anything existed, so it has long settled.
- **`FIXED_COMMANDS.gateway_list` (architect; W5 `runProof`):** it greps every `"provider"` in `/v1/gateway/list`, and that body also lists the `available` catalogue. On a glass it prints about 30 names (agentmail, anthropic, apify, assemblyai, blotato, box, …), so the `gateway_list` proof can never show "only box". It needs to read only `connections`.
- **Shelf concurrency (W5 shelf manifest and push, W1 `shelf.ts`):** use 8 parallel chunk writes (§2).

## How to reproduce

```
bun build scripts/w1-door-probe.ts --target=bun --outfile /tmp/w1-door-probe.js
# upload with sprite api fs/write to /home/sprite/bg-door/spike/w1-door-probe.js, holding /tmp/bg-slots/A, then:
sprite exec --no-stdin -s bg-door --env AGENT_HOME=/home/sprite/bg-door/spike/w1-agent -- \
  bun run /home/sprite/bg-door/spike/w1-door-probe.js --id 910001 --out /home/sprite/bg-door/spike/w1-probe.json
sprite exec ... --mode shm --id 910002 --out /home/sprite/bg-door/spike/w1-probe-shm.json
```
The raw JSON reports stay on bg-door under `/home/sprite/bg-door/spike/`.

## Since pass 1

- The `--mode shm` run that measured §4 was removed from `scripts/w1-door-probe.ts` after the measurement: since contracts v2.1 the guard refuses a privileges policy on any glass (I-25, D32), so the Fleet can no longer send it. The script as run is at commit e461f1f.
