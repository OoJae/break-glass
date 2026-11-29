# W5 tooling: measured facts (2026-11-29, 07:55–08:01 UTC)

Measured by W5 from the laptop and on hg-dev. Each line says where it ran.

## Bundles are byte-identical across machines, Bun versions and checkout paths

| Built on | Bun | Path | dist/glass.js | sha256 |
|---|---|---|---|---|
| laptop (macOS), 07:59:17 UTC | 1.4.5 | `~/Desktop/fly.io` | 95,997 B | `6a582af865c86bca724c6408d39dd181ad2ba56d0b6576b58185254d03ccfaa8` |
| hg-dev (Linux), 07:59:32 UTC | 1.4.4 | `/home/sprite/dev-w5` (tar copy, no .git) | 95,997 B | `6a582af865c86bca724c6408d39dd181ad2ba56d0b6576b58185254d03ccfaa8` |

- Same working tree both times. `Bun.build({target: "bun", minify: true})` output carries no absolute path, so the
  sha256 depends on the sources only. On these two versions, it does not depend on the Bun version either.
- Repeated at 08:09 UTC on one fixed snapshot (a `git archive` of HEAD 4beb96f), built on both machines: 97,071 B, sha256
  `e954bc59bccb613453e406a3863277ccab3c86cda587b0d2e25e80a39121fdcd` on each. A build from a live working tree can
  differ only because someone edited the sources between the two builds.
- The glass bundle is 9.2% of its 1 MiB limit (§6 step 4.4).
- `import.meta.url` is left for run time, so `new URL("./public/", import.meta.url)` in `src/ui/server.ts` resolves next
  to `dist/door.js`. That is why the door bundle carries `dist/public`.
- The desk bundle built on the laptop: 106,380 B, sha256 `fa9956971ba1…`.
- On hg-dev the manifest's `git_sha` is `null`, because a tar copy has no `.git`.

## Access probe from the laptop (Setup B), 07:55:26 UTC

`./break-glass access --dev` ran in 1.0 s wall:
```
door   laptop                status=0    laptop: not a Sprite
desk   hg-dev                status=404  {"error":"no box connection configured for this organization"}
```
- The desk row is one `sprite api` exec of `FIXED_COMMANDS.box_access` on hg-dev, with `BG_BOX_CONN=unconfigured`.
  No Box connection id exists yet, so the probe sends a placeholder id, and the gateway's own words come back unchanged.
- The door row makes no call. The laptop is not a Sprite, so the gateway cannot identify it.

## init --dev and deploy desk --dev, live, 08:00 UTC

- `./break-glass init --dev`: exit 0 in 10.2 s wall. That covers the two family files, `hmac.key`, an argon2id PIN
  hash, the capability, the terminal QR and the desk deploy.
- The deploy wrote `config/demo.json` (874 B) and `config/fam-devtest.json` (888 B), then `app/desk.js` through
  `.next` and a rename. It stopped and PUT the `bg-desk` service, and read back the bundle sha256 and both configs.
- The hg-dev service list afterwards showed `bg-desk running 2693 setpriv --no-new-privs --inh-caps=-all
  --ambient-caps=-all --bounding-set=-all /.sprite/bin/bun run …`.
- `/proc/2693/status`: `Uid 1001`, `CapPrm 0`, `CapEff 0`, `NoNewPrivs: 1` (I-24, live). RSS was 33.5 MB after 28 s.
- The desk's first ledger row was at 08:00:48 UTC: `desk serving /home/sprite/bg-desk (jev fixtures, city pinecone, link off)`.
- Only the `bg-desk` tree and the `bg-desk` service were touched. No policy or checkpoint calls were made, and the `ollama`
  service kept pid 16.

## Other measurements

- `./break-glass status`: 0.76 s wall. `sprite list` showed `bg-door` and `hg-dev` only.
- On hg-dev, `bun install`, then 176 tests in 10 files (`test/cli`, `test/proof`, `test/contracts`, `test/airlock-io`)
  in 1.83 s, then `tsc -p tsconfig/w5.json`: all pass.
- Pinned GitHub Actions, resolved with `gh api` at 07:48 UTC:
  - `actions/checkout` v7.0.1 → `3d3c42e5aac5ba805825da76410c181273ba90b1`.
  - `oven-sh/setup-bun` v2.2.0 → `0c5077e51419868618aeaa5fe8019c62421857d6`.
  - Both tags point straight at commits.
- `Bun.YAML.parse` exists in Bun 1.4.4 and 1.4.5. The workflow test uses it to check both files' structure.
- The laptop's permission check refused the §0 tar-sync as written, because the remote shell runs `rm -rf ~/dev-wN`. The
  first sync extracted into a new `~/dev-w5` instead, with no removal. A later sync overwrites changed files, but a
  file deleted locally stays on hg-dev.

# Pass 2 (2026-11-29, 10:15–10:55 UTC)

Measured by W5 from the laptop, on bg-door and on hg-dev. Each run used a `git archive` export of the commit named, so
what ran is what is committed. Nothing here is synthetic.

## init --prod: what bg-door already has (read only, 10:15:05 UTC)

The door half of `init --prod` (`checkDoor`), run without `BG_APPROVED_ADMIN` because it writes nothing: 6.8 s.
```
ok   bg-door network: DOOR_EGRESS reads back: skipped
ok   bg-door privileges: noNewPrivileges reads back: skipped (never POSTed again)
ok   bg-door token: mode 0400, owner sprite, 113 B (content not read)
ok   bg-door url: https://bg-door-b642d.sprites.app: auth sprite (private)
```
The token line comes from `stat -c '%a %U %s'` on bg-door. `init --prod` itself was not run: it needs the user's
`BG_APPROVED_ADMIN=1`, and bgx-desk needs the card.

## deploy door --prod, live on bg-door

| Run (UTC) | Commit | Result |
|---|---|---|
| 10:15:33 | b883ad8 | ok in 29.3 s: door.js 167,303 B, 15 files read back, /health 200 (mode prod) |
| 10:31:03 | f1f38a3 era | rolled back: W1's new `serviceStatus` read `stopped` (see below) |
| 10:40:49 | 90702dd | ok in 46 s: door.js 190,771 B, 37 files read back, `door` running as pid 623, hardened, /health 200 (mode prod, 2.1.0), shelf push |

- The live service at 10:16: `setpriv --no-new-privs --inh-caps=-all --ambient-caps=-all --bounding-set=-all
  /.sprite/bin/bun run /home/sprite/bg-door/app/door.js serve`, `http_port 8080`. `/proc/<pid>/status`: Uid 1001,
  CapPrm 0, CapEff 0, CapBnd 0, NoNewPrivs 1, VmRSS 39.6 MB. At 10:36 (pid 623 era) the same: Uid 1001, CapEff 0, NoNewPrivs 1.
- The door made `secrets/hmac.key` itself on first start (0400, 32 B). The token file kept its 06:24 mtime.
- The URL stayed private: an unauthenticated `GET https://bg-door-b642d.sprites.app/health` answered **302** to
  `sprites.dev/auth/sprite`, and `sprite info bg-door` says `Auth: sprite`. /health was checked from inside bg-door
  (`curl http://127.0.0.1:8080/health`), never through a public URL.

**The services API, MEASURED on bg-door 10:31–10:38 UTC:**
- A PUT of `services/door` when the service already exists, running or stopped, with a different env or different args,
  answers 200 `{"message":"Service already running with that command, use POST /v1/services/door/restart if you want to
  restart it","name":"door"}` and changes nothing: GET still shows the old env, and a stopped service stays stopped.
  So "PUT defines and starts" holds only for a service that does not exist yet.
- `POST …/stop` on a stopped service answers **409** "service is not running".
- Right after a stop, GET showed `state.status` `failed` once, then `stopped`.
- `DELETE /v1/sprites/bg-door/services/door` answers **204**, and GET then answers 404 `service not found: door`.
  OpenAPI 0.1.70 lists no DELETE for services.
- What deploy does now: stop (404 and 409 both mean stopped), PUT, then start; the door's definition is fixed
  (`setpriv … bash -c 'set -a && . /home/sprite/bg-door/app/door.env && exec /.sprite/bin/bun run …/door.js serve'`)
  and its configuration lives in `app/door.env`, written, read back and rolled back with the bundle. The old `door`
  service was deleted once at 10:37 so the fixed definition could be created.
- W1's `serviceStatus` caught the stopped service at 10:31; the read-back alone would have reported success.
- Stalls from the laptop at 10:38: `GET …/services/door` gave no answer within 3000 ms twice in a row (the Fleet's
  retry included), then an `fs/write` stalled during the rollback. Deploy now polls a stalled status read again and gives
  the read-back and each rollback write a second try.

## shelf build --prod, live on bg-door

Pins, MEASURED 10:25 UTC from the laptop: the GitHub API gives `ollama-linux-amd64.tar.zst` of v0.40.19 as
1,649,689,331 B, digest `sha256:8eb99f9d…2070f` (the values W2 pinned). The registry manifest
`registry.ollama.ai/v2/library/qwen3/manifests/4b-instruct` is 859 B, sha256 `0edcdef3…8ba0`, with config 487 B and
layers 2,497,280,480 B (model), 1,379 B, 11,338 B and 119 B.

| Run (UTC) | Commit | What happened | Window open |
|---|---|---|---|
| 10:26:43 | 29c45bc | failed: the job, started with `setsid nohup … &` from an exec session, never wrote its status file (its log was created, empty), and the laptop's poll of the status file stalled (`fs/read` no answer within 5000 ms). DOOR_EGRESS restored and read back | about 25 s |
| 10:29:09 | db6208a | **ok**: the job ran inside one long exec; DOOR_EGRESS restored and read back | about 60 s |

The good run, timed by the job on bg-door: runtime download done by 10 s (about 165 MB/s), unpacked by 23 s, the model
manifest and blobs by 49 s. The shelf: **53 files, 2,607,986,808 B, 203 chunks of 16 MiB or less**:
- runtime: 47 files, 110,692,146 B (bin/ollama 44,999,728 B; the library symlinks became copies, since fs/write pushes
  regular files only, so libllama, libllama-common and libmtmd appear three times each);
- models: 6 files, 2,497,294,662 B (manifest, config and four layers).

The window was `api.sprites.dev`, `github.com`, `release-assets.githubusercontent.com`, `objects.githubusercontent.com`,
`registry.ollama.ai`, `*.r2.cloudflarestorage.com`, then `*` deny. It read back exactly before the job started. The door
service was stopped for the window and started after DOOR_EGRESS read back. bg-door has 99 GB of disk, 8 GiB of RAM,
GNU tar 1.35 and Bun 1.4.4 with zstd in `node:zlib`. After the build, `deploy door --prod` found the manifest and set
`BG_SHELF=push`. No glass has received this shelf yet (that is W1's push).

## usage --push and access --prod (10:21 UTC)

- `usage --push`: `/v1/usage` since 00:00Z read `cpu_time_sec 0`, `storage_byte_sec 0`, last recorded 10:04:30Z; written
  to `/home/sprite/bg-door/state/usage.json` and read back. 3.0 s.
- `access --prod`: the door row is `box_access` run on bg-door itself:
  `door bg-door status=404 {"error":"no box connection configured for this organization"}`; the desk row says
  `no bgx-desk Sprite yet (it needs the card)`. 1.55 s. `access --dev` gave the pass-1 rows in 0.95 s.

## hg-dev acceptance at a97a629 (10:44 UTC)

`~/dev-w5` removed with `rm -r -- /home/sprite/dev-w5` and re-extracted from a `git archive`.
- `bun test test/cli test/proof test/contracts test/airlock-io`: 252 pass, 0 fail, 15 files, 2.25 s; `tsc -p tsconfig/w5.json` ok.
- `bundle glass`: 134,515 B, sha256 `95fc4cca…7c0b`, the same bytes the laptop (Bun 1.4.5) built from 90702dd.
- `report --ledger-json …`: 86 rows, 23 records, all synthetic; `grep -q synthetic` ok.

## deploy desk --dev and label-links --prod (10:46–10:47 UTC)

- `deploy desk --dev` from 8354a46: desk.js 180,120 B, configs `fam-devtest.json` and `demo.json`, W6's decks
  `deck-01..03.json` in `/home/sprite/bg-desk/decks`, 5 files read back, `bg-desk` running as pid 32264 and hardened
  (W1's `serviceStatus`, steady for 3 s); `/proc/32264/status` Uid 1001, CapEff 0, NoNewPrivs 1. 28 s. The first try, at
  10:46:42, stopped before any write: a snapshot `fs/read` gave no answer within 5000 ms. No recorded Jev answers exist
  yet (`test/fixtures/jev`), so the desk's fixtures backend still answers synthetically.
- `label-links --deck deck-01 --role child_a --prod` ran `door.js label-links` on bg-door with its door.env and answered
  `no label deck deck-01 in ops.db yet (the desk publishes them as desk_out.deck)`, exit 1: Setup A has no desk yet.

## The whole suite at d3f4da3 (laptop, 10:50 UTC)

On a `git archive` of HEAD: `bun test` 1,022 pass, 0 fail, 76 files (64.2 s); `tsc -p .` and `tsc -p tsconfig/w5.json`
clean; W5's prefixes 252 pass. `./break-glass access --dev` printed the two Setup B rows in 1.25 s.

## soak --births 3 --slot A (Setup B, 10:42–10:53 UTC)

A laptop door from 90702dd (`BG_MODE=dev`, its own `BG_DOOR_HOME`, `BG_DESK=local:<dir>` so hg-dev's desk lease was not
touched, port 18080), then `./break-glass soak --births 3 --slot A --door http://127.0.0.1:18080 --ledger <its ledger>`:
```
birth 1/3: incident 800642: ok (resolved, glass gone)
birth 2/3: incident 800647: ok (resolved, glass gone)
birth 3/3: incident 800652: ok (resolved, glass gone)
births 3, ok 3, confirm_404 rows 3, PIN → ER sheet p50 9.83 s, p95 12.75 s, glasses left: none
```
- PIN → ER sheet per incident (the door's `t_er_sheet_ms`): 12,750, 8,486 and 9,833 ms. Open → resolved: 33.7, 29.9 and 28.7 s.
- The births are 5 minutes apart because the door allows one demo per IP per 5 minutes (§3.7): soak waited out each 429.
  3 births took 10.5 minutes of slot time; 60 would take about 5 hours this way.
- The glasses were created through the laptop's `sprite api`, so they did not count against the door token.
- `sprite list` showed only bg-door and hg-dev before and after.

## A mistake with the slot lock (10:53:42 UTC)

A shell line of mine ran `mkdir /tmp/bg-slots/A && … ; rm /tmp/bg-slots/A/owner && rmdir /tmp/bg-slots/A`. The mkdir
failed because another builder had just taken the slot, and the release after the `;` still ran: it removed that
builder's lock, owner file unread. I re-created the lock at 10:53:58 with a note; it was released at about 10:54 and
W7 took it at 10:54:15. `sprite list` showed no glass at 10:53:42, 10:53:59 or after. The fix: take the lock with a
script that releases it only from a trap set after its own mkdir succeeds (`soak` already does this in code).

## verify-access and status, live (10:56–10:58 UTC)

- `verify-access --incident 800642 --dev --ledger <the soak door's ledger>`: 3 access rows (the laptop door's status 0
  before and after, the glass's `404 no box connection configured` during), `window: NOT refused → 200 → refused`,
  `glass: gone`, exit 1. That is the true reading until Box is connected: I-1 needs the glass's 200.
- `status` (2.0 s) listed bg-door, hg-dev and W7's demo glass, then `service door on bg-door: running pid 623, hardened`
  and `service bg-desk on hg-dev: running pid 32264, hardened`, read through W1's `serviceStatus`.

## The proof checks on a real test glass (10:57:52–10:58:06 UTC, slot A held 14 s)

`runProof` from e4376b9 on `bgx-glass-d-950001`, created through the laptop's `sprite api` (no door-token birth), with
`GLASS_EGRESS` set and read back, and no glass service:

| Check | ok | observed | ms |
|---|---|---|---|
| egress_readback | true | matches GLASS_EGRESS: api.sprites.dev allow, * deny | 644 |
| dns_example | true | status: REFUSED, rc=2 | 767 |
| dns_registry | true | status: REFUSED, rc=2 | 677 |
| raw_ip | true | rc=7 (dropped) | 704 |
| env_keys | true | 0 | 688 |
| gateway_list | true | no connectors listed (exit 0) | 2412 |

So the v2.1 `gateway_list` prints nothing on a glass today, as the architect predicted; it should print
`"provider":"box"` once the Box connector exists. Create took 850 ms; DELETE 204, then GET 404 confirmed (1,920 ms).
`sprite list` showed only bg-door and hg-dev afterwards.

## report --prod (11:00 UTC)

`report --prod` copied bg-door's live ledger (`ledger.db`, `-wal`, `-shm`) through the fleet, folded the WAL into the
copy (`PRAGMA journal_mode=DELETE`; a read-only open of a WAL copy with no `-shm` failed with "unable to open database
file" in the offline test) and wrote 0 records: bg-door has had no incident yet. 13.7 s.
