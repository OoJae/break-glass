import { describe, expect, test } from "bun:test";
import { accessLines, accessRows, CLEAR, findGlass } from "../src/cli/access.ts";
import { main } from "../src/cli/main.ts";
import { reap, reapPlan } from "../src/cli/reap.ts";
import { roleOf, serviceLines, spriteLines } from "../src/cli/status.ts";
import { FIXED_COMMANDS, hardenedService, validateApi } from "../src/shared/contracts.ts";
import { execOk, fakeFleet, memIo, sprite } from "./fixtures/cli/fakes.ts";

const NOW = new Date("2026-11-29T12:00:00.000Z");
const ago = (s: number) => new Date(NOW.getTime() - s * 1000).toISOString();
const NO_CONNECTION = '{"error":"no box connection configured for this organization"}';

describe("reapPlan", () => {
  const plan = reapPlan(
    [
      sprite("hg-dev", ago(90_000)),
      sprite("bg-door", ago(90_000)),
      sprite("bgx-desk", ago(90_000)),
      sprite("bgx-glass-d-800123", ago(3_601)),
      sprite("bgx-glass-d-800124", ago(3_500)),
      sprite("bgx-glass-r-1207", ago(8 * 3600 + 1)),
      sprite("bgx-glass-r-1208", ago(3 * 3600)),
      sprite("bgx-glass-d-950001", ago(99_999)),
      sprite("bgx-glass-oops", ago(1_801)),
      sprite("bgx-glass-young", ago(60)),
      sprite("bgx-glass-d-800125", ""),
    ],
    NOW,
  );
  const decision = (name: string) => plan.find((d) => d.sprite === name);

  test("only bgx-glass-* names are considered", () => {
    expect(plan.map((d) => d.sprite)).not.toContain("hg-dev");
    expect(plan.map((d) => d.sprite)).not.toContain("bg-door");
    expect(plan.map((d) => d.sprite)).not.toContain("bgx-desk");
  });

  test("a glass goes only past its mode's cap: 1 h for -d-, 8 h for -r-", () => {
    expect(decision("bgx-glass-d-800123")?.delete).toBe(true);
    expect(decision("bgx-glass-d-800124")?.delete).toBe(false);
    expect(decision("bgx-glass-r-1207")?.delete).toBe(true);
    expect(decision("bgx-glass-r-1208")?.delete).toBe(false);
  });

  test("strays go after 30 minutes; test glasses and unknown ages are never touched", () => {
    expect(decision("bgx-glass-oops")?.delete).toBe(true);
    expect(decision("bgx-glass-young")?.delete).toBe(false);
    expect(decision("bgx-glass-d-950001")).toMatchObject({ delete: false, reason: "test glass: its builder deletes it" });
    expect(decision("bgx-glass-d-800125")).toMatchObject({ delete: false, reason: "age unknown: never deleted" });
  });

  test("reap is a dry run unless forced, and reports each 404", async () => {
    const fleet = fakeFleet({ sprites: [sprite("bgx-glass-d-800123", ago(4_000)), sprite("bgx-glass-d-800124", ago(10))] });
    const dry: string[] = [];
    expect(await reap(fleet, NOW, false, (l) => dry.push(l))).toBe(0);
    expect(fleet.calls.some((c) => c.op === "destroy")).toBe(false);
    expect(dry.at(-1)).toBe("dry run: pass --force to delete");
    const real: string[] = [];
    expect(await reap(fleet, NOW, true, (l) => real.push(l))).toBe(0);
    expect(fleet.calls.filter((c) => c.op === "destroy").map((c) => c.name)).toEqual(["bgx-glass-d-800123"]);
    expect(real.join("\n")).toContain("GET 404 confirmed");
  });
});

describe("status: services", () => {
  test("the door and desk services, read through serviceStatus; a Sprite that does not exist is skipped", async () => {
    const fleet = fakeFleet({ sprites: [sprite("bg-door"), sprite("hg-dev")], serviceStatus: true });
    await fleet.putService("bg-door", "door", hardenedService("bash", ["-c", "true"]));
    const lines = await serviceLines(fleet, new Set(["bg-door", "hg-dev"]));
    expect(lines).toEqual(["service door on bg-door: running pid 101, hardened", "service bg-desk on hg-dev: not defined"]);
    expect(await serviceLines(fakeFleet(), new Set(["bg-door"]))).toEqual([]);
  });
});

describe("status", () => {
  test("names each Sprite's role", () => {
    expect(roleOf("bg-door")).toBe("door (Setup A)");
    expect(roleOf("hg-dev")).toBe("dev host, desk (Setup B)");
    expect(roleOf("bgx-glass-r-1207-2")).toBe("glass real/drill 1207");
    expect(roleOf("bgx-glass-d-950001")).toBe("test glass 950001");
    expect(roleOf("bgx-glass-Bad")).toBe("stray (not a glass name)");
    expect(spriteLines([sprite("hg-dev", ago(600))], NOW)[0]).toContain("10 min old");
  });
});

describe("access --dev", () => {
  const desk404 = (name: string, argv: readonly string[], env: Readonly<Record<string, string>>) => {
    expect(argv).toEqual(FIXED_COMMANDS.box_access.argv);
    expect(env.BG_BOX_CONN).toBeDefined();
    return execOk(name === "hg-dev" ? `status=404\n${NO_CONNECTION}\n` : 'status=200\n"name":"Break Glass Agent"\n');
  };

  test("today: the laptop door is not a Sprite and the desk gets the gateway's 404", async () => {
    const io = memIo({}, { fleet: fakeFleet({ sprites: [sprite("hg-dev")], exec: desk404 }), now: NOW });
    expect(await main(["access", "--dev"], io)).toBe(0);
    const out = io.lines.join("\n");
    expect(out).toContain("door   laptop                status=0    laptop: not a Sprite");
    expect(out).toContain(`desk   hg-dev                status=404  ${NO_CONNECTION}`);
  });

  test("with an incident, the latest birth attempt of its glass is probed too", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev"), sprite("bgx-glass-d-800123"), sprite("bgx-glass-d-800123-2"), sprite("bgx-glass-d-800999")], exec: desk404 });
    expect(await findGlass(fleet, "800123")).toBe("bgx-glass-d-800123-2");
    const rows = await accessRows(fleet, { mode: "dev", incident: "800123", phase: null, boxConnections: "binder=AbCdEfGh12345678,demo=ZyXwVuTs87654321", now: () => NOW });
    expect(rows.map((r) => [r.caller, r.sprite, r.status, r.phase])).toEqual([
      ["door", null, 0, "during"],
      ["desk", "hg-dev", 404, "during"],
      ["glass", "bgx-glass-d-800123-2", 200, "during"],
    ]);
    const glassExec = fleet.calls.find((c) => c.op === "exec" && c.name === "bgx-glass-d-800123-2");
    expect(glassExec?.ctx.env).toEqual({ BG_BOX_CONN: "ZyXwVuTs87654321" });
    for (const r of rows) expect(validateApi("AccessRow", r)).toEqual([]);
  });

  test("an incident whose glass is gone says so", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")], exec: desk404 });
    const rows = await accessRows(fleet, { mode: "dev", incident: "800123", phase: "after", boxConnections: undefined, now: () => NOW });
    expect(accessLines(rows, "800123").at(-1)).toBe("glass  no bgx-glass-?-800123 Sprite (not born yet, or deleted)");
  });

  test("Setup A: the door row is box_access run on bg-door itself; bgx-desk before the card says it needs the card", async () => {
    const refused = `{"error":"sprite name must start with 'bgx-glass-'"}`;
    const fleet = fakeFleet({
      sprites: [sprite("bg-door"), sprite("hg-dev"), sprite("bgx-glass-d-1300")],
      exec: (name, argv, env) => {
        expect(argv).toEqual(FIXED_COMMANDS.box_access.argv);
        expect(env).toEqual({ BG_BOX_CONN: "AbCdEfGh12345678" });
        return execOk(name === "bg-door" ? `status=403\n${refused}\n` : 'status=200\n"name":"Break Glass Agent"\n');
      },
    });
    const rows = await accessRows(fleet, { mode: "prod", incident: "1300", phase: null, boxConnections: "binder=AbCdEfGh12345678,demo=AbCdEfGh12345678", now: () => NOW });
    expect(rows.map((r) => [r.caller, r.sprite, r.status, r.body])).toEqual([
      ["door", "bg-door", 403, refused],
      ["desk", "bgx-desk", 0, "no bgx-desk Sprite yet (it needs the card)"],
      ["glass", "bgx-glass-d-1300", 200, "Break Glass Agent"],
    ]);
    expect(fleet.calls.some((c) => c.op === "exec" && c.name === "hg-dev")).toBe(false);
    for (const r of rows) expect(validateApi("AccessRow", r)).toEqual([]);
  });

  test("--every redraws the frame in place, like watch", async () => {
    let frames = 0;
    const io = memIo({}, {
      fleet: fakeFleet({ sprites: [sprite("hg-dev")], exec: desk404 }),
      now: NOW,
      sleep: async () => {
        if (++frames === 2) throw new Error("stop");
      },
    });
    expect(await main(["access", "--dev", "--every", "1"], io)).toBe(1);
    expect(io.lines.length).toBe(2);
    expect(io.lines.every((l) => l.startsWith(CLEAR))).toBe(true);
  });

  test("--every --incident follows the glass: before it is born, during its life, after it is gone (I-1)", async () => {
    const fleet = fakeFleet({ sprites: [sprite("hg-dev")], exec: desk404 });
    const lives = [false, true, true, false, false];
    let frame = 0;
    const io = memIo({}, {
      fleet,
      now: NOW,
      sleep: async () => {
        if (++frame === lives.length) throw new Error("stop");
        if (lives[frame]) fleet.sprites.set("bgx-glass-d-800679", sprite("bgx-glass-d-800679"));
        else fleet.sprites.delete("bgx-glass-d-800679");
      },
    });
    expect(await main(["access", "--dev", "--incident", "800679", "--every", "1"], io)).toBe(1);
    expect(io.lines.map((l) => /phase (\w+)/.exec(l)![1])).toEqual(["before", "during", "during", "after", "after"]);
    expect(io.lines.at(-1)).toContain("glass  no bgx-glass-?-800679 Sprite (not born yet, or deleted)");
  });

  test("bad flags are usage errors", async () => {
    expect(await main(["access"], memIo())).toBe(2);
    expect(await main(["access", "--dev", "--incident", "12"], memIo())).toBe(2);
    expect(await main(["access", "--dev", "--phase", "later"], memIo())).toBe(2);
  });
});
