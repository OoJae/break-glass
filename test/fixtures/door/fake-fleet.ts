/**
 * An in-memory Fleet for the door's tests (W1). Each Sprite has files, policies and services; every call is logged
 * in order, and `fail` can make any call throw or answer differently. It runs fleetOpAllowed() like the real Fleet, so
 * a test that the guard refuses something needs no transport.
 */
import { FleetError, FleetRefusedError } from "../../../src/core/fleet.ts";
import { fleetOpAllowed, isHardened, type ExecResult, type Fleet, type FleetOp, type FleetOpContext, type FsEntry, type PolicyKind, type ServiceDef, type ServiceStatus, type SpriteInfo } from "../../../src/shared/contracts.ts";

export interface FakeSprite {
  info: SpriteInfo;
  files: Map<string, { data: Uint8Array; modTime: string }>;
  policies: Partial<Record<PolicyKind, unknown>>;
  services: Map<string, ServiceDef>;
}
export interface Call {
  op: string;
  sprite: string | null;
  path?: string;
  kind?: PolicyKind;
  body?: unknown;
  argv?: readonly string[];
  def?: ServiceDef;
}
/** Return a value to make the call answer it (getPolicy, exec, readFile…), or throw inside to fail it. Return undefined to proceed normally. */
export type FailHook = (call: Call) => unknown;

export function fakeFleet(opts: { actor?: "door" | "cli"; now?: () => Date; exec?: (sprite: string, argv: readonly string[]) => ExecResult } = {}) {
  const sprites = new Map<string, FakeSprite>();
  const calls: Call[] = [];
  const hooks: FailHook[] = [];
  const actor = opts.actor ?? "door";
  const now = opts.now ?? (() => new Date());
  const enc = (d: Uint8Array | string) => (typeof d === "string" ? new TextEncoder().encode(d) : new Uint8Array(d));

  function step(op: FleetOp, name: string | null, ctx: FleetOpContext, call: Omit<Call, "op" | "sprite">): { answered: boolean; value: unknown } {
    const r = fleetOpAllowed(actor, name, op, ctx);
    if (!r.ok) throw new FleetRefusedError(r.reason);
    const c: Call = { op, sprite: name, ...call };
    calls.push(c);
    for (const h of hooks) {
      const v = h(c);
      if (v !== undefined) return { answered: true, value: v };
    }
    return { answered: false, value: undefined };
  }
  const sprite = (name: string, op: FleetOp): FakeSprite => {
    const s = sprites.get(name);
    if (!s) throw new FleetError(op, name, 404, "sprite not found");
    return s;
  };

  const fleet: Fleet = {
    transport: "token",
    async list(prefix = "") {
      step("list", null, {}, {});
      return [...sprites.values()].map((s) => s.info).filter((i) => i.name.startsWith(prefix));
    },
    async get(name) {
      const h = step("get", name, {}, {});
      if (h.answered) return h.value as SpriteInfo | null;
      return sprites.get(name)?.info ?? null;
    },
    async create(name) {
      const h = step("create", name, {}, {});
      if (h.answered) return h.value as SpriteInfo;
      if (sprites.has(name)) throw new FleetError("create", name, 409, `A sprite named '${name}' already exists.`);
      const info: SpriteInfo = { name, status: "cold", created_at: now().toISOString(), url: `https://${name}.sprites.app` };
      sprites.set(name, { info, files: new Map(), policies: {}, services: new Map() });
      return info;
    },
    async destroy(name) {
      const h = step("destroy", name, {}, {});
      if (h.answered) return h.value as { status: number; confirmed404: boolean; ms: number };
      const existed = sprites.delete(name);
      return { status: existed ? 204 : 404, confirmed404: true, ms: 1 };
    },
    async exec(name, cmd, o = {}) {
      const h = step("exec", name, { argv: cmd, env: o.env ?? {} }, { argv: cmd });
      if (h.answered) return h.value as ExecResult;
      sprite(name, "exec");
      return opts.exec?.(name, cmd) ?? { stdout: "", stderr: "", exitCode: 0, ms: 1 };
    },
    async readFile(name, path) {
      const h = step("fs_read", name, { path }, { path });
      if (h.answered) return h.value as Uint8Array | null;
      const f = sprite(name, "fs_read").files.get(path);
      return f ? new Uint8Array(f.data) : null;
    },
    async writeFile(name, path, data) {
      const h = step("fs_write", name, { path }, { path, body: data });
      if (h.answered) return;
      sprite(name, "fs_write").files.set(path, { data: enc(data), modTime: now().toISOString() });
    },
    async listDir(name, path) {
      const h = step("fs_list", name, { path }, { path });
      if (h.answered) return h.value as FsEntry[] | null;
      const prefix = `${path}/`;
      const out: FsEntry[] = [];
      for (const [p, f] of sprite(name, "fs_list").files) {
        if (p.startsWith(prefix) && !p.slice(prefix.length).includes("/")) out.push({ name: p.slice(prefix.length), path: p, size: f.data.byteLength, isDir: false, modTime: f.modTime });
      }
      return out.length ? out.sort((a, b) => (a.name < b.name ? -1 : 1)) : null;
    },
    async rename(name, from, to) {
      const h = step("fs_rename", name, { path: from, dest: to }, { path: from });
      if (h.answered) return;
      const files = sprite(name, "fs_rename").files;
      const f = files.get(from);
      if (!f) throw new FleetError("fs_rename", name, 404, "source not found");
      files.delete(from);
      files.set(to, f);
    },
    async remove(name, path, o = {}) {
      const h = step("fs_delete", name, { path }, { path });
      if (h.answered) return;
      const files = sprite(name, "fs_delete").files;
      files.delete(path);
      if (o.recursive) for (const p of [...files.keys()]) if (p.startsWith(`${path}/`)) files.delete(p);
    },
    async setPolicy(name, kind, body) {
      const h = step("policy_set", name, { policy: kind }, { kind, body });
      if (h.answered) return;
      sprite(name, "policy_set").policies[kind] = structuredClone(body);
    },
    async getPolicy(name, kind) {
      const h = step("policy_get", name, { policy: kind }, { kind });
      if (h.answered) return h.value;
      return structuredClone(sprite(name, "policy_get").policies[kind] ?? null);
    },
    async putService(name, service, def) {
      const h = step("service_put", name, { service }, { def });
      if (h.answered) return;
      sprite(name, "service_put").services.set(service, def);
    },
    async startService(name, service) {
      step("service_start", name, { service }, {});
    },
    async stopService(name, service) {
      step("service_stop", name, { service }, {});
    },
    async serviceStatus(name, service) {
      const h = step("service_get", name, { service }, {});
      if (h.answered) return h.value as ServiceStatus | null;
      const def = sprite(name, "service_get").services.get(service);
      return def ? { status: "running", pid: 1000, started_at: now().toISOString(), hardened: isHardened(def) } : null;
    },
    async checkpoint(name) {
      step("checkpoint", name, {}, {});
      return { id: "v2", ms: 1 };
    },
    async restore(name) {
      step("restore", name, {}, {});
      return { ms: 1 };
    },
    async usage() {
      step("usage", null, {}, {});
      return {};
    },
  };
  return {
    fleet,
    sprites,
    calls,
    /** Add a hook; it sees every later call. */
    on(hook: FailHook) {
      hooks.push(hook);
    },
    file(name: string, path: string): string | null {
      const f = sprites.get(name)?.files.get(path);
      return f ? new TextDecoder().decode(f.data) : null;
    },
  };
}
