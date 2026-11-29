> SYNTHETIC: fictional people. This kit's examples are made up. Never commit a filled-in copy of it.

# A real family binder: setup (about 40 minutes)

This folder is the starting point for a family's own binder in Box, for drills and real nights. Break Glass reads only
the files named below, so keep the file names and the section headings exactly.

| File | Who writes it | What Break Glass does with it |
|---|---|---|
| `README.md` | the family | reads it; nothing depends on it |
| `plan.md` | the family | who is on call, in order; places; needs; who to tell; what it may do alone |
| `medical/<person>.md` | the family, in plain words | quotes lines changed since the last verification on the ER sheet |
| `records/<person>.record.md` | the agent account, after a person verified it | builds the ER sheet from it |
| `records/sources/<person>.source.md` | the agent account | the exact copy of `medical/<person>.md` that was verified |

`<person>` is the subject's id in family.json (`subject.person`, for example `dad`): 2 to 16 lowercase letters,
digits or `_`, starting with a letter.

## 1. Fill it in on the laptop (20 minutes)

1. Copy the kit out of the repo, so the real files can never be committed:

   ```bash
   cp -R demo/real-family-template ~/family-binder && rm ~/family-binder/SETUP.md && cd ~/family-binder
   ```

2. Rename the person files to the subject's id, for example `dad`, and set `person: dad` in the record's front matter:

   ```bash
   mv medical/person.md medical/dad.md
   mv records/person.record.md records/dad.record.md
   mv records/sources/person.source.md records/sources/dad.source.md
   ```

3. `plan.md`: under `## On call`, list the people in the order they should be woken, one per line, as
   `1. Name — role_id`. Use the role ids in family.json (`roster[].role`). Fill `## Places` with family.json place ids,
   `## Needs`, `## Notify` (relatives to tell who are not on call) and `## Agent may do alone` (step ids). Write
   anything else in plain words under other headings.
4. `medical/dad.md`: plain words. Medicines with dose and when, allergies, conditions, wishes, doctors, insurance,
   who to call.
5. Delete the first line (the SYNTHETIC line) of `README.md`, `plan.md` and `medical/dad.md`, and the SYNTHETIC title
   line of `records/dad.record.md`.
6. `records/dad.record.md`: the same facts in the record format, one `- head | key: value` line each. The person who
   checks it against `medical/dad.md` puts their name in `verified_by` and the date in `verified_at`.
7. Keep the copy that was verified, and its sha1:

   ```bash
   cp medical/dad.md records/sources/dad.source.md
   shasum records/sources/dad.source.md   # put this in the record's source_sha1, or delete that line
   ```

8. Check, from the repo, with the family.json that `init` wrote:

   ```bash
   bun run src/demo/seed.ts check-real ~/family-binder --family <path to family.json>
   ```

   Fix every `problem:` line and run it again until it ends with `ok:`. The `note:` lines are for your information.

## 2. Make the folder in Box (15 minutes)

1. In the Box account of the person who keeps the binder, create a top-level folder named exactly **Family Binder**.
   Version history needs a paid plan (Personal Pro or a Business trial) on that account.
2. Invite each on-call person's own Box account as **Editor**. Put each person's Box user id in family.json
   (`box_user_id`), so the glass can say who edited plan.md.
3. Invite the **Break Glass agent account** (the one the Box connector was authorized with) as **Editor**. With one
   Box connection, every glass can read what that account can read. So do this only once the binder has its own
   connection (`bgx-glass-r-`), or while the public demo is closed.
4. Each person uploads their own files from their own account: `README.md`, `plan.md`, `medical/dad.md`. Box then
   shows who wrote each version.
5. Never upload `records/` or `Proposals/` yourself. Everything written through the connector is authored by the agent
   account, and a proposal counts as approved only when a person ticked it. The team writes the checked `records/`
   files as the agent account, from a glass that holds the binder's Box grant, on the first Box day. Until then the ER
   sheet lists nothing as verified.

## 3. Before the first drill (5 minutes)

1. Download the Family Binder folder from Box as a zip, unzip it, and run the check on it again.
2. Tell the team the subject's id and who is on call tonight. The first scan is a drill (`drill: true`), never a real
   emergency.
