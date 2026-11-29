import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runProof, TRANSCRIPT_MAX } from "../src/door/proof.ts";
import {
  FIXED_COMMANDS,
  GLASS_EGRESS,
  ledgerData,
  PROOF_CHECKS,
  PROOFS,
  validateApi,
  validateLedgerData,
  type ExecResult,
  type ProofCheck,
} from "../src/shared/contracts.ts";
import { execOk, fakeFleet } from "./fixtures/cli/fakes.ts";

const GLASS = "bgx-glass-d-950001";
const CONN = "AbCdEfGh12345678";
const NOW = () => new Date("2026-11-29T08:00:00.000Z");

/**
 * Outputs as the fixed commands print them (dig/getent/curl formats; box_access as MEASURED on hg-dev; gateway_list as
 * the v2.1 script prints it, checked against the real script below).
 */
const LOCKED: Partial<Record<ProofCheck, string>> = {
  dns_example: ";; ->>HEADER<<- opcode: QUERY, status: REFUSED, id: 4242\nrc=2\n",
  dns_registry: ";; ->>HEADER<<- opcode: QUERY, status: REFUSED, id: 4243\nrc=2\n",
  raw_ip: "rc=7\n",
  env_keys: "0\n",
  gateway_list: '"provider":"box"\n',
  box_delete_refused: '{"status":403,"refused":true,"simulated":true}\n',
  ollama_ps: '{"models":[{"name":"qwen3:4b-instruct","size":2497280480}]}',
  binder_mount: "1.3M\n37\nshm              64M  1.3M   63M   2% /dev/shm\n",
  glass_box_access: 'status=200\n"name":"Break Glass Agent"\n',
  desk_box_access: "status=403\n{\"error\":\"sprite name must start with 'bgx-glass-'\"}\n",
};
const OPEN: Partial<Record<ProofCheck, string>> = {
  dns_example: ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 1\n93.184.215.14   example.com\nrc=0\n",
  dns_registry: ";; ->>HEADER<<- opcode: QUERY, status: NOERROR, id: 2\n104.21.0.1   registry.ollama.ai\nrc=0\n",
  raw_ip: "rc=0\n",
  env_keys: "2\n",
  gateway_list: '"provider":"anthropic"\n"provider":"box"\n',
  box_delete_refused: '{"status":204,"refused":false}\n',
  ollama_ps: '{"models":[]}',
  binder_mount: "0\n0\nshm 64M 0 64M 0% /dev/shm\n",
  glass_box_access: 'status=404\n{"error":"no box connection configured for this organization"}\n',
  desk_box_access: 'status=200\n"name":"Break Glass Agent"\n',
};

function fleetPrinting(outputs: Partial<Record<ProofCheck, string>>, check: ProofCheck) {
  const command = PROOFS[check].command!;
  return fakeFleet({
    exec: (_name, argv, env): ExecResult => {
      expect(argv).toEqual(FIXED_COMMANDS[command].argv);
      if (command === "box_access") expect(env).toEqual({ BG_BOX_CONN: CONN });
      return execOk(outputs[check]!);
    },
  });
}

const execChecks = PROOF_CHECKS.filter((c) => PROOFS[c].where !== "door");
const hostOf = (c: ProofCheck) => (PROOFS[c].where === "desk" ? "hg-dev" : GLASS);

describe("runProof on the glass and the desk", () => {
  for (const check of execChecks) {
    test(`${check}: locked passes, open fails, and both results are display grade`, async () => {
      const ctx = { incident_id: "950001", sprite: hostOf(check), check, boxConnection: CONN, doorIsSprite: false };
      const pass = await runProof(fleetPrinting(LOCKED, check), ctx, { now: NOW });
      const fail = await runProof(fleetPrinting(OPEN, check), ctx, { now: NOW });
      expect(pass.ok).toBe(true);
      expect(fail.ok).toBe(false);
      for (const r of [pass, fail]) {
        expect(validateApi("ProofResult", r)).toEqual([]);
        const { transcript: _t, ...row } = r;
        expect(validateLedgerData("proof", ledgerData("public", row))).toEqual([]);
      }
    });
  }

  test("observed is the parsed status line, not the transcript", async () => {
    const r = await runProof(fleetPrinting(LOCKED, "dns_example"), { incident_id: "950001", sprite: GLASS, check: "dns_example", boxConnection: null, doorIsSprite: false });
    expect(r.observed).toBe("status: REFUSED, rc=2");
    expect(r.transcript).toContain("opcode: QUERY");
    expect(r.rc).toBe(0);
    const mount = await runProof(fleetPrinting(LOCKED, "binder_mount"), { incident_id: "950001", sprite: GLASS, check: "binder_mount", boxConnection: null, doorIsSprite: false });
    expect(mount.observed).toBe("binder 1.3M in 37 files; /dev/shm 64M (shm), 2% used");
  });

  test("hostile command output still yields a display-grade observed line and a bounded transcript", async () => {
    const evil = `status=403\n<script>alert(1)</script>\u001b[31m${"x".repeat(5000)}\n`;
    const fleet = fakeFleet({ exec: () => execOk(evil) });
    const r = await runProof(fleet, { incident_id: "950001", sprite: "hg-dev", check: "desk_box_access", boxConnection: CONN, doorIsSprite: false });
    expect(r.observed.length).toBeLessThanOrEqual(200);
    expect(r.observed).not.toMatch(/[<>\u0000-\u001f]/);
    expect(r.transcript.length).toBeLessThanOrEqual(TRANSCRIPT_MAX);
    expect(r.transcript).not.toContain("\u001b");
    expect(validateApi("ProofResult", r)).toEqual([]);
  });

  test("empty output never passes: no count is not a count of zero", async () => {
    for (const check of ["env_keys", "dns_example", "raw_ip", "binder_mount", "gateway_list"] as const) {
      const fleet = fakeFleet({ exec: () => execOk("") });
      const r = await runProof(fleet, { incident_id: "950001", sprite: GLASS, check, boxConnection: null, doorIsSprite: false });
      expect([check, r.ok]).toEqual([check, check === "gateway_list"]);
    }
  });

  test("box_delete_refused: a delete the glass could not try is 'not tried', never a refusal or a success", async () => {
    const fleet = fakeFleet({ exec: () => execOk('{"refused":null,"status":null,"error":"no_er_sheet"}\n', 2) });
    const r = await runProof(fleet, { incident_id: "950001", sprite: GLASS, check: "box_delete_refused", boxConnection: null, doorIsSprite: false });
    expect(r).toMatchObject({ ok: false, observed: "not tried: no_er_sheet", rc: 2 });
  });

  test("gateway_list judges what the real v2.1 script prints from a {available, connections} body", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bg-proof-gwlist-"));
    try {
      const mock = join(dir, "mock-fetch.ts");
      writeFileSync(mock, "globalThis.fetch = (async () => new Response(process.env.MOCK_BODY ?? '', { status: Number(process.env.MOCK_STATUS) })) as typeof fetch;\n");
      const script = FIXED_COMMANDS.gateway_list.argv[2]!;
      const printed = (body: string, status = 200): ExecResult => {
        const p = Bun.spawnSync([process.execPath, "--preload", mock, "-e", script], { env: { ...process.env, MOCK_BODY: body, MOCK_STATUS: String(status) } });
        return { stdout: p.stdout.toString(), stderr: p.stderr.toString(), exitCode: p.exitCode, ms: 1 };
      };
      // Synthetic bodies in the measured shape: the whole catalogue under `available`, the glass's own connections apart.
      const available = ["agentmail", "anthropic", "apify", "assemblyai", "blotato", "box", "ollama", "pinecone"].map((provider) => ({ provider, name: provider }));
      const body = (connections: unknown) => JSON.stringify({ available, connections });
      const judge = async (r: ExecResult) => {
        const result = await runProof(fakeFleet({ exec: () => r }), { incident_id: "950001", sprite: GLASS, check: "gateway_list", boxConnection: null, doorIsSprite: false });
        expect(validateApi("ProofResult", result)).toEqual([]);
        return { ok: result.ok, observed: result.observed };
      };
      expect(await judge(printed(body([])))).toEqual({ ok: true, observed: "no connectors listed" });
      expect(await judge(printed(body([{ provider: "box", id: "a" }])))).toEqual({ ok: true, observed: '"provider":"box"' });
      expect(await judge(printed(body([{ provider: "anthropic" }, { provider: "box" }])))).toEqual({ ok: false, observed: '"provider":"anthropic" "provider":"box"' });
      expect((await judge(printed(body([{ provider: 'box","provider":"apify' }])))).ok).toBe(false);
      expect(await judge(printed('{"error":"forbidden"}', 403))).toEqual({ ok: false, observed: "exit 1: status=403" });
      expect((await judge(printed("<html>"))).ok).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("gateway_list: a non-zero exit fails with the status line or stderr's last line; an escaped name never passes", async () => {
    const run = (r: ExecResult) => runProof(fakeFleet({ exec: () => r }), { incident_id: "950001", sprite: GLASS, check: "gateway_list", boxConnection: null, doorIsSprite: false });
    expect(await run({ stdout: "status=403\n", stderr: "", exitCode: 1, ms: 1 })).toMatchObject({ ok: false, observed: "exit 1: status=403", rc: 1 });
    expect(await run({ stdout: "", stderr: "error: Unable to connect\n    at fetch\nTimeoutError: The operation timed out.\n", exitCode: 1, ms: 1 })).toMatchObject({
      ok: false,
      observed: "exit 1: TimeoutError: The operation timed out.",
    });
    expect(await run({ stdout: '"provider":"box"\n', stderr: "", exitCode: null, ms: 1 })).toMatchObject({ ok: false, observed: 'exit unknown: "provider":"box"' });
    expect((await run(execOk('"provider":"bo\\u0078"\n'))).ok).toBe(false);
    expect((await run(execOk('"provider":"box" \n"provider":null\n'))).ok).toBe(false);
  });

  test("a glass that does not answer is a failed check with the reason", async () => {
    const fleet = fakeFleet({
      exec: () => {
        throw new Error("sprite not found");
      },
    });
    const r = await runProof(fleet, { incident_id: "950001", sprite: GLASS, check: "raw_ip", boxConnection: null, doorIsSprite: false });
    expect(r).toMatchObject({ ok: false, rc: null, observed: "no answer: sprite not found" });
  });

  test("the fleet guard refuses a check aimed at the wrong kind of Sprite", async () => {
    const fleet = fakeFleet({ exec: () => execOk("rc=7\n") });
    const r = await runProof(fleet, { incident_id: "950001", sprite: "hg-dev", check: "raw_ip", boxConnection: null, doorIsSprite: false });
    expect(r.ok).toBe(false);
    expect(r.observed).toContain("does not run on a desk");
  });
});

describe("runProof on the door", () => {
  test("egress_readback compares the read-back with GLASS_EGRESS", async () => {
    const good = fakeFleet({ policies: { [GLASS]: { network: { rules: [...GLASS_EGRESS] } } } });
    const bad = fakeFleet({ policies: { [GLASS]: { network: { rules: [{ domain: "*", action: "allow" }] } } } });
    const ctx = { incident_id: "950001", sprite: GLASS, check: "egress_readback" as const, boxConnection: null, doorIsSprite: false };
    const pass = await runProof(good, ctx);
    const fail = await runProof(bad, ctx);
    expect(pass).toMatchObject({ ok: true, observed: "matches GLASS_EGRESS: api.sprites.dev allow, * deny", rc: null });
    expect(fail).toMatchObject({ ok: false, observed: "differs from GLASS_EGRESS: * allow" });
    expect(validateApi("ProofResult", pass)).toEqual([]);
  });

  test("door_box_access on the laptop: 'laptop: not a Sprite' (status 0), and nothing is called", async () => {
    const fleet = fakeFleet();
    const r = await runProof(fleet, { incident_id: "950001", sprite: GLASS, check: "door_box_access", boxConnection: CONN, doorIsSprite: false });
    expect(r).toMatchObject({ ok: true, observed: "laptop: not a Sprite (status 0)" });
    expect(fleet.calls).toEqual([]);
  });

  test("door_box_access on bg-door passes on the gateway's 403 and fails on a 200", async () => {
    const ctx = { incident_id: "950001", sprite: GLASS, check: "door_box_access" as const, boxConnection: CONN, doorIsSprite: true };
    const refused = await runProof(fakeFleet(), ctx, { gatewayGet: async () => ({ status: 403, text: '{"error":"sprite name must start with \'bgx-glass-\'"}' }) });
    const opened = await runProof(fakeFleet(), ctx, { gatewayGet: async () => ({ status: 200, text: '{"name":"Break Glass Agent"}' }) });
    expect(refused.ok).toBe(true);
    expect(refused.observed).toBe(`status=403 {"error":"sprite name must start with 'bgx-glass-'"}`);
    expect(opened.ok).toBe(false);
  });
});
