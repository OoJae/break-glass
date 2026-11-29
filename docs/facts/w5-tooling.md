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
