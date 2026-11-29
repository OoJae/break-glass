# W2: the registry phase on a real glass (2026-11-29, 10:19–10:23 UTC)

Everything here was run, not assumed. The data is synthetic: W6's `demo/binder.seed.json` on the fake Box, and a
synthetic question. Nothing went to a cloud model.

## Setup

- Test glass `bgx-glass-d-920002`, created from the laptop with `sprite api POST /v1/sprites` (201 at 10:19:31Z). This
  used 0 door-token births.
- Slot A was held from 10:19:25 to 10:22:56 (3.5 min). `sprite list` showed only `bg-door` and `hg-dev` before the
  create and after the delete.
- The glass was a bundle of the 10:18 working tree: commit 278825c plus the shelf's timing lines, which went into
  71380db. Proposals were not in it yet. `bun build src/glass/main.ts --target=bun` gave 197,896 B, sha256
  `9a915ad9…b676`. It was pushed to `/home/sprite/bg/app/glass.js`, with `incident.json` (demo, fake Box,
  `shelf.backend: registry-phase`, `bundle_sha256` = that sha256) and the seed in `/dev/shm/bg`.
- The glass ran as a hardened service, the way the door starts it: `PUT /services/glass` with
  `hardenedService("/bin/bash", ["-c", "exec /.sprite/bin/bun run …/glass.js serve 2>>/dev/shm/bg-log/glass.err"])`.
  The only difference from the door is the stderr redirect into RAM, used to read the shelf's timing lines.
- No network policy at the start, as in W1's registry-phase birth. No privileges policy at any time (I-25).
- I played the door's part by hand: when the first status said `model: loading`, I POSTed `GLASS_EGRESS` and read it
  back. Then I wrote three `glass_in` files made with airlock-io: `fake_edit ada_first_tonight`, a question, `resolve`.

## The fresh glass

| | Measured |
|---|---|
| `MemTotal` / `MemAvailable` before the glass | 16,379,760 kB / 7,503,572 kB |
| Disk / `/dev/shm` | 99 G overlay / 64 M tmpfs |
| `getent hosts example.com` before the lock | rc 0 (egress open) |
| `PUT services/glass?duration=1ms` | 200 after 9.0 s (sent 10:19:48.5, `started` at 10:19:57.431) |

## Registry phase, step by step (the glass's own timings)

| Step | Time | Notes |
|---|---|---|
| Fetch the pinned Ollama 0.40.19 archive, check its sha256, keep the CPU runtime | **13,065 ms** | 1,649,689,331 B streamed through zstd and tar in Bun. sha256 matched the pin `8eb99f9d…070f`. 82,549,978 B kept: `bin/ollama` and the 49 files directly in `lib/ollama/` (CUDA and Vulkan folders skipped). No sudo, no install.sh |
| `setpriv --no-new-privs ollama serve` answers `/api/version` | **204 ms** | |
| `POST /api/pull qwen3:4b-instruct` | **16,361 ms** | about 150 MB/s (the spike measured 31 MB/s, 80.9 s) |
| First status: `self_check`, `egress_ok: null`, `model: loading` | 10:20:27.286Z | 29.9 s after the service started |
| Warm (1-token chat, model load) | **23,969 ms** | `model_ready` at 53,755 ms since the process started |
| Lock: `POST policy/network GLASS_EGRESS` | 204 at 10:21:14.7 | read back exactly |
| The gate passes (both names refused) | 77,899 ms since start | the gate re-checks every 1 s |
| Mount (fake Box, 7 files) | 34 ms | |
| ER sheet written, status `er_sheet` | 77,969 ms; 10:21:15.468Z | 0.8 s after the lock POST returned; `model: ready` |

After the lock, `getent hosts example.com` and `getent hosts registry.ollama.ai` both gave rc 2.

## Hardening of the processes

From `/proc/<pid>/status` on the glass:

| Process | Uid | NoNewPrivs | CapEff | CapBnd |
|---|---|---|---|---|
| `bun run glass.js serve` (the service) | 1001 | 1 | 0 | 0 |
| `ollama serve` (the glass's child) | 1001 | 1 | 0 | 0 |
| a `sprite exec` session, for comparison | 1001 | 0 | `a82435fb` | `a82435fb` |

So exec sessions on a glass keep capabilities (there is no privileges policy, I-25), and only fixed commands may run
there (I-29). The glass and its model server do not.

`curl 127.0.0.1:11434/api/ps` (the `ollama_ps` proof) listed `qwen3:4b-instruct`, Q4_K_M, size 3,186,108,660,
`context_length` 4096, `size_vram` 0, expiring 5 minutes after its last use (`keep_alive` 5m).

## The loop on the real glass

| Step | Measured |
|---|---|
| `fake_edit ada_first_tonight` written to `in/` | 10:21:34.889 |
| roster `plan_edit` in `out/` | 10:21:35.037: `on_call [child_a, child_b, spouse]`, `plan_version 6`, `edited_by child_a`, `changed_by human`; then needs with the new order |
| question `q01` written to `in/` | 10:21:35.756 |
| `answer_ready` | 10:22:13.510Z: `ok true`, `ms 37,715`, `cited_files 2`, `version 1`, `box_file_id null` (fake Box) |
| `MemAvailable` after the answer | 4,232,156 kB |
| `resolve` written to `in/` | 10:22:26.705 |
| `postmortem_ready` | 10:22:26.726Z: `ok true`, files postmortem and review, `box_writes_total 4`, `box_writes_outside_window 0` |
| statuses `resolving`, `resolved` | 10:22:26.721 and 10:22:28.825 (2.1 s apart) |
| After resolve | `/dev/shm/bg` held only `out/`; no `ollama` process was left |
| `cpu.stat usage_usec` for the whole run | 371,109,255 (371 CPU-s, including the zstd unpack, the pull, the warm and one answer) |
| `/home/sprite/bg` | 2.5 G (runtime and model) |
| Delete | `sprite destroy --force` 10:22:50.9 → 10:22:51.9; `GET` → 404 `sprite not found` |

The answer file itself was wiped with the rest of `/dev/shm/bg` at resolve (the fake Box lives in RAM), as designed.

## Findings for other workstreams

- **The door's `install_ollama` step is not needed.** The glass fetches the CPU runtime itself, as an unprivileged
  hardened process. That avoids install.sh running as root with open egress (critique P0-10) and the 2.67 GB CUDA
  install. It took 13.1 s.
- **The door locks egress on the first status.** In registry-phase, that status (phase `self_check`, model `loading`
  or `failed`) came 29.9 s after the service started. The door has no code for this yet: `lockEgress` has no caller
  after birth.
- **Service logs are on disk.** A service's stdout and stderr go to `/.sprite/logs/services/<svc>.log` (root-owned).
  The glass logs only error codes, binder paths and timings, never binder text.
- **The glass is restarted after it exits.** After the resolved exit, the service manager started `glass.js serve`
  again. The new process finds no `incident.json` (wiped), writes nothing and exits after 30 s, holding the keep-awake
  hold meanwhile. The door deletes the Sprite at resolve, which ends this.
- **The warm is slower here than on hg-dev.** It took 24 s right after the pull (hg-dev: 5.4 s from the page cache).

## How to reproduce

```
bun build src/glass/main.ts --target=bun --outfile glass.js
# holding /tmp/bg-slots/A: create bgx-glass-d-92nnnn with sprite api, push glass.js, incident.json (registry-phase)
# and demo/binder.seed.json, PUT services/glass with hardenedService(...), then watch /dev/shm/bg/out and lock egress
# when the first status says model loading. Delete the Sprite and confirm the 404.
```
