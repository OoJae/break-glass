> SYNTHETIC: fictional people. Made up for the Break Glass demo. Not medical advice.

# Box human script: make the Demo Family's human versions (about 20 minutes)

Everything written through a Box connection is authored by the agent account. So the files people write in the
binder (README, plan.md, medical/) must be uploaded by people, from their own Box accounts, in this order. Then Box's
version history shows "v5 · Ben" on plan.md and "v3 · Mom" on medical/dad.md, and Ada's live edit on camera becomes
"v6 · Ada". The agent's files (records/, Proposals/) come later from `seedBox`, never from a person.

**Box stamps each version with the real time.** The fake Box seed tells a story from Nov 22 to Nov 28; real Box will show
the day you do this. Mom's line carries its date in her own words ("started it on 2026-11-28"), so the ER sheet still
quotes that date.

## Before you start (5 minutes)

1. Make three free Box accounts with plus-addressed email, for example `you+ben@…`, `you+ada@…` and `you+mom@…`. Name
   them **Ben Demo**, **Ada Demo** and **Linda Demo** (Mom). If Box refuses a plus address, use any address you control.
2. Open each account in its own browser profile or private window, so you never log out. Keep the profiles' names on
   screen: the author of every upload matters.
3. Version history needs a paid plan on the folder's owner (Personal Pro or a Business trial). Ben owns the folder
   here, so put Ben's account on the trial, or create the folder in your paid account and invite Ben too.
4. On the laptop, stage every upload with the exact file name Box must see. Run this from the repo root:

```bash
cd demo
U=~/Desktop/box-uploads; rm -rf "$U"
stage() { mkdir -p "$U/$1" && cp "$2" "$U/$1/$3"; }
stage 01-ben-readme "binder/Demo Family/README.md" README.md
stage 02-ben-plan-v1 history/plan.v1.md plan.md
stage 03-ben-dad-v1 history/dad.v1.md dad.md
stage 04-mom-mom-v1 "binder/Demo Family/medical/mom.md" mom.md
stage 05-mom-plan-v2 history/plan.v2.md plan.md
stage 06-ada-plan-v3 history/plan.v3.md plan.md
stage 07-ben-plan-v4 history/plan.v4.md plan.md
stage 08-ben-dad-v2 "binder/Demo Family/records/sources/dad.source.md" dad.md
stage 09-ben-plan-v5 "binder/Demo Family/plan.md" plan.md
stage 10-mom-dad-v3 "binder/Demo Family/medical/dad.md" dad.md
```

Each folder holds one file. Its number is the order; the word after it is whose account uploads it.

## The folder and the invitations (as Ben, 3 minutes)

1. Create a top-level folder named exactly **Demo Family**.
2. Inside it, create a folder named **medical**.
3. Invite as **Editor**: Ada's account, Mom's account, and the **Break Glass agent account** (the one the Box
   connector was authorized with). Invite the agent account to Demo Family only: with one Box connection, every glass
   can read whatever that account can read.
4. Accept the invitations in Ada's and Mom's windows.

## The uploads, in order (10 minutes)

Upload into Demo Family, or into Demo Family/medical for the `dad.md` and `mom.md` files. When Box says a file with
that name exists, choose **Upload new version**, never "keep both".

| Step | Account | Upload | Box shows afterwards |
|---|---|---|---|
| 01 | Ben | `README.md` | README.md v1 |
| 02 | Ben | `plan.md`: the first plan (Ben, then Mom) | plan.md v1 |
| 03 | Ben | `medical/dad.md` | dad.md v1 |
| 04 | Mom | `medical/mom.md` | mom.md v1 |
| 05 | Mom | `plan.md`: adds the Needs section | plan.md v2 · Mom |
| 06 | Ada | `plan.md`: Ada first on weekdays, Aunt Rosa added | plan.md v3 · Ada |
| 07 | Ben | `plan.md`: what Break Glass may do alone | plan.md v4 · Ben |
| 08 | Ben | `medical/dad.md`: tamsulosin and Dad's wishes (the version Ben verifies) | dad.md v2 · Ben |
| 09 | Ben | `plan.md`: the weekend order, Ben, Ada, Mom | plan.md v5 · Ben |
| 10 | Mom | `medical/dad.md`: her lisinopril line | dad.md v3 · Mom |

Check: open plan.md's version history (5 versions, the last by Ben) and dad.md's (3 versions, the last by Mom). If a
number is off, stop and tell W6: the glass and the captions count on them.

Do not upload anything from `records/`, `records/sources/` or `Proposals/` yourself. Those must be the agent's: a
proposal counts as approved only when a person, not the agent, made its ticked version.

## The Box user ids (the team, 5 minutes, right after step 10)

The glass knows who edited plan.md only by Box user id: it looks up the account that made the version in family.json.
`demo/family.demo.json` holds the fake Box's ids (`u-ben`, `u-ada`, `u-mom`). With it, Ada's edit on real Box belongs
to nobody: the door does not page her as #1, and the ER sheet says "Linda Demo" where it should say "Mom". So, before
anyone films:

1. Tell the team the uploads are done. They read the three ids from the version history you just made, on a test glass
   (only `bgx-glass-` Sprites hold the Box grant), during the S0.9 checks. They take the glass slot first (BUILD_SPEC
   §2.4) and destroy the glass afterwards. From the repo root:

   ```bash
   git archive HEAD src demo package.json | sprite exec --stdin -s <test glass> -- bash -c 'mkdir -p ~/w6 && tar xf - -C ~/w6'
   sprite exec --no-stdin -s <test glass> -- bash -lc 'cd ~/w6 && bun run src/demo/seed.ts box-ids --connection <Box connection id>'
   ```

   The connection id is the `demo=` one in `BG_BOX_CONNECTIONS`. It prints the account that made each version in the
   table above, then one id per person. It exits 0 when each person's versions came from one account, no two people
   share an account, and none came from the agent account. It cannot see whose account is whose, only what each one is
   called, so read the lines before you use the ids: each person's line must show their own account (Ben Demo, Ada
   Demo, Linda Demo). An account with another name gets a warning, not an error. Swapped browser profiles look just
   like that, and with swapped ids the glass would credit Ada's edit to Ben. Its last two lines are the commands for
   steps 2 and 3, with the ids filled in.
2. Setup A (bg-door): deploy the door with the ids. W5 writes them into bg-door's `secrets/family.demo.json`:

   ```bash
   ./break-glass deploy door --prod --box gateway --box-users child_b=<Ben's id>,child_a=<Ada's id>,spouse=<Mom's id>
   ```

3. Setup B (the laptop door): write the Demo Family for real Box outside the repo, check it, and start the door with
   `BG_DEMO_FAMILY=~/bg-secrets/family.demo.box.json`:

   ```bash
   mkdir -p ~/bg-secrets
   bun run src/demo/seed.ts box-family Ben=<id> Ada=<id> Mom=<id> > ~/bg-secrets/family.demo.box.json
   bun run src/demo/seed.ts check-family ~/bg-secrets/family.demo.box.json --box gateway   # must end with "ok:"
   ```

Leave `demo/family.demo.json` as it is: the fake Box needs its ids.

## The agent's files (not you)

From a test glass on the first Box day, `seedBox` writes `records/dad.record.md` (2 versions),
`records/sources/dad.source.md` (2 versions) and `Proposals/P-0004-dad.md` (open) through the gateway, as the agent
account. It never creates the folder and refuses human paths.

## S0.9: does Box's phone editor save one version per save? (2 minutes)

Never rehearse on plan.md: its version numbers are on camera.

1. In Ada's account on her phone, open Box in the browser and create `Demo Family/Scratch/phone-test.md` with one line.
2. Edit it three times, tapping save each time, about 10 seconds apart.
3. Open its version history on the laptop and write down how many versions there are: 4 means one per save; more
   means autosaves. Tell W2 the number.

## On camera: Ada's edit (live)

In Ada's account on her phone, open `plan.md` in Box's editor. Move `1. Ada — child_a` to the top of `## On call`,
renumber Ben to 2, and add the line `Tonight I'm first, I'm five minutes away. (Ada)` under the first paragraph. The
result is exactly `demo/edits/ada_first_tonight.plan.md`. Save once. Box shows **plan.md v6 · Ada**, and within one
5-second poll the glass reads the new order and the door pages Ada as #1. That page needs the door started with the
Box user ids from the step above.
