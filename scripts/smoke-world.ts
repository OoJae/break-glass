/**
 * smoke-world: live check of the partners that reach the outside world (Apify, Box, Link),
 * from inside the Sprite, through the connector gateway.
 *
 *   AGENT_HOME=~/dev-world/.agent bun run scripts/smoke-world.ts [--apify-run] [--link-test-spend]
 *
 * Free by default: Apify Store search and a read-only Link check. If Box is connected, it writes one
 * new smoke-<time>.md file to Agent/Outbox (two versions), moves it to Agent/Approved, and checks
 * that a DELETE of that same file is refused. It touches no other Box file.
 *   --apify-run       start ONE capped run (website-content-crawler on example.com, 1 page, at most
 *                      $0.05 in charges, 120 s, 1 GB) and read its dataset
 *   --link-test-spend  create a TEST-mode spend request ($1.00 test card, charges nothing) and wait
 *                      up to 5 minutes for a human to approve it in the Link app
 * Never makes a real purchase. Exits 1 if any check against a connected provider fails.
 */
import { call, discover, sleep } from "../src/core/gateway.ts";
import { ledger } from "../src/core/ledger.ts";
import * as apify from "../src/partners/apify.ts";
import * as box from "../src/partners/box.ts";
import * as link from "../src/partners/link.ts";

const args = new Set(process.argv.slice(2));
const ACTOR = "smoke-world";
let failures = 0;

async function step<T>(name: string, run: () => Promise<T>, show: (v: T) => string): Promise<T | undefined> {
  const t0 = performance.now();
  try {
    const v = await run();
    console.log(`  ✓ ${name.padEnd(34)} ${show(v)} (${Math.round(performance.now() - t0)} ms)`);
    return v;
  } catch (err) {
    failures++;
    const e = err as Error;
    console.log(`  ✗ ${name.padEnd(34)} ${e.name}: ${e.message.slice(0, 220)}`);
    return undefined;
  }
}

const d = await discover(true);
const connected = new Set(d.connections.map((c) => c.provider));
console.log(`Connected: ${[...connected].join(", ") || "none"}`);
for (const p of ["apify", "box", "link"]) {
  if (!connected.has(p)) console.log(`  · ${p} is not connected${d.available.includes(p) ? " (available: add it in Sprites → Connectors)" : ""}`);
}

// --- Apify -------------------------------------------------------------------------------------------
if (connected.has("apify")) {
  console.log("\nApify");
  await step(
    "store search (public, no token)",
    () => apify.storeSearch("website content crawler", { limit: 3, actor: ACTOR }),
    (found) => found.map((a) => `${a.fullName} [${a.pricingModel}, ${a.users30d} users/30d]`).join("; "),
  );
  if (args.has("--apify-run")) {
    const input = {
      startUrls: [{ url: "https://example.com" }],
      crawlerType: "cheerio",
      maxCrawlPages: 1,
      maxCrawlDepth: 0,
      maxResults: 1,
      proxyConfiguration: { useApifyProxy: true }, // required by this Actor
    };
    const caps = { maxTotalChargeUsd: 0.05, timeoutSecs: 120, memoryMbytes: 1024, maxItems: 1 };
    const res = await step(
      "run website-content-crawler",
      () => apify.runAndCollect("apify/website-content-crawler", input, caps, { actor: ACTOR }),
      (r) =>
        `run ${r.run.id} ${r.run.status}: ${r.run.runTimeSecs.toFixed(1)} s on Apify, ${(r.ms / 1000).toFixed(1)} s wall, ` +
        `${r.run.computeUnits.toFixed(4)} CU, $${r.costUsd.toFixed(4)}, ${r.items.length} item(s)`,
    );
    if (res) {
      const first = res.items[0] as { url?: string; metadata?: { title?: string }; markdown?: string; text?: string } | undefined;
      console.log(`    first item: ${first?.url ?? "-"} "${first?.metadata?.title ?? ""}" (${(first?.markdown ?? first?.text ?? "").length} chars)`);
      await sleep(15_000); // Apify settles a run's usage within ~5–15 s of the end
      await step(
        "settle the run's cost (15 s later)",
        () => apify.settleRunCost(res.run.id, { actor: ACTOR }),
        (s) => `$${s.finalUsd.toFixed(6)} (booked $${s.previousUsd.toFixed(6)} at the end, adjusted ${s.adjustmentUsd >= 0 ? "+" : ""}${s.adjustmentUsd.toFixed(6)})`,
      );
    }
  } else if (process.env.APIFY_RUN_ID) {
    const id = process.env.APIFY_RUN_ID;
    const run = await step("re-read run (free)", () => apify.getRun(id, { actor: ACTOR }), (r) => `${r.id} ${r.status}, $${r.usageTotalUsd.toFixed(4)}`);
    if (run) await step("re-read its dataset (free)", () => apify.datasetItems(run.defaultDatasetId, { limit: 1, actor: ACTOR }), (items) => `${items.length} item(s)`);
  } else {
    console.log("  · paid run skipped (pass --apify-run to start one run capped at $0.05)");
  }
}

// --- Box ---------------------------------------------------------------------------------------------
if (connected.has("box")) {
  console.log("\nBox");
  const user = await step("whoami", () => box.me({ actor: ACTOR }), (u) => `user ${u.id}`);
  const outbox = await step("ensure Agent/Outbox", () => box.ensureFolderPath("Agent/Outbox", { actor: ACTOR }), (id) => `folder ${id}`);
  const approved = await step("ensure Agent/Approved", () => box.ensureFolderPath("Agent/Approved", { actor: ACTOR }), (id) => `folder ${id}`);
  if (user && outbox && approved) {
    const since = new Date(Date.now() - 2_000).toISOString();
    const name = `smoke-${new Date().toISOString().replace(/[:.]/g, "-")}.md`;
    const v1 = box.toMarkdown({ title: "Smoke test", fields: { status: "draft" }, body: "Version 1, written by the agent." });
    const v2 = box.toMarkdown({ title: "Smoke test", fields: { status: "draft" }, body: "Version 2, written by the agent." });
    const first = await step("upload new file", () => box.uploadText(outbox, name, v1, { actor: ACTOR }), (r) => `file ${r.file.id} created=${r.created}`);
    const second = await step("same name → new version", () => box.uploadText(outbox, name, v2, { actor: ACTOR }), (r) => `file ${r.file.id} created=${r.created} v${r.file.versionNumber ?? "?"}`);
    const id = second?.file.id ?? first?.file.id;
    if (id) {
      await step("download matches v2", async () => {
        const text = await box.downloadText(id, { actor: ACTOR });
        if (text !== v2) throw new Error(`downloaded ${text.length} chars that differ from what was uploaded`);
        return text.length;
      }, (n) => `${n} chars, identical`);
      await step("list versions", () => box.listVersions(id, { actor: ACTOR }), (h) => `${h.versions.length} version(s), history ${h.historyAvailable ? "available" : "refused by Box"}`);
      await step("changedSince(Outbox)", () => box.changedSince(outbox, since, { actor: ACTOR }), (cs) => cs.map((c) => `${c.file.name}: ${c.by}`).join("; ") || "no changes");
      await step("move to Agent/Approved", () => box.moveFile(id, approved, { actor: ACTOR }), (f) => `now in folder ${f.parentId}`);
      await step("DELETE is refused", async () => {
        const r = await call("box", `/2.0/files/${id}`, {
          method: "DELETE",
          allowStatus: [401, 403, 404, 405],
          retries: 0,
          actor: ACTOR,
          label: "smoke: DELETE must be refused",
        });
        if (r.status >= 200 && r.status < 300) throw new Error(`DELETE was forwarded (${r.status}); the smoke file went to the Box trash`);
        return r.status;
      }, (status) => `gateway answered ${status}`);
    }
  }
}

// --- Link --------------------------------------------------------------------------------------------
if (connected.has("link")) {
  console.log("\nLink Agent Payments");
  await step("payment methods (read-only)", () => link.listPaymentMethods({ actor: ACTOR }), (pms) => `${pms.length} method(s)`);
  if (args.has("--link-test-spend")) {
    const sr = await step(
      "TEST-mode spend request, $1.00",
      () =>
        link.requestSpend({
          amountUsd: 1,
          merchant: { name: "Stripe Press", url: "https://press.stripe.com" },
          purpose:
            "Smoke test of the Hacksgiving agent's Link integration. Test mode: Link issues a test card and nothing is charged. Approve to finish the check.",
          test: true,
          actor: ACTOR,
        }),
      (s) => `${s.id} ${s.status}; approve in the Link app${s.approvalUrl ? ` or at ${s.approvalUrl}` : ""}`,
    );
    if (sr) {
      const ok = await step("waiting for the human (≤ 5 min)", () => link.waitForApproval(sr.id, { timeoutMs: 5 * 60_000, actor: ACTOR }), (s) => s.status);
      if (ok) await step("collect the test card in memory", () => link.useCard(sr.id, (card) => `${card}`, { actor: ACTOR }), (shown) => shown);
      else await step("cancel the unapproved request", () => link.cancelSpend(sr.id, { actor: ACTOR }), (s) => s.status);
    }
  } else {
    console.log("  · test spend skipped (pass --link-test-spend; Link test mode, nothing is charged)");
  }
}

// --- Ledger ------------------------------------------------------------------------------------------
const totals = ledger().totals().filter((t) => ["apify", "box", "link"].includes(t.provider));
console.log(`\nLedger: ${totals.map((t) => `${t.provider} ${t.calls} calls $${t.costUsd.toFixed(4)} ${t.bytesOut} B out`).join(" · ") || "no partner calls"}`);
console.log("Ledger chain:", ledger().verifyChain());
process.exit(failures > 0 ? 1 : 0);
