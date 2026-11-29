# (working title) hacksgiving-agent

Personal agent that runs on a Fly.io Sprite and uses Sprites connectors (Anthropic, TypeSafe Jev, Pinecone, Box, Apify, Ollama, Link).

## Layout
- `src/core/`: the substrate
  - `gateway.ts`: connector self-discovery plus a metered, retrying client. The Sprite holds no keys.
  - `ledger.ts`: hash-chained SQLite log of every call, judgment, decision and payment.
  - `sprite.ts`: checkpoints and keep-awake.
  - `fleet.ts`: other Sprites via a restricted token, plus egress policies.
- `src/partners/`: one typed module per connector.
- `scripts/doctor.ts`: proves the substrate works from inside the Sprite.
- `docs/VERIFIED_FACTS.md`: measured platform behaviour. Trust it over docs.

## Dev loop
```
COPYFILE_DISABLE=1 tar --no-xattrs -czf - --exclude node_modules --exclude .git . | sprite exec --stdin -s hg-dev -- bash -c 'mkdir -p ~/app && tar xzf - -C ~/app'
sprite exec --no-stdin -s hg-dev -- bash -lc 'cd ~/app && bun install && bun run doctor'
```
