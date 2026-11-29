/** Desk configs per namespace, the in/ reader (I-5: files failing parseEnvelope are dropped) and the out/ writer. */
import { describe, expect, test } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deskConfigs, domainsOf, loadDeskConfig } from "../src/desk/config.ts";
import { airlockIssue, openDeskInbox } from "../src/desk/inbox.ts";
import { openDeskOutbox } from "../src/desk/outbox.ts";
import { createOutbox, memFs } from "../src/shared/airlock-io.ts";
import { deskConfigPath, envelopeFileName, envelopeSchema, parseEnvelope } from "../src/shared/contracts.ts";
import { AT, DEMO_CONFIG, NEEDS, SESSION } from "./fixtures/desk/samples.ts";

const EPOCH = "0miixt9k0abc";

function rootWith(configs: Record<string, unknown>): string {
  const root = mkdtempSync(join(tmpdir(), "desk-cfg-"));
  mkdirSync(join(root, "config"));
  for (const [ns, c] of Object.entries(configs)) writeFileSync(deskConfigPath(ns, root), typeof c === "string" ? c : JSON.stringify(c));
  return root;
}

describe("desk configs: one per namespace", () => {
  test("a valid config loads for its own namespace only", () => {
    const root = rootWith({ demo: DEMO_CONFIG, "fam-jae1": { ...DEMO_CONFIG, family_id: "fam-jae1", namespace: "fam-jae1" } });
    expect(loadDeskConfig(root, "demo")).toEqual({ config: DEMO_CONFIG, issues: [] });
    expect(loadDeskConfig(root, "fam-jae1").config?.family_id).toBe("fam-jae1");
    expect(loadDeskConfig(root, "fam-none").config).toBeNull();
    expect(loadDeskConfig(root, "spike-eval").issues[0]).toContain("does not match");
  });

  test("a config for another namespace, an unknown owner or a bad schema is treated as missing", () => {
    const root = rootWith({
      "fam-abcd": DEMO_CONFIG,
      "fam-own1": { ...DEMO_CONFIG, family_id: "fam-own1", namespace: "fam-own1", owner: "uncle" },
      "fam-bad1": { ...DEMO_CONFIG, roles: "everyone" },
      "fam-json": "{not json",
    });
    expect(loadDeskConfig(root, "fam-abcd").issues).toEqual(["namespace demo in a file for fam-abcd"]);
    expect(loadDeskConfig(root, "fam-own1").issues).toEqual(["owner uncle is not in roles"]);
    expect(loadDeskConfig(root, "fam-bad1").config).toBeNull();
    expect(loadDeskConfig(root, "fam-json").issues[0]).toContain("cannot read");
  });

  test("the lookup caches by mtime and reports each bad file once", () => {
    const root = rootWith({ demo: DEMO_CONFIG });
    const seen: string[] = [];
    const configs = deskConfigs(root, (i) => seen.push(i.namespace));
    expect(configs("demo")).toEqual(DEMO_CONFIG);
    expect(configs("fam-zzzz")).toBeNull();
    expect(configs("fam-zzzz")).toBeNull();
    expect(seen).toEqual(["fam-zzzz"]);
    expect([...domainsOf(DEMO_CONFIG).role]).toEqual(["child_b", "child_a", "spouse", "aunt"]);
    expect([...domainsOf(DEMO_CONFIG).place]).toEqual(["hosp_02", "home"]);
  });
});

describe("in/: files failing parseEnvelope are dropped (I-5)", () => {
  test("good files pass in order; corrupt, misnamed, oversized and wrong-kind files are dropped", async () => {
    const fs = memFs();
    const door = await createOutbox({ fs, dir: "/d/in", direction: "desk_in", epoch: EPOCH, now: () => new Date(AT) });
    await door.write("session", "1207", SESSION);
    // seq 2..5: files the door's writer would never produce, written by hand under valid names.
    const bad = (seq: number, kind: string, data: string) => fs.write(`/d/in/${envelopeFileName(EPOCH, seq, kind)}`, data);
    await bad(2, "needs", "{not json");
    await bad(3, "needs", JSON.stringify({ v: 1, epoch: EPOCH, seq: 3, kind: "needs", incident_id: "1207", from: "door", at: AT, body: { ...NEEDS, note: "Dad takes warfarin" } }));
    await bad(4, "status", JSON.stringify({ v: 1, epoch: EPOCH, seq: 4, kind: "status", incident_id: "1207", from: "door", at: AT, body: {} }));
    await bad(5, "needs", JSON.stringify({ v: 1, epoch: EPOCH, seq: 6, kind: "needs", incident_id: "1207", from: "door", at: AT, body: NEEDS }));
    await bad(6, "needs", "x".repeat(17_000));
    const good = { v: 1, epoch: EPOCH, seq: 7, kind: "needs", incident_id: "1207", from: "door", at: AT, body: NEEDS };
    await bad(7, "needs", JSON.stringify(good));
    await fs.write("/d/in/.lease.json", "{}");

    const inbox = openDeskInbox({ fs, dir: "/d/in" });
    const r = await inbox.drain();
    expect(r.accepted.map((a) => [a.envelope.seq, a.envelope.kind])).toEqual([
      [1, "session"],
      [7, "needs"],
    ]);
    expect(r.dropped.map((d) => d.name.slice(13))).toEqual(["000002-needs.json", "000003-needs.json", "000004-status.json", "000005-needs.json", "000006-needs.json"]);
    expect(r.dropped[1]!.issues).toEqual(["$.body.(extra key): not allowed"]);
    expect(r.dropped[2]!.issues[0]).toBe("$.kind: not a kind of this direction");
    expect(r.dropped[4]!.issues[0]).toContain("limit is 16384");
    expect(r.dropped.every((d) => d.issues.every((i) => !i.includes("warfarin")))).toBe(true);
    expect(inbox.cursor()).toEqual({ epoch: EPOCH, seq: 7 });
    expect((await inbox.drain()).accepted).toEqual([]);
  });

  test("a dropped file's issues never carry text the sender chose: not in a key name, a kind or a parse error", () => {
    const needs = envelopeSchema("desk_in", "needs");
    expect(airlockIssue("$.body.Dad takes warfarin 5mg: not allowed", needs)).toBe("$.body.(extra key): not allowed");
    expect(airlockIssue("$.body.Dad: warfarin 5mg: not allowed", needs)).toBe("$.body.(extra key): not allowed");
    expect(airlockIssue("$.body.needs.warfarin_5mg: not allowed", needs)).toBe("$.body.needs.(extra key): not allowed");
    expect(airlockIssue("$.body.needs.pet_care_by: does not match ^([01][0-9]|2[0-3]):[0-5][0-9]$", needs)).toBe("$.body.needs.pet_care_by: does not match ^([01][0-9]|2[0-3]):[0-5][0-9]$");
    expect(airlockIssue("$.body.on_call[1]: expected string, got number", needs)).toBe("$.body.on_call[1]: expected string, got number");
    expect(airlockIssue('$.kind: "warfarin" is not allowed in desk_in (allowed: session, needs)', needs)).toBe("$.kind: not a kind of this direction");
    expect(airlockIssue("not UTF-8 JSON: JSON Parse error: Unexpected identifier \"warfarin\"", needs)).toBe("not UTF-8 JSON");
    expect(airlockIssue("$.body.x: required", null)).toBe("$.(extra key): required");
  });

  test("a resumed reader starts after its cursor; a gap holds files back until it times out", async () => {
    const fs = memFs();
    const door = await createOutbox({ fs, dir: "/d/in", direction: "desk_in", epoch: EPOCH, now: () => new Date(AT) });
    await door.write("session", "1207", SESSION);
    await door.write("needs", "1207", NEEDS);
    await door.write("needs", "1207", NEEDS);
    fs.files.delete(`/d/in/${envelopeFileName(EPOCH, 2, "needs")}`);
    let now = 0;
    const inbox = openDeskInbox({ fs, dir: "/d/in", cursor: { epoch: EPOCH, seq: 0 }, gapTimeoutMs: 10_000, nowMs: () => now });
    expect((await inbox.drain()).accepted.map((a) => a.envelope.seq)).toEqual([1]);
    now = 10_001;
    const r = await inbox.drain();
    expect(r.gaps).toEqual([{ epoch: EPOCH, seq: 2, reason: "timeout" }]);
    expect(r.accepted.map((a) => a.envelope.seq)).toEqual([3]);
  });
});

describe("out/: the desk's writer", () => {
  test("writes envelopes the door's parseEnvelope accepts, and prunes files older than 24 h", async () => {
    const fs = memFs(() => new Date("2026-11-27T00:00:00Z"));
    await fs.write(`/d/out/${envelopeFileName("0mii00000abc", 1, "desk_status")}`, "{}");
    const { outbox, pruned } = await openDeskOutbox({ fs, dir: "/d/out", epoch: EPOCH, now: () => new Date(AT) });
    expect(pruned).toBe(1);
    const w = await outbox.write("dial_state", null, { steps: [] });
    const bytes = (await fs.read(`/d/out/${w.name}`))!;
    expect(parseEnvelope("desk_out", bytes, w.name).ok).toBe(true);
  });
});
