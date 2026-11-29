import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "../src/cli/io.ts";
import { wakeRecords } from "../src/cli/report.ts";
import { WAKE_CSV_HEADER } from "../src/shared/contracts.ts";

const SCRIPT = join(REPO_ROOT, "scripts/wake-probe.sh");
const workflow = (name: string) => readFileSync(join(REPO_ROOT, ".github/workflows", name), "utf8");

const server = Bun.serve({ port: 0, fetch: (req) => (new URL(req.url).pathname === "/health" ? Response.json({ ok: true }) : new Response("no", { status: 404 })) });
afterAll(() => server.stop(true));

/** Async: the /health server runs in this process, so a blocking spawn would starve it. */
async function probe(url: string, csv: string): Promise<string> {
  const p = Bun.spawn(["bash", SCRIPT, url, csv], { stdout: "pipe", stderr: "pipe" });
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(`wake-probe.sh exit ${code}: ${err}`);
  return out;
}

describe("scripts/wake-probe.sh", () => {
  test("writes the contract's header once, then one line per probe that the report can read", async () => {
    const csv = join(mkdtempSync(join(tmpdir(), "bg-wake-")), "wake.csv");
    await probe(`http://127.0.0.1:${server.port}/`, csv);
    await probe(`http://127.0.0.1:${server.port}`, csv);
    const lines = readFileSync(csv, "utf8").trim().split("\n");
    expect(lines[0]).toBe(WAKE_CSV_HEADER);
    expect(lines.length).toBe(3);
    expect(lines[1]).toMatch(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ,200,[0-9.]+,[0-9.]+$/);
    const [rate] = wakeRecords(readFileSync(csv, "utf8"), false, new Date().toISOString());
    expect(rate).toMatchObject({ key: "m3.wake_success_rate", value: 1, n: 2 });
  });

  test("a door that does not answer is recorded as 000, not dropped", async () => {
    const csv = join(mkdtempSync(join(tmpdir(), "bg-wake-")), "wake.csv");
    const closed = Bun.serve({ port: 0, fetch: () => new Response("") });
    const port = closed.port;
    closed.stop(true);
    expect(await probe(`http://127.0.0.1:${port}`, csv)).toMatch(/,000,/);
    const [rate] = wakeRecords(readFileSync(csv, "utf8"), false, new Date().toISOString());
    expect(rate).toMatchObject({ value: 0, n: 1 });
  });

  test("refuses to append to a file with another header", async () => {
    const csv = join(mkdtempSync(join(tmpdir(), "bg-wake-")), "wake.csv");
    writeFileSync(csv, "when,code\n");
    await expect(probe(`http://127.0.0.1:${server.port}`, csv)).rejects.toThrow("does not start with");
  });
});

describe("workflows", () => {
  test("ci runs Bun 1.4.4 (the Sprites' version), a frozen install, every test and the root type check", () => {
    const ci = workflow("ci.yml");
    expect(ci).toContain("bun-version: 1.4.4");
    expect(ci).toContain("bun install --frozen-lockfile");
    expect(ci).toMatch(/run: bun test\n/);
    expect(ci).toContain("bunx tsc --noEmit -p .");
  });

  test("wake-probe runs every 30 minutes, only with a door URL, and commits to the probes branch", () => {
    const wake = workflow("wake-probe.yml");
    expect(wake).toContain('cron: "7,37 * * * *"');
    expect(wake).toContain("if: ${{ vars.BG_DOOR_URL != '' }}");
    expect(wake).toContain("git push origin probes");
  });

  test("both files parse as YAML with the expected triggers and one job", () => {
    const ci = Bun.YAML.parse(workflow("ci.yml")) as { on: Record<string, unknown>; jobs: Record<string, { steps: unknown[] }> };
    const wake = Bun.YAML.parse(workflow("wake-probe.yml")) as { on: { schedule: Array<{ cron: string }> }; jobs: Record<string, { steps: unknown[] }> };
    expect(Object.keys(ci.on).sort()).toEqual(["pull_request", "push", "workflow_dispatch"]);
    expect(Object.keys(ci.jobs)).toEqual(["test"]);
    expect(wake.on.schedule).toEqual([{ cron: "7,37 * * * *" }]);
    expect(wake.jobs.probe?.steps.length).toBe(4);
  });

  test("pages publishes site/ with the UI's shared modules in js/, only from main", () => {
    const pages = Bun.YAML.parse(workflow("pages.yml")) as { on: { push: { branches: string[]; paths: string[] } }; permissions: Record<string, string>; jobs: Record<string, { steps: Array<{ run?: string }> }> };
    expect(pages.on.push.branches).toEqual(["main"]);
    expect(pages.on.push.paths).toContain("src/ui/public/js/**");
    expect(pages.permissions).toEqual({ contents: "read", pages: "write", "id-token": "write" });
    const assemble = pages.jobs.deploy!.steps.find((s) => s.run)!.run!;
    expect(assemble).toContain("cp src/ui/public/js/*.js _site/js/");
    expect(assemble).toContain("test -f site/index.html");
  });

  test("every action is pinned to a full commit sha", () => {
    for (const name of ["ci.yml", "wake-probe.yml", "pages.yml"]) {
      const uses = [...workflow(name).matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]!);
      expect(uses.length).toBeGreaterThan(0);
      for (const u of uses) expect(u).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40}$/);
    }
  });
});
