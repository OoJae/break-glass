/**
 * Roster rules (src/door/roster.ts, BUILD_SPEC §3.6): a plan_edit with a new #1 pages on_call_changed to them and
 * re-sends unanswered ASKs within one courier poll; a model_proposal is only adopted after the editor's yes.
 */
import { describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createCourier } from "../src/door/courier.ts";
import { openIncident, transition } from "../src/door/incidents.ts";
import { openOps, type IncidentRow, type Ops } from "../src/door/opslog.ts";
import { onRoster, onRosterConfirm, type PageSender, type RosterDeps } from "../src/door/roster.ts";
import { createInbox, createOutbox, memFs } from "../src/shared/airlock-io.ts";
import { PATHS, newEpoch, type DecisionRecord, type PageSlots, type RoleId, type RosterBody, type TemplateId } from "../src/shared/contracts.ts";
import { demoFamily, testFamily } from "./fixtures/door/families.ts";

process.env.AGENT_HOME ??= mkdtempSync(join(tmpdir(), "bg-roster-ledger-"));
const T0 = new Date("2026-11-29T08:07:16Z");

interface Sent {
  to: RoleId;
  template: TemplateId;
  slots: PageSlots;
  decision_id: string | null;
}

function setup() {
  const ops = openOps(join(mkdtempSync(join(tmpdir(), "bg-roster-")), "ops.db"));
  const row = openIncident(ops, { mode: "demo", familyId: "demo", situation: "er_visit", kind: "dev", now: T0 });
  for (const s of ["paging", "birthing", "live"] as const) transition(ops, row.incident_id, s, { glass: `bgx-glass-d-${row.incident_id}` });
  const sent: Sent[] = [];
  const desk: RosterBody[] = [];
  const timeline: string[] = [];
  const orders: string[][] = [];
  let n = 0;
  const pages: PageSender = {
    async send(_i, to, template, slots, link) {
      sent.push({ to, template, slots, decision_id: link?.decision_id ?? null });
      return `p-${row.incident_id}-${String(++n).padStart(3, "0")}`;
    },
  };
  const deps: RosterDeps = {
    ops,
    family: demoFamily(),
    pages,
    writeDesk: async (_id, body) => void desk.push(body),
    timeline: (_i, type) => void timeline.push(type),
    onOrder: (_i, order) => void orders.push([...order]),
  };
  return { ops, row, deps, sent, desk, timeline, orders, live: () => ops.incident(row.incident_id) as IncidentRow };
}

function openAsk(ops: Ops, id: string, n: number, to: RoleId) {
  const decision = { decision_id: `d-${id}-00${n}`, step: "pet_care" } as DecisionRecord;
  ops.putAsk({ decision_id: decision.decision_id, incident_id: id, step: "pet_care", to_role: to, page_id: `p-${id}-01${n}`, verdict: null, decision });
}

const planEdit = (on_call: RoleId[]): RosterBody => ({ on_call, plan_version: 7, changed_by: "human", source: "plan_edit", edited_by: "child_a" });

describe("plan_edit", () => {
  test("a new #1 gets on_call_changed, unanswered ASKs are re-sent to them (answered ones are not), and the desk gets the roster", async () => {
    const s = setup();
    openAsk(s.ops, s.row.incident_id, 1, "child_b");
    openAsk(s.ops, s.row.incident_id, 2, "child_b");
    s.ops.answerAsk(`d-${s.row.incident_id}-002`, "no");
    const out = await onRoster(s.live(), planEdit(["child_a", "child_b", "spouse"]), s.deps);
    expect(out).toEqual({ adopted: true, newFirst: "child_a", resent: [`d-${s.row.incident_id}-001`] });
    expect(s.sent).toEqual([
      { to: "child_a", template: "on_call_changed", slots: { rank: 1, place: "hosp_02" }, decision_id: null },
      { to: "child_a", template: "ask_yes_no", slots: { step: "pet_care" }, decision_id: `d-${s.row.incident_id}-001` },
    ]);
    expect(s.ops.ask(`d-${s.row.incident_id}-001`)).toMatchObject({ to_role: "child_a", verdict: null });
    expect(s.ops.roster(s.row.incident_id)?.on_call).toEqual(["child_a", "child_b", "spouse"]);
    expect(s.desk).toEqual([planEdit(["child_a", "child_b", "spouse"])]);
    expect(s.timeline).toEqual(["plan_changed", "roster_updated"]);
    // The pager's escalation order and the phones panel follow the new order before on_call_changed goes out.
    expect(s.orders).toEqual([["child_a", "child_b", "spouse"]]);
  });

  test("the same #1 pages nobody", async () => {
    const s = setup();
    expect(await onRoster(s.live(), planEdit(["child_b", "spouse", "child_a"]), s.deps)).toEqual({ adopted: true, newFirst: null, resent: [] });
    expect(s.sent).toEqual([]);
    expect(s.desk).toHaveLength(1);
  });

  test("end to end: the glass's plan_edit pages the new #1 within one courier poll", async () => {
    const s = setup();
    const glassFs = memFs(() => T0);
    const deskFs = memFs(() => T0);
    const courier = createCourier({
      ops: s.ops,
      families: { real: testFamily(), demo: demoFamily() },
      link: "off",
      glassFs: () => glassFs,
      deskFs,
      emit: () => undefined,
      now: () => T0,
      handlers: {
        onGlass: async (incident, env) => {
          if (env.kind === "roster") await onRoster(incident, env.body, { ...s.deps, writeDesk: (id, body) => courier.writeDesk("roster", id, body) });
        },
        onDesk: async () => undefined,
      },
    });
    const out = await createOutbox({ fs: glassFs, dir: PATHS.glass.out, direction: "glass_out", epoch: newEpoch(T0.getTime(), () => 0.3) });
    await out.write("roster", s.row.incident_id, planEdit(["child_a", "child_b", "spouse"]));
    await courier.pollGlass(s.live());
    expect(s.sent.map((p) => [p.to, p.template])).toEqual([["child_a", "on_call_changed"]]);
    await courier.deskIdle();
    const { items } = await createInbox({ fs: deskFs, dir: PATHS.desk.in, direction: "desk_in" }).poll();
    expect(items.map((i) => i.kind)).toEqual(["roster"]);
  });
});

describe("model_proposal", () => {
  test("not adopted: roster_confirm goes to the editor; adopted, paged and forwarded only on yes", async () => {
    const s = setup();
    const proposal: RosterBody = { on_call: ["child_a", "child_b"], plan_version: 8, changed_by: "agent", source: "model_proposal", edited_by: "child_a" };
    const out = await onRoster(s.live(), proposal, s.deps);
    expect(out).toEqual({ adopted: false, confirm_id: `d-${s.row.incident_id}-901` });
    expect(s.sent).toEqual([{ to: "child_a", template: "roster_confirm", slots: { role: "child_a", order: ["child_a", "child_b"] }, decision_id: `d-${s.row.incident_id}-901` }]);
    expect(s.ops.roster(s.row.incident_id)?.on_call).toEqual(["child_b", "child_a", "spouse"]);
    expect(s.desk).toEqual([]);
    expect(await onRosterConfirm(s.live(), `d-${s.row.incident_id}-999`, "yes", s.deps)).toBeNull();
    const yes = await onRosterConfirm(s.live(), `d-${s.row.incident_id}-901`, "yes", s.deps);
    expect(yes).toEqual({ adopted: true, newFirst: "child_a", resent: [] });
    expect(s.ops.roster(s.row.incident_id)).toMatchObject({ on_call: ["child_a", "child_b"], pending: null });
    expect(s.desk.map((b) => b.source)).toEqual(["model_proposal"]);
  });

  test("a proposal compiled from an older plan.md than the adopted roster's is dropped: no roster_confirm (V2P2S-06, defense in depth)", async () => {
    const s = setup();
    await onRoster(s.live(), { on_call: ["child_a", "child_b", "spouse"], plan_version: 7, changed_by: "human", source: "plan_edit", edited_by: "child_a" }, s.deps);
    const sentBefore = s.sent.length;
    const stale = await onRoster(s.live(), { on_call: ["child_b", "child_a", "spouse"], plan_version: 6, changed_by: "agent", source: "model_proposal", edited_by: "spouse" }, s.deps);
    expect(stale).toEqual({ adopted: false, confirm_id: null, stale: true });
    expect(s.sent).toHaveLength(sentBefore);
    expect(s.ops.roster(s.row.incident_id)).toMatchObject({ on_call: ["child_a", "child_b", "spouse"], plan_version: 7, pending: null });
    // A proposal from the same plan.md version (a prose-only plan) is still confirmed.
    const same = await onRoster(s.live(), { on_call: ["spouse", "child_a"], plan_version: 7, changed_by: "agent", source: "model_proposal", edited_by: "spouse" }, s.deps);
    expect(same.adopted === false && same.confirm_id).toBe(`d-${s.row.incident_id}-901`);
  });

  test("a no discards the proposal and pages nobody else", async () => {
    const s = setup();
    const out = await onRoster(s.live(), { on_call: ["spouse"], plan_version: 9, changed_by: "agent", source: "model_proposal", edited_by: null }, s.deps);
    expect(out.adopted).toBe(false);
    expect(s.sent[0]).toMatchObject({ to: "child_b", template: "roster_confirm" });
    const confirm = out.adopted ? "" : (out.confirm_id ?? "");
    expect(await onRosterConfirm(s.live(), confirm, "no", s.deps)).toBe("discarded");
    expect(s.ops.roster(s.row.incident_id)?.pending).toBeNull();
    expect(s.sent).toHaveLength(1);
    expect(s.desk).toEqual([]);
  });
});
