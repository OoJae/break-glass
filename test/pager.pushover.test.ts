/**
 * The Pushover backend over real HTTP against a fake connector gateway (BUILD_SPEC §4.2, §3.5), so the default
 * transport (gatewayPushover → core call()) is tested too, not only the pager's logic:
 *   - one JSON request per call to <gateway>/1/…, with no Authorization header and no app token field;
 *   - priority 2 (retry 60, expire 1800) only for a real emergency page; receipts polled, cancelled on our own ack;
 *   - retries: 0: a 5xx or a timeout is tried once and only the 60 s re-ring sends it again; a 4xx is never re-sent;
 *   - validateUsers(): users/validate.json once per key; a key Pushover says does not exist is an `error` event and then
 *     gets the UI copy only; any other answer (a token 400, no active device, no answer) is reported and the key stays in use;
 *   - the ledger row of each call has its path and status, never the message, its signed link or the user key.
 * The fake answers the way pushover.net/api documents; the live gateway is checked once the connector exists
 * (docs/facts/w6-pushover.md).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ledger } from "../src/core/ledger.ts";
import { MODE_RULES, PAGE_TEMPLATES, V, renderPage, type FamilyConfig, type IncidentMode, type OutgoingPage, type PageSlots, type RoleId, type TemplateId } from "../src/shared/contracts.ts";
import { PageDeliveryError, PushoverRejectedError, createPager, createPushover, gatewayPushover, pagePriority, type PagerEvent } from "../src/door/pager/index.ts";

const BEN_KEY = "uQiRzpo4DXghDmr9QzzfQu27cmVRsG";
const ADA_KEY = "azGDORePK8gMaC0QOYAMyEEuzJnyUi";
const UNKNOWN_KEY = "gznej3rKEVAvPUxu9vvNnqpmZpokzF";
const KNOWN = new Set([BEN_KEY, ADA_KEY]);
const DEMO: FamilyConfig = V.family.parse(JSON.parse(readFileSync(join(import.meta.dir, "../demo/family.demo.json"), "utf8")));
const familyWith = (keys: Partial<Record<RoleId, string>>): FamilyConfig => ({
  ...DEMO,
  family_id: "fam-test1",
  label: "Test Family",
  box_root: "Family Binder",
  auth: { ...DEMO.auth, demo_pin: null },
  roster: DEMO.roster.map((m) => ({ ...m, pushover_user: keys[m.role] ?? null })),
});
const REAL = familyWith({ child_b: BEN_KEY, child_a: ADA_KEY });
const DOOR = "https://bg-door-b642d.sprites.app";
const SIGNED = "eyJhIjoiYWNrIiwicCI6InAtMTIwNy0wMDEifQ.c2lnbmF0dXJlLW9mLXRoZS1hY2stbGluaw";

interface Seen {
  method: string;
  path: string;
  auth: string | null;
  type: string | null;
  body: Record<string, unknown> | null;
}
interface Answer {
  status: number;
  body?: unknown;
  delayMs?: number;
}
const seen: Seen[] = [];
/** Answers to use instead of the normal ones, per gateway path, first in first out. */
const answers = new Map<string, Answer[]>();
const ackedReceipts = new Set<string>();
const ACKED_AT_S = Math.floor(Date.parse("2026-11-29T08:07:30Z") / 1000);
const PREFIX = "/v1/gateway/pushover/conn-test";
let server: ReturnType<typeof Bun.serve>;
let baseBefore: string | undefined;

const reply = (status: number, body: unknown) => Response.json(body, { status });
/** pushover.net/api, as far as these tests need it. The gateway adds the app token, so a request that carries one is a bug. */
function pushoverAnswer(method: string, path: string, body: Record<string, unknown> | null): Response {
  if (body && "token" in body) return reply(400, { token: "invalid", errors: ["application token is invalid"], status: 0, request: "r0" });
  if (method === "POST" && path === "/1/messages.json") {
    if (!KNOWN.has(String(body?.user))) return reply(400, { user: "invalid", errors: ["user identifier is invalid"], status: 0, request: "r1" });
    if (body?.priority === 2 && !(Number(body.retry) >= 30 && Number(body.expire) <= 10_800)) return reply(400, { errors: ["retry and expire are required for priority 2"], status: 0, request: "r2" });
    return reply(200, { status: 1, request: `req${seen.length}`, ...(body?.priority === 2 ? { receipt: `rc${seen.length}` } : {}) });
  }
  const r = /^\/1\/receipts\/([A-Za-z0-9]+)(\.json|\/cancel\.json)$/.exec(path);
  if (r && method === "GET" && r[2] === ".json") {
    const acked = ackedReceipts.has(r[1]!);
    return reply(200, { status: 1, acknowledged: acked ? 1 : 0, acknowledged_at: acked ? ACKED_AT_S : 0, expired: 0, request: "r3" });
  }
  if (r && method === "POST" && r[2] === "/cancel.json") return reply(200, { status: 1, request: "r4" });
  if (method === "POST" && path === "/1/users/validate.json") {
    return KNOWN.has(String(body?.user)) ? reply(200, { status: 1, devices: ["iphone"], licenses: ["iOS"], request: "r5" }) : reply(400, { user: "invalid", errors: ["user key is invalid"], status: 0, request: "r6" });
  }
  return reply(404, { status: 0, errors: ["not found"], request: "r7" });
}

beforeAll(() => {
  server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      if (!url.pathname.startsWith(PREFIX)) return reply(404, { error: "no such connection" });
      const path = url.pathname.slice(PREFIX.length);
      const text = await req.text();
      const body = text ? (JSON.parse(text) as Record<string, unknown>) : null;
      seen.push({ method: req.method, path, auth: req.headers.get("authorization"), type: req.headers.get("content-type"), body });
      const planned = answers.get(path)?.shift();
      if (planned?.delayMs) await Bun.sleep(planned.delayMs);
      return planned ? reply(planned.status, planned.body ?? { status: 0, errors: [`HTTP ${planned.status}`], request: "r8" }) : pushoverAnswer(req.method, path, body);
    },
  });
  baseBefore = process.env.GATEWAY_PUSHOVER_BASE;
  process.env.GATEWAY_PUSHOVER_BASE = `http://127.0.0.1:${server.port}${PREFIX}`;
});
afterAll(() => {
  server.stop(true);
  if (baseBefore === undefined) delete process.env.GATEWAY_PUSHOVER_BASE;
  else process.env.GATEWAY_PUSHOVER_BASE = baseBefore;
});
beforeEach(() => {
  seen.length = 0;
  answers.clear();
  ackedReceipts.clear();
});

/** A door on bg-door: the Pushover pager over the default gateway transport, a fake clock, one incident per mode. */
function door(family: FamilyConfig = REAL, transport = gatewayPushover()) {
  let t = Date.parse("2026-11-29T08:07:16Z");
  let n = 0;
  const events: PagerEvent[] = [];
  const modes = new Map<string, IncidentMode>([
    ["1207", "real"],
    ["1208", "drill"],
  ]);
  const page = (incidentId: string, role: RoleId, templateId: TemplateId, slots: PageSlots): OutgoingPage => {
    const mode = modes.get(incidentId)!;
    const page_id = `p-${incidentId}-${String(++n).padStart(3, "0")}`;
    const urls = { ack_url: `${DOOR}/a/${SIGNED}${n}`, incident_url: `${DOOR}/drill#t=${SIGNED}`, yes_url: `${DOOR}/q/y`, no_url: `${DOOR}/q/n` };
    const ctx = { mode, tz: family.tz, subject_label: family.subject.label, incident_id: incidentId, roles: new Map(family.roster.map((m) => [m.role, m.display_name])), places: new Map(family.places.map((p) => [p.id, p.name])), urls };
    const drill = MODE_RULES[mode].drill;
    return { page_id, incident_id: incidentId, role, template_id: templateId, text: renderPage(templateId, slots, ctx), priority: pagePriority(templateId, drill), drill, url: PAGE_TEMPLATES[templateId].ack ? urls.ack_url : null };
  };
  const open = (incidentId: string, role: RoleId = "child_b") => page(incidentId, role, "incident_open", { rank: 1, place: "hosp_02", local_time: "02:07" });
  const pager = createPager("pushover", {
    emit: () => undefined,
    family: () => family,
    now: () => new Date(t),
    modeOf: (id) => modes.get(id) ?? null,
    escalationPage: (incidentId, to, slots) => page(incidentId, to, "escalation", slots),
    onEvent: (e) => void events.push(e),
    pushover: transport,
  });
  const run = async (seconds: number) => {
    for (let i = 0; i < seconds; i++) {
      t += 1000;
      await pager.tick();
    }
  };
  return { pager, events, page, open, run };
}
const messagesTo = (user: string) => seen.filter((s) => s.path === "/1/messages.json" && s.body?.user === user);

describe("pushover through a fake connector gateway", () => {
  test("a message is one JSON POST to <gateway>/1/messages.json, with no Authorization header and no app token", async () => {
    const r = await createPushover(gatewayPushover()).send({ user: BEN_KEY, title: "Break Glass", message: "hello", priority: 0 });
    expect(r).toEqual({ request: "req1", receipt: null });
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/1/messages.json", auth: null });
    expect(seen[0]!.type).toContain("application/json");
    expect(Object.keys(seen[0]!.body!).sort()).toEqual(["message", "priority", "title", "user"]);
  });

  test("a real emergency page: priority 2 with retry 60 and expire 1800, its ack link as the URL, a receipt polled every 10 s", async () => {
    const d = door();
    const ben = d.open("1207");
    expect(await d.pager.send(ben)).toMatchObject({ backend: "pushover", receipt: "rc1" });
    expect(seen[0]!.body).toEqual({ user: BEN_KEY, title: "Break Glass", message: ben.text, priority: 2, retry: 60, expire: 1800, url: ben.url, url_title: "Acknowledge" });
    await d.run(9);
    expect(seen.map((s) => s.path)).toEqual(["/1/messages.json"]);
    await d.run(1);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /1/messages.json", "GET /1/receipts/rc1.json"]);
    // Pushover re-rings it itself, so the door sends no second message; Ben acks in the Pushover app.
    await d.run(60);
    expect(messagesTo(BEN_KEY)).toHaveLength(1);
    ackedReceipts.add("rc1");
    await d.run(10);
    expect(d.events.filter((e) => e.kind === "acked").map((e) => e.kind === "acked" && [e.view.page_id, e.view.acked_at])).toEqual([[ben.page_id, "2026-11-29T08:07:30Z"]]);
    const polls = seen.filter((s) => s.method === "GET").length;
    await d.run(60);
    expect(seen.filter((s) => s.method === "GET").length).toBe(polls);
  });

  test("an ack through our own link cancels the receipt at POST /1/receipts/<r>/cancel.json", async () => {
    const d = door();
    const ben = d.open("1207");
    await d.pager.send(ben);
    await d.pager.ack(ben.page_id);
    expect(seen.map((s) => `${s.method} ${s.path}`)).toEqual(["POST /1/messages.json", "POST /1/receipts/rc1/cancel.json"]);
    expect(seen[1]!.body).toEqual({});
  });

  test("a drill page goes out at priority 0, with no retry or expire, and the door re-rings it 60 s later", async () => {
    const d = door();
    const ben = d.open("1208");
    expect(await d.pager.send(ben)).toMatchObject({ backend: "pushover", receipt: null });
    expect(seen[0]!.body).toMatchObject({ priority: 0 });
    expect(seen[0]!.body).not.toHaveProperty("retry");
    expect(seen[0]!.body).not.toHaveProperty("expire");
    await d.run(60);
    expect(messagesTo(BEN_KEY).map((s) => s.body)).toEqual([seen[0]!.body, seen[0]!.body]);
  });

  test("a 502 is tried once (retries: 0); only the 60 s re-ring sends it again", async () => {
    const d = door();
    answers.set("/1/messages.json", [{ status: 502 }]);
    const err = await d.pager.send(d.open("1208")).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(PageDeliveryError);
    expect((err as PageDeliveryError).status).toBe(502);
    expect(seen).toHaveLength(1);
    await d.run(59);
    expect(seen).toHaveLength(1);
    await d.run(1);
    expect(seen).toHaveLength(2);
    expect(d.events.filter((e) => e.kind === "sent").map((e) => e.kind === "sent" && e.attempt)).toEqual([2]);
  });

  test("a 429 (Pushover's rate limit) is a 4xx: tried once, never re-rung and never sent again unchanged", async () => {
    const d = door();
    answers.set("/1/messages.json", [{ status: 429 }]);
    const ben = d.open("1208");
    await expect(d.pager.send(ben)).rejects.toBeInstanceOf(PageDeliveryError);
    await d.run(600);
    expect(messagesTo(BEN_KEY)).toHaveLength(1);
    expect(d.events.find((e) => e.kind === "send_failed")).toMatchObject({ status: 429 });
  });

  test("an unknown user key (400) is sent once; validate says so, and asks the gateway only once", async () => {
    const d = door(familyWith({ child_b: UNKNOWN_KEY, child_a: ADA_KEY }));
    await expect(d.pager.send(d.open("1207"))).rejects.toThrow("user identifier is invalid");
    await d.run(600);
    expect(messagesTo(UNKNOWN_KEY)).toHaveLength(1);
    // Ben never got it, so escalation still reaches Ada (who has a valid key) at 3 min.
    expect(messagesTo(ADA_KEY).map((s) => s.body?.priority)).toEqual([2]);
    const client = createPushover(gatewayPushover());
    expect(await client.validate(BEN_KEY)).toEqual({ valid: true, devices: ["iphone"] });
    expect(await client.validate(UNKNOWN_KEY)).toEqual({ valid: false, devices: [] });
    expect(await client.validate(UNKNOWN_KEY)).toEqual({ valid: false, devices: [] });
    expect(seen.filter((s) => s.path === "/1/users/validate.json").map((s) => s.body)).toEqual([{ user: BEN_KEY }, { user: UNKNOWN_KEY }]);
    await expect(client.send({ user: UNKNOWN_KEY, title: "Break Glass", message: "x", priority: 0 })).rejects.toThrow("user identifier is invalid");
    const again = await client.send({ user: UNKNOWN_KEY, title: "Break Glass", message: "x", priority: 0 }).catch((e: unknown) => e);
    expect(again).toBeInstanceOf(PushoverRejectedError);
  });

  test("validateUsers asks about each key once; an unknown key is an error event and its pages reach the UI only", async () => {
    const family = familyWith({ child_b: BEN_KEY, child_a: UNKNOWN_KEY });
    const d = door(family);
    expect(await d.pager.validateUsers(family)).toEqual([
      { role: "child_b", valid: true, devices: ["iphone"] },
      { role: "child_a", valid: false, devices: [] },
    ]);
    expect(seen.map((s) => [s.path, s.body])).toEqual([
      ["/1/users/validate.json", { user: BEN_KEY }],
      ["/1/users/validate.json", { user: UNKNOWN_KEY }],
    ]);
    const errors = d.events.filter((e) => e.kind === "error");
    expect(errors).toEqual([{ kind: "error", incident_id: "fam-test1", message: "Pushover does not know the user key of child_a: its pages reach the UI only until the key is fixed" }]);
    // Asked again (a door restart in the same process): the unknown key is not sent to Pushover a second time.
    expect((await d.pager.validateUsers(family)).map((c) => c.valid)).toEqual([true, false]);
    expect(seen.filter((s) => s.body?.user === UNKNOWN_KEY)).toHaveLength(1);
    // Ada's real page: no Pushover message with the unknown key, the UI copy instead, and the door re-rings it.
    const ada = d.open("1207", "child_a");
    expect(await d.pager.send(ada)).toMatchObject({ backend: "webphones", receipt: null });
    await d.run(60);
    expect(messagesTo(UNKNOWN_KEY)).toEqual([]);
    expect(d.events.filter((e) => e.kind === "sent" && e.view.page_id === ada.page_id).map((e) => e.kind === "sent" && [e.attempt, e.view.backend])).toEqual([
      [1, "webphones"],
      [2, "webphones"],
    ]);
  });

  test("validateUsers: a 400 about the app token says nothing about the keys: both stay in use, each is reported as not checked", async () => {
    const d = door();
    const tokenRefused = { status: 400, body: { token: "invalid", errors: ["application token is invalid"], status: 0, request: "r9" } };
    answers.set("/1/users/validate.json", [tokenRefused, tokenRefused]);
    expect(await d.pager.validateUsers(REAL)).toEqual([
      { role: "child_b", valid: null, devices: [] },
      { role: "child_a", valid: null, devices: [] },
    ]);
    const errors = d.events.flatMap((e) => (e.kind === "error" ? [e.message] : []));
    expect(errors.map((m) => m.split(":")[0])).toEqual(["could not check the Pushover user key of child_b, so its pages still go to Pushover", "could not check the Pushover user key of child_a, so its pages still go to Pushover"]);
    expect(errors[0]).toContain("HTTP 400: application token is invalid");
    // Asked again in the same process: the same answer, and the refused requests are not sent again unchanged.
    expect((await d.pager.validateUsers(REAL)).map((c) => c.valid)).toEqual([null, null]);
    expect(seen.filter((s) => s.path === "/1/users/validate.json")).toHaveLength(2);
    // Ben's real emergency page goes to Pushover, not only to the UI.
    const ben = d.open("1207");
    const receipt = await d.pager.send(ben);
    expect([receipt.backend, typeof receipt.receipt]).toEqual(["pushover", "string"]);
    expect(messagesTo(BEN_KEY).map((s) => s.body?.priority)).toEqual([2]);
    expect(d.events.filter((e) => e.kind === "sent").map((e) => e.kind === "sent" && e.view.backend)).toEqual(["pushover"]);
  });

  test("validateUsers: a real key whose account has no active device yet is not muted; its real emergency page goes to Pushover", async () => {
    const d = door();
    // pushover.net/api: a user validates only "if there is at least one active device on the account".
    answers.set("/1/users/validate.json", [{ status: 400, body: { user: "invalid", errors: ["user has no active devices"], status: 0, request: "r10" } }]);
    expect(await d.pager.validateUsers(REAL)).toEqual([
      { role: "child_b", valid: null, devices: [] },
      { role: "child_a", valid: true, devices: ["iphone"] },
    ]);
    const errors = d.events.flatMap((e) => (e.kind === "error" ? [e.message] : []));
    expect(errors).toEqual(["could not check the Pushover user key of child_b, so its pages still go to Pushover: HTTP 400: user has no active devices"]);
    // Ben adds a device after the check: his real emergency page reaches Pushover.
    const ben = d.open("1207");
    expect(await d.pager.send(ben)).toMatchObject({ backend: "pushover" });
    expect(messagesTo(BEN_KEY).map((s) => s.body?.priority)).toEqual([2]);
  });

  test("validateUsers: no answer is reported and the key stays in use; the webphones pager asks nothing", async () => {
    const family = familyWith({ child_b: BEN_KEY });
    const d = door(family);
    answers.set("/1/users/validate.json", [{ status: 502 }]);
    expect(await d.pager.validateUsers(family)).toEqual([{ role: "child_b", valid: null, devices: [] }]);
    expect(d.events.map((e) => e.kind === "error" && e.message.startsWith("could not check the Pushover user key of child_b"))).toEqual([true]);
    expect(await d.pager.send(d.open("1207"))).toMatchObject({ backend: "pushover", receipt: "rc2" });
    const webphones = createPager("webphones", { emit: () => undefined, family: () => family, modeOf: () => "real", escalationPage: () => d.open("1207") });
    expect(await webphones.validateUsers(family)).toEqual([]);
    expect(seen.filter((s) => s.path === "/1/users/validate.json")).toHaveLength(1);
  });

  test("a gateway that does not answer in time counts as no answer (status 0) and is not retried", async () => {
    answers.set("/1/messages.json", [{ status: 200, body: { status: 1, request: "late" }, delayMs: 400 }]);
    const client = createPushover(gatewayPushover({ timeoutMs: 50 }));
    const err = await client.send({ user: BEN_KEY, title: "Break Glass", message: "x", priority: 0 }).catch((e: unknown) => e);
    expect((err as { status?: number }).status).toBe(0);
    await Bun.sleep(450);
    expect(seen).toHaveLength(1);
    // Not a 4xx, so the same message may go again (the pager's re-ring).
    expect(await client.send({ user: BEN_KEY, title: "Break Glass", message: "x", priority: 0 })).toMatchObject({ receipt: null });
  });

  test("the ledger keeps each call's path and status, never the message, its signed link or the user key", async () => {
    const d = door();
    const ben = d.open("1207");
    await d.pager.send(ben);
    await d.pager.ack(ben.page_id);
    const rows = ledger().recent(50, "call").filter((r) => JSON.stringify(r).includes("/1/"));
    expect(rows.length).toBeGreaterThanOrEqual(2);
    const all = JSON.stringify(rows);
    for (const secret of [SIGNED, BEN_KEY, ben.text]) expect(all).not.toContain(secret);
  });
});
