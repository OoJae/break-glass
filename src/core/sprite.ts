/**
 * The Sprite this agent lives on: checkpoints, keep-awake tasks, services — via the
 * in-Sprite management socket (/.sprite/api.sock) and the official `sprite-env` CLI.
 *
 * Measured on env 0.0.5 (see docs/VERIFIED_FACTS.md):
 *   checkpoint create ≈ 0.2 s on a quiet disk, restore ≈ 8.6 s round-trip (restarts the env,
 *   ends exec sessions, services come back, a "pre-restore" checkpoint is auto-created).
 */
import { ledger } from "./ledger.ts";

const SOCK = "/.sprite/api.sock";

export interface Checkpoint {
  id: string; // "v4" | "Current" | "auto-..."
  createTime: string;
  comment?: string;
  isAuto: boolean;
}

async function sock<T = unknown>(method: string, path: string, json?: unknown): Promise<{ status: number; data: T }> {
  const res = await fetch(`http://sprite${path}`, {
    method,
    // Bun supports fetch over a unix socket.
    unix: SOCK,
    headers: json !== undefined ? { "content-type": "application/json" } : {},
    body: json !== undefined ? JSON.stringify(json) : undefined,
  } as RequestInit & { unix: string });
  const text = await res.text();
  let data: unknown = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* plain text */
  }
  return { status: res.status, data: data as T };
}

async function run(cmd: string[], timeoutMs = 120_000): Promise<{ code: number; out: string; err: string }> {
  const p = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe" });
  const timer = setTimeout(() => p.kill(), timeoutMs);
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text()]);
  const code = await p.exited;
  clearTimeout(timer);
  return { code, out, err };
}

export const isSprite = (): boolean => {
  try {
    return Bun.file(SOCK).size !== undefined && require("node:fs").existsSync(SOCK);
  } catch {
    return false;
  }
};

export async function listCheckpoints(): Promise<Checkpoint[]> {
  const { out } = await run(["sprite-env", "checkpoints", "list"]);
  const rows = JSON.parse(out.trim() || "[]") as Array<Record<string, unknown>>;
  return rows
    .filter((r) => r.id !== "Current")
    .map((r) => ({
      id: String(r.id),
      createTime: String(r.create_time),
      comment: r.comment ? String(r.comment) : undefined,
      isAuto: Boolean(r.is_auto),
    }));
}

/** Create a checkpoint. Returns its version id (e.g. "v7") and how long it took. */
export async function createCheckpoint(comment: string, actor = "agent"): Promise<{ id: string; ms: number }> {
  const t0 = performance.now();
  const { code, out, err } = await run(["sprite-env", "checkpoints", "create", "--comment", comment]);
  const ms = performance.now() - t0;
  const m = /Checkpoint (v\d+) created/.exec(out + err);
  if (code !== 0 || !m) throw new Error(`checkpoint create failed: ${(err || out).slice(-300)}`);
  const id = m[1]!;
  ledger().record({
    kind: "checkpoint",
    actor,
    provider: "sprites",
    endpoint: "checkpoint/create",
    ms,
    summary: `Checkpoint ${id} created in ${Math.round(ms)} ms — "${comment}"`,
    data: { id, comment },
  });
  return { id, ms };
}

/**
 * Restore this Sprite to a checkpoint. NOTE: this restarts the environment and kills the
 * calling process — only Sprite *services* come back. Call it last, from a service.
 */
export async function restoreCheckpoint(id: string, actor = "agent"): Promise<void> {
  ledger().record({
    kind: "checkpoint",
    actor,
    provider: "sprites",
    endpoint: "checkpoint/restore",
    summary: `Restoring to ${id} (environment restarts; services resume)`,
    data: { id },
  });
  await run(["sprite-env", "checkpoints", "restore", id], 30_000);
}

/** Hold the Sprite awake (Tasks API). Max 1 h per hold; use heartbeat() for longer work. */
export async function holdAwake(name = "agent", expire = "5m"): Promise<void> {
  const put = await sock("PUT", `/v1/tasks/${encodeURIComponent(name)}`, { expire });
  if (put.status === 404) await sock("POST", "/v1/tasks", { name, expire });
}

export async function releaseAwake(name = "agent"): Promise<void> {
  await sock("DELETE", `/v1/tasks/${encodeURIComponent(name)}`);
}

/** Heartbeat: 5-min expiry refreshed every 60 s. Returns a stop() function. */
export function heartbeat(name = "agent"): () => Promise<void> {
  let stopped = false;
  const tick = async () => {
    if (stopped) return;
    try {
      await holdAwake(name, "5m");
    } catch {
      /* socket hiccup; next tick retries */
    }
  };
  void tick();
  const iv = setInterval(tick, 60_000);
  return async () => {
    stopped = true;
    clearInterval(iv);
    await releaseAwake(name).catch(() => {});
  };
}

export async function services(): Promise<unknown> {
  return (await sock("GET", "/v1/services")).data;
}
