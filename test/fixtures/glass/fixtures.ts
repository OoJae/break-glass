/**
 * Loaders for W2's synthetic fixtures (SYNTHETIC: fictional people). binder.seed.json is a small Demo-Family-shaped
 * binder in FakeBoxSeed form; incident.json is a demo incident on test glass bgx-glass-d-920001.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { FakeBoxSeed, IncidentFile } from "../../../src/shared/contracts.ts";

export const FIXTURES = join(import.meta.dir);
export const SEED_PATH = join(FIXTURES, "binder.seed.json");
export const INCIDENT_PATH = join(FIXTURES, "incident.json");

export function loadSeed(): FakeBoxSeed {
  return JSON.parse(readFileSync(SEED_PATH, "utf8")) as FakeBoxSeed;
}

export function loadIncident(): IncidentFile {
  return JSON.parse(readFileSync(INCIDENT_PATH, "utf8")) as IncidentFile;
}

/** The seed with one more current version of `path` (by `by`, at `at`). */
export function withVersion(seed: FakeBoxSeed, path: string, content: string, by: string, at: string): FakeBoxSeed {
  const copy = structuredClone(seed);
  const f = copy.files.find((x) => x.path === path);
  if (f) f.versions.push({ content, by, at });
  else copy.files.push({ path, versions: [{ content, by, at }] });
  return copy;
}

/** The current text of a seed file. */
export function current(seed: FakeBoxSeed, path: string): string {
  const f = seed.files.find((x) => x.path === path);
  if (!f) throw new Error(`no ${path} in the seed`);
  return f.versions[f.versions.length - 1]!.content;
}

/** Mom stops the anticoagulant: the current medical file no longer has the warfarin line (the removed-line case). */
export const WARFARIN_LINE = "- Warfarin 5 mg nightly, for atrial fibrillation.";
export function seedWithWarfarinRemoved(): FakeBoxSeed {
  const seed = loadSeed();
  const text = current(seed, "medical/dad.md").replace(`${WARFARIN_LINE}\n`, "");
  return withVersion(seed, "medical/dad.md", text, "u-mom", "2026-11-29T03:45:00Z");
}
