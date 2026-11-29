/** `./break-glass status`: the Sprites the org has, what each one is, the services this CLI deploys, the slot lock, the dev door home and its /health. */
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DESK_SPRITE, DEV_DESK_SERVICE, DEV_DESK_SPRITE, DOOR_SPRITE, GLASS_ANY_PREFIX, parseGlassName, TEST_INCIDENT_RE, type Fleet, type SpriteInfo } from "../shared/contracts.ts";
import { devHomePaths } from "./devhome.ts";
import { doorHome, type CliIo, type Command } from "./io.ts";
import { ageS } from "./reap.ts";

/** BUILD_SPEC §2.4: the slot lock builders take before creating a Sprite. */
export const SLOT_LOCK = "/tmp/bg-slots/A";

export function roleOf(name: string): string {
  if (name === DOOR_SPRITE) return "door (Setup A)";
  if (name === DESK_SPRITE) return "desk (Setup A)";
  if (name === DEV_DESK_SPRITE) return "dev host, desk (Setup B)";
  const g = parseGlassName(name);
  if (g) return TEST_INCIDENT_RE.test(g.incident_id) ? `test glass ${g.incident_id}` : `glass ${g.letter === "r" ? "real/drill" : "demo"} ${g.incident_id}`;
  return name.startsWith(GLASS_ANY_PREFIX) ? "stray (not a glass name)" : "other";
}

export function spriteLines(sprites: readonly SpriteInfo[], now: Date): string[] {
  const rows = [...sprites].sort((a, b) => a.name.localeCompare(b.name));
  const width = Math.max(4, ...rows.map((s) => s.name.length));
  return rows.map((s) => {
    const age = ageS(s.created_at, now);
    return `  ${s.name.padEnd(width)}  ${s.status.padEnd(7)}  ${roleOf(s.name).padEnd(26)}  ${age === null ? "age unknown" : `${Math.round(age / 60)} min old`}`;
  });
}

function slotLine(): string {
  if (!existsSync(SLOT_LOCK)) return `slot A: free (${SLOT_LOCK} absent)`;
  const owner = join(SLOT_LOCK, "owner");
  return `slot A: taken (${existsSync(owner) ? readFileSync(owner, "utf8").trim().slice(0, 120) : "no owner file"})`;
}

function homeLine(io: CliIo): string {
  const h = devHomePaths(doorHome(io));
  const have = [h.family, h.demoFamily, h.hmacKey].filter((p) => existsSync(p)).map((p) => p.slice(h.root.length + 1));
  return `dev door home ${h.root}: ${have.length ? have.join(", ") : "not initialized (./break-glass init --dev)"}`;
}

async function healthLine(url: string): Promise<string> {
  try {
    const res = await fetch(`${url.replace(/\/+$/, "")}/health`, { signal: AbortSignal.timeout(2_000) });
    const body = (await res.json().catch(() => null)) as { mode?: unknown; version?: unknown; uptime_s?: unknown } | null;
    return `door ${url}/health: ${res.status}${body ? ` mode ${String(body.mode)} version ${String(body.version)} up ${String(body.uptime_s)} s` : ""}`;
  } catch (e) {
    return `door ${url}/health: no answer (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** The services this CLI deploys: the door on bg-door, the desk on hg-dev and bgx-desk (when the Fleet can read them). */
const SERVICES: ReadonlyArray<{ sprite: string; service: string }> = [
  { sprite: DOOR_SPRITE, service: "door" },
  { sprite: DEV_DESK_SPRITE, service: DEV_DESK_SERVICE },
  { sprite: DESK_SPRITE, service: DEV_DESK_SERVICE },
];

export async function serviceLines(fleet: Fleet, present: ReadonlySet<string>): Promise<string[]> {
  if (!fleet.serviceStatus) return [];
  const wanted = SERVICES.filter((s) => present.has(s.sprite));
  return Promise.all(
    wanted.map(async ({ sprite, service }) => {
      const s = await fleet.serviceStatus!(sprite, service).catch((e: unknown) => (e instanceof Error ? e.message : String(e)));
      const text = s === null ? "not defined" : typeof s === "string" ? `no answer (${s.slice(0, 80)})` : `${s.status}${s.pid ? ` pid ${s.pid}` : ""}, ${s.hardened ? "hardened" : "NOT hardened"}`;
      return `service ${service} on ${sprite}: ${text}`;
    }),
  );
}

export const statusCommand: Command = {
  summary: "Sprites and their roles, the services the CLI deploys, the slot lock, the dev door home and its /health",
  usage: "status",
  async run(_args, io) {
    const sprites = await io.fleet().list("");
    io.out(`${sprites.length} Sprites:`);
    for (const l of spriteLines(sprites, io.now())) io.out(l);
    for (const l of await serviceLines(io.fleet(), new Set(sprites.map((s) => s.name)))) io.out(l);
    io.out(slotLine());
    io.out(homeLine(io));
    io.out(await healthLine(io.env.BG_DOOR_URL ?? "http://127.0.0.1:8080"));
    return 0;
  },
};
