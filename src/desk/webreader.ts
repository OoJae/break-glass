/**
 * Page facts (BUILD_SPEC §5 W3): the hospital's own pages, fetched by apify/website-content-crawler, read by the desk's
 * local model (Ollama on 127.0.0.1, qwen3:4b-instruct, JSON-schema output) into typed facts: visiting hours and
 * cafeteria hours.
 *
 * Copy-proof, like the glass's proposals: the model must quote the sentence each fact comes from. Code keeps a fact only
 * if that quote is in the page text and both of its times appear in the quote; otherwise the fact is unknown. Parking
 * rates are not read: a logistics_answer has no field for a price (the parking need is answered by places).
 */
import { localChat } from "../partners/ollama.ts";
import type { PineconeRecord } from "../partners/pinecone.ts";
import type { Place } from "../shared/contracts.ts";
import { VALID_DAYS, hoursStruct, type RunMeta } from "./places.ts";

export const PAGE_FACTS = ["cafeteria_hours", "visiting_hours"] as const;
export type PageFactNeed = (typeof PAGE_FACTS)[number];
/** Characters of page text the reader sees per page (the model's prompt stays small and fast on CPU). */
export const PAGE_TEXT_MAX = 6_000;

export interface PageFact {
  need: PageFactNeed;
  /** Minutes from local midnight; close > 1440 runs past midnight. Daily hours only. */
  open: number;
  close: number;
  quote: string;
  url: string;
}

const FACT_SCHEMA = {
  type: "object",
  properties: {
    close: { type: ["string", "null"], description: "closing time, 24-hour HH:MM" },
    found: { type: "boolean" },
    open: { type: ["string", "null"], description: "opening time, 24-hour HH:MM" },
    quote: { type: "string", maxLength: 240, description: "the sentence from the page, copied exactly" },
  },
  required: ["close", "found", "open", "quote"],
} as const;
/** Keys in alphabetical order (D7: qwen3:4b-instruct follows declared key order). */
export const READER_SCHEMA = { type: "object", properties: { cafeteria_hours: FACT_SCHEMA, visiting_hours: FACT_SCHEMA }, required: ["cafeteria_hours", "visiting_hours"] } as const;

const SYSTEM = [
  "You read one page of a hospital website and report two facts for a family arriving at night.",
  "visiting_hours: the daily hours when family may visit patients. cafeteria_hours: the daily hours of the main cafeteria.",
  "For each: found false unless the page states the hours. open and close as 24-hour HH:MM. quote: the one sentence that states them, copied exactly from the page.",
].join("\n");

/** The local model (live: Ollama on this desk; tests: a fake). */
export interface ReaderPort {
  read(page: { url: string; text: string }): Promise<unknown>;
}
export function ollamaReader(actor = "desk"): ReaderPort {
  return {
    async read(page) {
      const r = await localChat({ system: SYSTEM, prompt: `Page ${page.url}:\n\n${page.text.slice(0, PAGE_TEXT_MAX)}`, format: READER_SCHEMA, options: { num_predict: 400 }, keepAlive: "5m", actor, label: "web reader: page facts" });
      return r.json;
    },
  };
}

/** Read each page; keep the first verified fact of each need. */
export async function readPageFacts(pages: ReadonlyArray<{ url: string; text: string }>, reader: ReaderPort): Promise<PageFact[]> {
  const out = new Map<PageFactNeed, PageFact>();
  for (const page of pages) {
    if (out.size === PAGE_FACTS.length) break;
    const raw = (await reader.read(page)) as Partial<Record<PageFactNeed, unknown>> | null;
    for (const need of PAGE_FACTS) if (!out.has(need)) {
      const f = verifiedFact(need, raw?.[need], page);
      if (f) out.set(need, f);
    }
  }
  return PAGE_FACTS.flatMap((n) => (out.has(n) ? [out.get(n)!] : []));
}

/** A model answer becomes a fact only if its quote is on the page and states both times. */
export function verifiedFact(need: PageFactNeed, raw: unknown, page: { url: string; text: string }): PageFact | null {
  const r = raw as { found?: unknown; open?: unknown; close?: unknown; quote?: unknown } | null;
  if (!r || r.found !== true || typeof r.quote !== "string" || typeof r.open !== "string" || typeof r.close !== "string") return null;
  const open = hhmm(r.open);
  let close = hhmm(r.close);
  const quote = squash(r.quote);
  if (open === null || close === null || quote.length < 8 || !squash(page.text).includes(quote)) return null;
  const said = timesIn(quote);
  if (!said.has(open) || !said.has(close === 1440 ? 0 : close)) return null;
  if (close <= open) close += 1440;
  return { need, open, close, quote, url: page.url };
}

/** A verified page fact → a city record of kind `need` at the family's place (every day the same hours). */
export function pageFactRecord(f: PageFact, place: Place, name: string, meta: RunMeta): PineconeRecord {
  const tz = meta.tz;
  const validTo = new Date(meta.fetchedAt.getTime() + VALID_DAYS * 86_400_000);
  const hours = { tz, daysKnown: [0, 1, 2, 3, 4, 5, 6], periods: [0, 1, 2, 3, 4, 5, 6].map((d) => [d, f.open, f.close] as [number, number, number]) };
  const label = f.need === "visiting_hours" ? "visiting hours" : "cafeteria hours";
  return {
    _id: `pf-${place.id}-${f.need}`,
    text: `${name} ${label}. ${f.quote}`,
    name: `${name}: ${label}`,
    kind: f.need,
    category: label,
    address: "",
    lat: place.lat ?? 0,
    lng: place.lon ?? 0,
    distance_m: 0,
    hours_struct: hoursStruct(hours),
    tz,
    source: "apify",
    synthetic: false,
    source_url: f.url,
    run_id: meta.runId,
    dataset_id: meta.datasetId,
    actor_id: meta.actorId,
    query: meta.query,
    fetched_at: meta.fetchedAt.toISOString(),
    fetched_at_ts: Math.floor(meta.fetchedAt.getTime() / 1000),
    valid_to: validTo.toISOString(),
    valid_to_ts: Math.floor(validTo.getTime() / 1000),
    half_life_days: 30,
  };
}

function hhmm(s: string): number | null {
  const m = /^([01]?[0-9]|2[0-4]):([0-5][0-9])$/.exec(s.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** Every clock time a sentence states ("8 a.m.", "8:30 PM", "20:00", "noon", "midnight"), as minutes. */
export function timesIn(s: string): Set<number> {
  const out = new Set<number>();
  const t = s.toLowerCase();
  if (/\bnoon\b/.test(t)) out.add(720);
  if (/\bmidnight\b/.test(t)) out.add(0);
  for (const m of t.matchAll(/\b(\d{1,2})(?::(\d{2}))?\s*(a\.?\s?m\.?|p\.?\s?m\.?)/g)) {
    const h = Number(m[1]) % 12;
    out.add((h + (m[3]!.startsWith("p") ? 12 : 0)) * 60 + Number(m[2] ?? 0));
  }
  for (const m of t.matchAll(/\b([01]?[0-9]|2[0-3]):([0-5][0-9])\b(?!\s*[ap]\.?\s?m)/g)) out.add(Number(m[1]) * 60 + Number(m[2]));
  return out;
}

function squash(s: string): string {
  return s.replace(/[   ]/g, " ").replace(/\s+/g, " ").trim();
}
